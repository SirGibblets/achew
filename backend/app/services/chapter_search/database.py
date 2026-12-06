import json
import logging
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import aiosqlite

logger = logging.getLogger(__name__)

DB_PATH = Path(__file__).parent.parent.parent / "config" / "chapter_search.db"

# Columns that hold internal sync state and never leave this module
_INTERNAL_COLUMNS = ("authors_json", "series_json", "listing_signature")


@dataclass(frozen=True)
class CachedListing:
    """What the cache holds about a book, for deciding whether sync must download it again."""

    name: str
    author: Optional[str]
    series: Optional[str]
    series_sequence: Optional[str]
    # The book's title, authors and series as the library listing last showed them; None for a
    # book cached before the cache tracked it
    listing_signature: Optional[str]


@asynccontextmanager
async def _get_db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        await db.execute("PRAGMA journal_mode=WAL")
        await db.execute("PRAGMA foreign_keys=ON")
        yield db


async def init_db() -> None:
    """Create tables if they don't exist."""
    async with _get_db() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS books (
                id TEXT PRIMARY KEY,
                library_id TEXT NOT NULL,
                name TEXT NOT NULL,
                author TEXT,
                series TEXT,
                series_sequence TEXT,
                subtitle TEXT,
                duration REAL,
                num_audio_files INTEGER,
                has_cover INTEGER NOT NULL DEFAULT 0
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS chapters (
                book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                title TEXT NOT NULL,
                start_time REAL NOT NULL,
                PRIMARY KEY (book_id, position)
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS ignored_books (
                book_id TEXT PRIMARY KEY
            )
        """)
        await db.execute("CREATE INDEX IF NOT EXISTS idx_books_library ON books(library_id)")

        # Migration: add end_time column and invalidate cache so next sync populates it
        try:
            await db.execute("ALTER TABLE chapters ADD COLUMN end_time REAL")
            await db.execute("DELETE FROM books")
        except Exception:
            pass  # Column already exists

        # Migration: add book metadata columns and invalidate cache so next sync repopulates them
        added_metadata_column = False
        for column, decl in (
            ("series_sequence", "TEXT"),
            ("subtitle", "TEXT"),
            ("duration", "REAL"),
            ("num_audio_files", "INTEGER"),
        ):
            try:
                await db.execute(f"ALTER TABLE books ADD COLUMN {column} {decl}")
                added_metadata_column = True
            except Exception:
                pass  # Column already exists
        if added_metadata_column:
            await db.execute("DELETE FROM books")

        # Migration: add every author and series (the old columns hold only the first series) and
        # the listing signature that lets sync notice metadata edited in ABS. These don't wipe the
        # cache: the next sync fills them in from the library listing and downloads again only the
        # books whose authors or series it can't tell from there (see sync.py).
        for column in _INTERNAL_COLUMNS:
            try:
                await db.execute(f"ALTER TABLE books ADD COLUMN {column} TEXT")
            except Exception:
                pass  # Column already exists

        # Invalidate cached books previously recorded with NULL end_time to avoid
        # issues with duration-based search rules
        cursor = await db.execute(
            "DELETE FROM books WHERE id IN (SELECT DISTINCT book_id FROM chapters WHERE end_time IS NULL)"
        )
        if cursor.rowcount > 0:
            logger.info(f"Invalidated {cursor.rowcount} cached book(s) missing chapter end times; will re-sync")

        await db.commit()
    logger.info(f"Chapter search database initialized at {DB_PATH}")


async def upsert_book(
    *,
    id: str,
    library_id: str,
    name: str,
    author: Optional[str],
    series: Optional[str],
    series_sequence: Optional[str],
    subtitle: Optional[str],
    duration: Optional[float],
    num_audio_files: Optional[int],
    has_cover: bool,
    chapters: list[dict],
    authors: list[str],
    series_list: list[dict],
    listing_signature: Optional[str] = None,
) -> None:
    """Insert or update a book and its chapters.

    `series_list` holds every series as {"name", "sequence"}; `series`/`series_sequence` are its
    first entry. The metadata comes from a full item download, so it replaces what was cached
    (an author or series removed in ABS goes too). `listing_signature` is kept when None, for
    re-downloads that don't come from the library listing."""
    async with _get_db() as db:
        await db.execute(
            """
            INSERT INTO books (
                id, library_id, name, author, series, series_sequence,
                subtitle, duration, num_audio_files, has_cover,
                authors_json, series_json, listing_signature
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                library_id=excluded.library_id,
                name=excluded.name,
                author=excluded.author,
                series=excluded.series,
                series_sequence=excluded.series_sequence,
                subtitle=excluded.subtitle,
                duration=COALESCE(excluded.duration, duration),
                num_audio_files=COALESCE(excluded.num_audio_files, num_audio_files),
                has_cover=excluded.has_cover,
                authors_json=excluded.authors_json,
                series_json=excluded.series_json,
                listing_signature=COALESCE(excluded.listing_signature, listing_signature)
            """,
            (
                id,
                library_id,
                name,
                author,
                series,
                series_sequence,
                subtitle,
                duration,
                num_audio_files,
                int(has_cover),
                json.dumps(authors),
                json.dumps(series_list),
                listing_signature,
            ),
        )
        # Replace chapters entirely
        await db.execute("DELETE FROM chapters WHERE book_id = ?", (id,))
        await db.executemany(
            "INSERT INTO chapters (book_id, position, title, start_time, end_time) VALUES (?, ?, ?, ?, ?)",
            [(id, i, ch["title"], ch["start_time"], ch.get("end_time")) for i, ch in enumerate(chapters)],
        )
        await db.commit()


async def get_cached_listings(library_id: str) -> dict[str, CachedListing]:
    """Return what the cache holds about each of a library's books, by book ID."""
    async with _get_db() as db:
        async with db.execute(
            """SELECT id, name, author, series, series_sequence, listing_signature
               FROM books WHERE library_id = ?""",
            (library_id,),
        ) as cursor:
            return {
                row["id"]: CachedListing(
                    name=row["name"],
                    author=row["author"],
                    series=row["series"],
                    series_sequence=row["series_sequence"],
                    listing_signature=row["listing_signature"],
                )
                async for row in cursor
            }


async def set_listing_metadata(entries: list[tuple[str, list[str], list[dict], str]]) -> None:
    """Record (book_id, authors, series_list, listing_signature) for books that sync didn't need
    to download again."""
    if not entries:
        return
    async with _get_db() as db:
        await db.executemany(
            "UPDATE books SET authors_json = ?, series_json = ?, listing_signature = ? WHERE id = ?",
            [
                (json.dumps(authors), json.dumps(series_list), signature, book_id)
                for book_id, authors, series_list, signature in entries
            ],
        )
        await db.commit()


def _decode_book(row: aiosqlite.Row) -> dict:
    """Turn a books row into the dict callers see: lists for authors and series, bools for flags."""
    book = dict(row)
    authors_json = book.get("authors_json")
    series_json = book.get("series_json")
    for column in _INTERNAL_COLUMNS:
        book.pop(column, None)
    if authors_json is not None:
        book["authors"] = json.loads(authors_json)
    else:
        # Cached before the lists existed and not synced since: ABS joins author names with ", "
        book["authors"] = [a.strip() for a in (book.get("author") or "").split(",") if a.strip()]
    if series_json is not None:
        book["series_list"] = json.loads(series_json)
    else:
        book["series_list"] = (
            [{"name": book["series"], "sequence": book.get("series_sequence")}] if book.get("series") else []
        )
    book["is_ignored"] = bool(book["is_ignored"])
    book["has_cover"] = bool(book["has_cover"])
    return book


async def get_books_for_library(library_id: str) -> list[dict]:
    """Return all books with their chapters for a given library."""
    async with _get_db() as db:
        async with db.execute(
            """SELECT b.*, (ib.book_id IS NOT NULL) AS is_ignored
               FROM books b
               LEFT JOIN ignored_books ib ON b.id = ib.book_id
               WHERE b.library_id = ?
               ORDER BY b.name""",
            (library_id,),
        ) as cursor:
            books = [_decode_book(row) for row in await cursor.fetchall()]

        for book in books:
            async with db.execute(
                "SELECT title, start_time, end_time FROM chapters WHERE book_id = ? ORDER BY position",
                (book["id"],),
            ) as cursor:
                book["chapters"] = [dict(row) for row in await cursor.fetchall()]

    return books


async def set_ignore(book_id: str, ignored: bool) -> None:
    """Set the ignore status of a book."""
    async with _get_db() as db:
        if ignored:
            await db.execute("INSERT OR IGNORE INTO ignored_books (book_id) VALUES (?)", (book_id,))
        else:
            await db.execute("DELETE FROM ignored_books WHERE book_id = ?", (book_id,))
        await db.commit()


async def get_book(book_id: str) -> Optional[dict]:
    """Return a single book with its chapters, or None if not cached."""
    async with _get_db() as db:
        async with db.execute(
            """SELECT b.*, (ib.book_id IS NOT NULL) AS is_ignored
               FROM books b
               LEFT JOIN ignored_books ib ON b.id = ib.book_id
               WHERE b.id = ?""",
            (book_id,),
        ) as cursor:
            row = await cursor.fetchone()
        if not row:
            return None
        book = _decode_book(row)
        async with db.execute(
            "SELECT title, start_time, end_time FROM chapters WHERE book_id = ? ORDER BY position",
            (book_id,),
        ) as cursor:
            book["chapters"] = [dict(r) for r in await cursor.fetchall()]
    return book


async def upsert_chapters_for_book(book_id: str, chapters: list[dict]) -> None:
    """Replace chapter data for a cached book (used after ABS save)."""
    async with _get_db() as db:
        async with db.execute("SELECT id FROM books WHERE id = ?", (book_id,)) as cursor:
            if not await cursor.fetchone():
                return  # Book not in cache, nothing to update
        await db.execute("DELETE FROM chapters WHERE book_id = ?", (book_id,))
        await db.executemany(
            "INSERT INTO chapters (book_id, position, title, start_time, end_time) VALUES (?, ?, ?, ?, ?)",
            [(book_id, i, ch["title"], ch["start_time"], ch.get("end_time")) for i, ch in enumerate(chapters)],
        )
        await db.commit()


async def delete_books_for_library(library_id: str) -> int:
    """Delete all cached books (and chapters via cascade) for a library. Returns count deleted."""
    async with _get_db() as db:
        async with db.execute("SELECT COUNT(*) as cnt FROM books WHERE library_id = ?", (library_id,)) as cursor:
            row = await cursor.fetchone()
            count = row["cnt"] if row else 0
        await db.execute("DELETE FROM books WHERE library_id = ?", (library_id,))
        await db.commit()
    return count


async def delete_all_books() -> None:
    """Delete all cached data."""
    async with _get_db() as db:
        await db.execute("DELETE FROM books")
        await db.commit()
