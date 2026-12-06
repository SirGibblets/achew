"""Chapter Search's cache of authors and series: every author and series stored as lists (a
series name can contain ", ", so ABS's joined strings can't be split), books re-downloaded when
the library listing shows their title, authors or series changed, and books cached before the
lists existed filled in from the listing without a download when it leaves no doubt."""

import asyncio
import json

import aiosqlite
import pytest

from app.services.chapter_search import database, sync
from app.services.chapter_search.database import CachedListing

LIB = "lib-1"

# Real ABS shapes: a book in two series, one of whose names contains ", "
COMMA_SERIES = "Envoys, Starfarers, Crossovers"


def listing_item(book_id, title, authors=(), series=()):
    """A library-listing (minified) item: authors and series only as ABS's joined strings."""
    series_name = ", ".join(f"{name} #{seq}" if seq else name for name, seq in series)
    return {
        "id": book_id,
        "media": {
            "numAudioFiles": 1,
            "metadata": {"title": title, "authorName": ", ".join(authors), "seriesName": series_name},
        },
    }


def full_item(book_id, title, authors=(), series=(), chapters=1):
    """A full (expanded) item, which carries the lists."""
    listed = listing_item(book_id, title, authors, series)["media"]["metadata"]
    return {
        "id": book_id,
        "media": {
            "duration": 3600.0,
            "numAudioFiles": 1,
            "coverPath": "",
            "chapters": [{"title": str(i + 1), "start": i * 60.0, "end": (i + 1) * 60.0} for i in range(chapters)],
            "metadata": {
                **listed,
                "authors": [{"id": f"a{i}", "name": name} for i, name in enumerate(authors)],
                "series": [{"id": f"s{i}", "name": name, "sequence": seq} for i, (name, seq) in enumerate(series)],
            },
        },
    }


@pytest.fixture
async def db(monkeypatch, tmp_path):
    monkeypatch.setattr(database, "DB_PATH", tmp_path / "chapter_search.db")
    await database.init_db()


class FakeABS:
    """Stands in for the two ABS requests sync makes: the listing and full items."""

    def __init__(self, monkeypatch, books):
        self.books = {b["id"]: b for b in books}
        self.fetched: list[str] = []

        async def fetch_all(session, library_id, progress_cb, cancel_event):
            entries = []
            for book in self.books.values():
                metadata = book["media"]["metadata"]
                listed = {
                    "id": book["id"],
                    "media": {
                        "numAudioFiles": 1,
                        "metadata": {k: metadata[k] for k in ("title", "authorName", "seriesName")},
                    },
                }
                entry = sync._listing_entry(listed)
                assert entry is not None
                entries.append(entry)
            return entries

        async def fetch_and_cache(session, library_id, item):
            self.fetched.append(item["id"])
            await sync._cache_book(library_id, item, self.books[item["id"]])

        monkeypatch.setattr(sync, "_fetch_all_library_items", fetch_all)
        monkeypatch.setattr(sync, "_fetch_and_cache_book", fetch_and_cache)

    async def sync(self):
        self.fetched = []
        await sync.sync_library(LIB, lambda *a: None, asyncio.Event())
        return sorted(self.fetched)


async def books_by_id():
    return {b["id"]: b for b in await database.get_books_for_library(LIB)}


# ---------------------------------------------------------------------------
# Reading the lists
# ---------------------------------------------------------------------------


class TestExtraction:
    def test_every_author_from_the_full_item(self):
        metadata = full_item("x", "Twin Orbit", ["Theo Brandt", "Odile Vance"])["media"]["metadata"]
        assert sync._extract_authors(metadata) == ["Theo Brandt", "Odile Vance"]

    def test_authors_fall_back_to_the_joined_name(self):
        assert sync._extract_authors({"authorName": "Theo Brandt, Odile Vance"}) == ["Theo Brandt", "Odile Vance"]
        assert sync._extract_authors({"authorName": ""}) == []

    def test_every_series_keeps_its_own_name_and_number(self):
        metadata = full_item("x", "Envoy", ["K"], [("Starfarers", "7.5"), (COMMA_SERIES, "1")])["media"]["metadata"]
        assert sync._extract_series_list(metadata) == [
            {"name": "Starfarers", "sequence": "7.5"},
            {"name": COMMA_SERIES, "sequence": "1"},
        ]

    def test_an_empty_sequence_is_none(self):
        assert sync._extract_series_list({"series": [{"name": "Saga", "sequence": ""}]}) == [
            {"name": "Saga", "sequence": None}
        ]

    def test_a_single_series_object(self):
        assert sync._extract_series_list({"series": {"name": "Saga", "sequence": "2"}}) == [
            {"name": "Saga", "sequence": "2"}
        ]

    def test_listing_skips_items_without_audio(self):
        item = listing_item("x", "Ebook only")
        item["media"]["numAudioFiles"] = 0
        assert sync._listing_entry(item) is None


# ---------------------------------------------------------------------------
# Books cached before the lists existed
# ---------------------------------------------------------------------------


def legacy(name, author=None, series=None, sequence=None):
    return CachedListing(name=name, author=author, series=series, series_sequence=sequence, listing_signature=None)


def entry(title, authors=(), series=()):
    result = sync._listing_entry(listing_item("x", title, authors, series))
    assert result is not None
    return result


class TestListsFromListing:
    def test_one_author_and_one_series(self):
        lists = sync._lists_from_listing(
            entry("Tide 7", ["Ilse Moreau"], [("Saltwind Cycle", "7")]),
            legacy("Tide 7", "Ilse Moreau", "Saltwind Cycle", "7"),
        )
        assert lists == (["Ilse Moreau"], [{"name": "Saltwind Cycle", "sequence": "7"}])

    def test_no_author_and_no_series(self):
        assert sync._lists_from_listing(entry("Anon"), legacy("Anon")) == ([], [])

    def test_an_unnumbered_series(self):
        lists = sync._lists_from_listing(entry("B", ["A"], [("Saga", None)]), legacy("B", "A", "Saga"))
        assert lists == (["A"], [{"name": "Saga", "sequence": None}])

    def test_a_series_whose_name_has_a_comma(self):
        lists = sync._lists_from_listing(entry("B", ["A"], [(COMMA_SERIES, "1")]), legacy("B", "A", COMMA_SERIES, "1"))
        assert lists == (["A"], [{"name": COMMA_SERIES, "sequence": "1"}])

    def test_several_series_need_a_download(self):
        listed = entry("Envoy", ["K"], [("Starfarers", "7.5"), (COMMA_SERIES, "1")])
        assert sync._lists_from_listing(listed, legacy("Envoy", "K", "Starfarers", "7.5")) is None

    def test_several_authors_need_a_download(self):
        listed = entry("Twin Orbit", ["Theo Brandt", "Odile Vance"])
        assert sync._lists_from_listing(listed, legacy("Twin Orbit", "Theo Brandt, Odile Vance")) is None

    @pytest.mark.parametrize(
        "cached",
        [
            legacy("Old Title", "A", "Saga", "1"),
            legacy("B", "Someone Else", "Saga", "1"),
            legacy("B", "A", "Saga", "2"),
            legacy("B", "A"),
        ],
        ids=["title", "author", "sequence", "series added"],
    )
    def test_a_change_needs_a_download(self, cached):
        assert sync._lists_from_listing(entry("B", ["A"], [("Saga", "1")]), cached) is None

    def test_a_removed_series_needs_a_download(self):
        assert sync._lists_from_listing(entry("B", ["A"]), legacy("B", "A", "Saga", "1")) is None


# ---------------------------------------------------------------------------
# The cache
# ---------------------------------------------------------------------------


async def test_search_rows_carry_every_author_and_series(db):
    data = full_item("envoy", "Envoy", ["Mara Quill"], [("Starfarers", "7.5"), (COMMA_SERIES, "1")])
    await sync._cache_book(LIB, {"id": "envoy"}, data)

    book = (await books_by_id())["envoy"]
    assert book["authors"] == ["Mara Quill"]
    assert book["series_list"] == [{"name": "Starfarers", "sequence": "7.5"}, {"name": COMMA_SERIES, "sequence": "1"}]
    assert (book["series"], book["series_sequence"]) == ("Starfarers", "7.5")
    assert not {"authors_json", "series_json", "listing_signature"} & book.keys()


async def test_a_removed_author_or_series_is_cleared(db):
    await sync._cache_book(LIB, {"id": "b"}, full_item("b", "B", ["A"], [("Saga", "1")]))
    await sync._cache_book(LIB, {"id": "b"}, full_item("b", "B"))

    book = (await books_by_id())["b"]
    assert (book["author"], book["series"], book["authors"], book["series_list"]) == (None, None, [], [])


async def test_upgrading_keeps_the_cache(monkeypatch, tmp_path):
    """Adding the list columns must not wipe a big library's cache like earlier migrations did."""
    path = tmp_path / "chapter_search.db"
    monkeypatch.setattr(database, "DB_PATH", path)
    async with aiosqlite.connect(path) as conn:
        await conn.execute(
            """CREATE TABLE books (id TEXT PRIMARY KEY, library_id TEXT NOT NULL, name TEXT NOT NULL,
               author TEXT, series TEXT, series_sequence TEXT, subtitle TEXT, duration REAL,
               num_audio_files INTEGER, has_cover INTEGER NOT NULL DEFAULT 0)"""
        )
        await conn.execute(
            """CREATE TABLE chapters (book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
               position INTEGER NOT NULL, title TEXT NOT NULL, start_time REAL NOT NULL, end_time REAL,
               PRIMARY KEY (book_id, position))"""
        )
        await conn.execute(
            "INSERT INTO books (id, library_id, name, author, series, series_sequence) VALUES (?, ?, ?, ?, ?, ?)",
            ("old", LIB, "Old Book", "Theo Brandt, Odile Vance", "Saltwind Cycle", "17"),
        )
        await conn.execute("INSERT INTO chapters VALUES ('old', 0, 'One', 0, 60)")
        await conn.commit()

    await database.init_db()

    # Until the next sync fills in the lists, the old columns stand in for them
    book = (await books_by_id())["old"]
    assert book["authors"] == ["Theo Brandt", "Odile Vance"]
    assert book["series_list"] == [{"name": "Saltwind Cycle", "sequence": "17"}]
    assert book["chapters"] == [{"title": "One", "start_time": 0.0, "end_time": 60.0}]


# ---------------------------------------------------------------------------
# Syncing
# ---------------------------------------------------------------------------


async def test_unchanged_books_are_not_downloaded_again(db, monkeypatch):
    abs_ = FakeABS(monkeypatch, [full_item("a", "A", ["X"]), full_item("b", "B", ["Y"], [("Saga", "1")])])
    assert await abs_.sync() == ["a", "b"]
    assert await abs_.sync() == []


async def test_books_whose_metadata_changed_are_downloaded_again(db, monkeypatch):
    abs_ = FakeABS(monkeypatch, [full_item("a", "A", ["X"]), full_item("b", "B", ["Y"], [("Saga", "1")])])
    await abs_.sync()

    abs_.books["b"] = full_item("b", "B", ["Y", "Z"], [("Saga", "1"), ("Universe", None)])
    assert await abs_.sync() == ["b"]
    book = (await books_by_id())["b"]
    assert book["authors"] == ["Y", "Z"]
    assert [s["name"] for s in book["series_list"]] == ["Saga", "Universe"]
    assert await abs_.sync() == []


async def test_a_refresh_keeps_the_listing_signature(db, monkeypatch):
    """Refresh re-downloads books without the listing; that mustn't make the next sync download them again."""
    abs_ = FakeABS(monkeypatch, [full_item("a", "A", ["X"])])
    await abs_.sync()
    await sync._cache_book(LIB, {"id": "a"}, abs_.books["a"])
    assert await abs_.sync() == []


async def test_books_cached_before_the_lists_are_downloaded_only_when_needed(db, monkeypatch):
    books = [
        full_item("one", "One", ["Ilse Moreau"], [("Saltwind Cycle", "7")]),
        full_item("comma", "Comma", ["K"], [(COMMA_SERIES, "4")]),
        full_item("plain", "Plain", ["Solo"]),
        full_item("envoy", "Envoy", ["K"], [("Starfarers", "7.5"), (COMMA_SERIES, "1")]),
        full_item("duo", "Twin Orbit", ["Theo Brandt", "Odile Vance"]),
    ]
    abs_ = FakeABS(monkeypatch, books)
    await abs_.sync()
    # Make the cache look as it did before the upgrade
    async with aiosqlite.connect(database.DB_PATH) as conn:
        await conn.execute("UPDATE books SET authors_json = NULL, series_json = NULL, listing_signature = NULL")
        await conn.commit()

    assert await abs_.sync() == ["duo", "envoy"]
    cached = await books_by_id()
    assert cached["comma"]["series_list"] == [{"name": COMMA_SERIES, "sequence": "4"}]
    assert cached["envoy"]["series_list"][1] == {"name": COMMA_SERIES, "sequence": "1"}
    assert cached["duo"]["authors"] == ["Theo Brandt", "Odile Vance"]
    assert await abs_.sync() == []

    async with aiosqlite.connect(database.DB_PATH) as conn:
        async with conn.execute("SELECT id, listing_signature FROM books WHERE id = 'one'") as cursor:
            row = await cursor.fetchone()
    assert row is not None and json.loads(row[1]) == ["One", "Ilse Moreau", "Saltwind Cycle #7"]
