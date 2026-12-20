"""Tests for books that have no cover art (app/models/abs.py).

Audiobookshelf sends `coverPath: null` for these, which used to fail validation and
surface as "Book not found or inaccessible".
"""

from app.models.abs import Book


def _book(cover_path: str | None) -> dict:
    return {
        "id": "book-1",
        "addedAt": 1,
        "updatedAt": 1,
        "media": {
            "metadata": {"title": "No Cover", "genres": [], "publishedYear": None, "description": None},
            "coverPath": cover_path,
        },
    }


def test_book_with_null_cover_path_is_accepted():
    book = Book(**_book(None))

    assert book.media.coverPath is None


def test_cover_path_is_kept_when_present():
    book = Book(**_book("/metadata/items/book-1/cover.jpg"))

    assert book.media.coverPath == "/metadata/items/book-1/cover.jpg"
