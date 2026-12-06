"""find_books_needing_cleanup's author and series filters, and the top authors/series it lists
with a long result, so an agent can work through a big library one author or series at a time.
The search runs for real against a temporary Chapter Search cache; only the ABS sync is skipped."""

import pytest
from mcp_helpers import call, connect

from app.mcp_server import tools_library
from app.services.chapter_search import database
from app.services.chapter_search.rules.models import create_default_ruleset

LIB = "lib-1"
COMMA_SERIES = "Envoys, Starfarers, Crossovers"

# (id, title, authors, series): every book has one chapter, so the default rules match them all
BOOKS = [
    ("duo", "Twin Orbit", ["Theo Brandt", "Odile Vance"], []),
    ("drift", "Long Drift", ["Theo Brandt"], []),
    ("envoy", "The Envoy's Return", ["Mara Quill"], [("Starfarers", "7.5"), (COMMA_SERIES, "1")]),
    ("launch", "The Launch", ["Mara Quill"], [("Starfarers", "1")]),
    ("crossing", "The Crossing", ["Mara Quill"], [("Starfarers", "2")]),
    ("tide", "Tidewater", ["Ilse Moreau"], [("Saltwind Cycle", "1")]),
]


@pytest.fixture
async def library(app_state, monkeypatch, tmp_path):
    monkeypatch.setattr(database, "DB_PATH", tmp_path / "chapter_search.db")
    await database.init_db()
    for book_id, title, authors, series in BOOKS:
        series_list = [{"name": name, "sequence": seq} for name, seq in series]
        await database.upsert_book(
            id=book_id,
            library_id=LIB,
            name=title,
            author=", ".join(authors),
            series=series_list[0]["name"] if series_list else None,
            series_sequence=series_list[0]["sequence"] if series_list else None,
            subtitle=None,
            duration=3600.0,
            num_audio_files=1,
            has_cover=False,
            chapters=[{"title": "1", "start_time": 0.0, "end_time": 3600.0}],
            authors=authors,
            series_list=series_list,
        )

    async def no_sync(*args, **kwargs):
        return 0, 0

    monkeypatch.setattr(tools_library, "sync_library", no_sync)
    monkeypatch.setattr(tools_library, "load_ruleset", create_default_ruleset)
    monkeypatch.setattr(tools_library, "_scans", {})


async def titles(**arguments):
    async with connect() as client:
        data = await call(client, "find_books_needing_cleanup", library_id=LIB, **arguments)
    return data, [b["title"] for b in data["books"]]


async def test_filters_by_author_words_ignoring_case_and_accents(library):
    _, found = await titles(author="BRÄNDT")
    assert found == ["Long Drift", "Twin Orbit"]
    _, found = await titles(author="odile vance")
    assert found == ["Twin Orbit"]


async def test_author_matches_whole_words_only(library):
    data, found = await titles(author="Bran")
    assert found == []
    assert "without it" in data["next"]


async def test_filters_by_series_in_reading_order(library):
    data, found = await titles(series="starfarers")
    assert found == ["The Launch", "The Crossing", "The Envoy's Return"]
    envoy = data["books"][2]
    assert envoy["series"] == ["Starfarers #7.5", f"{COMMA_SERIES} #1"]


async def test_a_series_name_with_a_comma(library):
    _, found = await titles(series="Crossovers")
    assert found == ["The Envoy's Return"]


async def test_author_and_series_together(library):
    _, found = await titles(author="Quill", series="Saltwind")
    assert found == []
    _, found = await titles(author="Moreau", series="Saltwind")
    assert found == ["Tidewater"]


async def test_a_long_result_lists_top_authors_and_series(library):
    data, _ = await titles(limit=2)
    assert data["top_authors"][:2] == [
        {"name": "Mara Quill", "books": 3},
        {"name": "Theo Brandt", "books": 2},
    ]
    assert data["top_series"][0] == {"name": "Starfarers", "books": 3}

    data, _ = await titles(limit=2, offset=2)
    assert "top_authors" not in data
    data, _ = await titles(limit=25)
    assert "top_authors" not in data
