"""ABS library sync service for Chapter Search.

Fetches book metadata and chapter data from ABS, storing it in the local SQLite cache.
Books already in the cache are skipped unless the library listing shows their title, authors or
series changed; only new or changed books are fetched. Chapter edits made directly in
Audiobookshelf don't show in the listing: use "Clear Cache" (or Refresh on the results page) to
force a re-sync.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Callable, Optional

import aiohttp

from ...core.config import get_app_config
from .database import CachedListing, get_cached_listings, set_listing_metadata, upsert_book

logger = logging.getLogger(__name__)

# Max concurrent requests when fetching full book details
FETCH_CONCURRENCY = 6

# Number of items to request per page from the library endpoint
PAGE_SIZE = 100


def _abs_config():
    return get_app_config().abs


def _headers() -> dict:
    return {"Authorization": f"Bearer {_abs_config().api_key}"}


def _base_url() -> str:
    return _abs_config().url


async def sync_library(
    library_id: str,
    progress_cb: Callable[[str, int, int], None],
    cancel_event: asyncio.Event,
) -> tuple[int, int]:
    """
    Sync a library's chapter data to the local SQLite cache.

    Books already in the cache are skipped unless their title, authors or series changed in ABS.
    Clear the cache to force a full re-sync.

    Args:
        library_id: ABS library ID
        progress_cb: called as progress_cb(task_name, current, total)
        cancel_event: set this to cancel the sync

    Returns:
        (synced_count, skipped_count) — books fetched vs. already cached
    """
    cached = await get_cached_listings(library_id)

    async with aiohttp.ClientSession() as session:
        # Phase 1: collect all item IDs from ABS
        all_items = await _fetch_all_library_items(session, library_id, progress_cb, cancel_event)
        if cancel_event.is_set():
            return 0, 0

        # Phase 2: filter to items that are new or changed
        items_to_fetch, unchanged = _plan_fetches(all_items, cached)
        await set_listing_metadata(unchanged)
        skipped = len(all_items) - len(items_to_fetch)
        total = len(items_to_fetch)

        logger.info(f"Library {library_id}: {len(all_items)} total, {total} to fetch, {skipped} already cached")

        if total == 0:
            progress_cb("sync", len(all_items), len(all_items))
            return 0, skipped

        # Phase 3: fetch full book details in parallel
        semaphore = asyncio.Semaphore(FETCH_CONCURRENCY)
        completed = 0

        async def fetch_and_store(item: dict) -> None:
            nonlocal completed
            if cancel_event.is_set():
                return
            async with semaphore:
                if cancel_event.is_set():
                    return
                await _fetch_and_cache_book(session, library_id, item)
                completed += 1
                progress_cb("sync", completed, total)

        tasks = [asyncio.create_task(fetch_and_store(item)) for item in items_to_fetch]
        await asyncio.gather(*tasks, return_exceptions=True)

    synced = completed
    return synced, skipped


async def _fetch_all_library_items(
    session: aiohttp.ClientSession,
    library_id: str,
    progress_cb: Callable,
    cancel_event: asyncio.Event,
) -> list[dict]:
    """Page through the library items endpoint and collect lightweight item metadata."""
    url = f"{_base_url()}/api/libraries/{library_id}/items"
    page = 0
    all_items: list[dict] = []

    while True:
        if cancel_event.is_set():
            break

        params = {
            "sort": "addedAt",
            "desc": 1,
            "limit": PAGE_SIZE,
            "page": page,
        }

        try:
            async with session.get(url, headers=_headers(), params=params) as resp:
                if resp.status != 200:
                    logger.error(f"Failed to fetch library items page {page}: {resp.status}")
                    break
                data = await resp.json()
        except Exception as e:
            logger.error(f"Error fetching library items page {page}: {e}")
            break

        results = data.get("results", [])
        all_items.extend(entry for entry in map(_listing_entry, results) if entry is not None)

        total_items = data.get("total", 0)
        fetched_so_far = (page + 1) * PAGE_SIZE
        logger.debug(f"Library items page {page}: got {len(results)}, total={total_items}")

        if fetched_so_far >= total_items or not results:
            break
        page += 1

    return all_items


def _listing_entry(item: dict) -> Optional[dict]:
    """What sync needs from one library-listing item, or None if it isn't an audiobook."""
    media = item.get("media", {})
    if media.get("numAudioFiles", 0) <= 0:
        return None
    metadata = media.get("metadata", {})
    name = metadata.get("title") or ""
    # The listing is minified: authors and series come only as ABS's ", "-joined strings,
    # which can't be split reliably (a series name can contain ", ")
    author_name = metadata.get("authorName") or ""
    series_name = metadata.get("seriesName") or ""
    return {
        "id": item["id"],
        "name": name,
        "author_name": author_name,
        "series_name": series_name,
        "signature": json.dumps([name, author_name, series_name]),
    }


async def _fetch_and_cache_book(
    session: aiohttp.ClientSession,
    library_id: str,
    item: dict,
) -> None:
    """Fetch full book details and upsert into SQLite cache."""
    book_id = item["id"]
    url = f"{_base_url()}/api/items/{book_id}"

    try:
        async with session.get(url, headers=_headers(), params={"expanded": 1}) as resp:
            if resp.status != 200:
                logger.warning(f"Failed to fetch book {book_id}: {resp.status}")
                return
            data = await resp.json()
    except Exception as e:
        logger.warning(f"Error fetching book {book_id}: {e}")
        return

    await _cache_book(library_id, item, data)


async def _cache_book(library_id: str, item: dict, data: dict) -> None:
    """Store a full (expanded) item from ABS; `item` is its listing entry, or just {"id"}."""
    book_id = item["id"]
    media = data.get("media", {})
    metadata = media.get("metadata", {})
    chapters_raw = media.get("chapters", [])
    authors = _extract_authors(metadata)
    series_list = _extract_series_list(metadata)

    chapters = [
        {
            "title": ch.get("title", ""),
            "start_time": float(ch.get("start", 0)),
            "end_time": float(ch.get("end", 0)),
        }
        for ch in chapters_raw
    ]

    has_cover = bool(media.get("coverPath"))

    audio_files = media.get("audioFiles") or []
    duration = media.get("duration") or sum((f.get("duration") or 0) for f in audio_files) or None
    num_audio_files = media.get("numAudioFiles") or len(audio_files)

    await upsert_book(
        id=book_id,
        library_id=library_id,
        name=metadata.get("title", item.get("name", "")),
        author=metadata.get("authorName") or ", ".join(authors) or None,
        series=series_list[0]["name"] if series_list else None,
        series_sequence=series_list[0]["sequence"] if series_list else None,
        subtitle=metadata.get("subtitle"),
        duration=duration,
        num_audio_files=num_audio_files,
        has_cover=has_cover,
        chapters=chapters,
        authors=authors,
        series_list=series_list,
        listing_signature=item.get("signature"),
    )


async def sync_specific_books(
    library_id: str,
    book_ids: list[str],
    progress_cb: Callable[[str, int, int], None],
    cancel_event: asyncio.Event,
) -> int:
    """Re-fetch and cache full details for a specific list of books. Returns count synced."""
    total = len(book_ids)
    completed = 0
    semaphore = asyncio.Semaphore(FETCH_CONCURRENCY)

    async with aiohttp.ClientSession() as session:

        async def fetch_and_store(book_id: str) -> None:
            nonlocal completed
            if cancel_event.is_set():
                return
            async with semaphore:
                if cancel_event.is_set():
                    return
                await _fetch_and_cache_book(session, library_id, {"id": book_id})
                completed += 1
                progress_cb("sync", completed, total)

        tasks = [asyncio.create_task(fetch_and_store(bid)) for bid in book_ids]
        await asyncio.gather(*tasks, return_exceptions=True)

    return completed


def _plan_fetches(
    items: list[dict], cached: dict[str, CachedListing]
) -> tuple[list[dict], list[tuple[str, list[str], list[dict], str]]]:
    """Split the listing into books to download and cached books whose listing data can be
    recorded without a download.

    Returns (items_to_fetch, unchanged) where `unchanged` holds (book_id, authors, series_list,
    listing_signature) for books cached before the listing signature existed."""
    to_fetch: list[dict] = []
    unchanged: list[tuple[str, list[str], list[dict], str]] = []
    for item in items:
        entry = cached.get(item["id"])
        if entry is None:
            to_fetch.append(item)
        elif entry.listing_signature is None:
            lists = _lists_from_listing(item, entry)
            if lists is None:
                to_fetch.append(item)
            else:
                unchanged.append((item["id"], lists[0], lists[1], item["signature"]))
        elif entry.listing_signature != item["signature"]:
            to_fetch.append(item)
    return to_fetch, unchanged


def _lists_from_listing(item: dict, cached: CachedListing) -> Optional[tuple[list[str], list[dict]]]:
    """Authors and series of a book cached before the cache stored them as lists, worked out from
    its cached first series and the listing's strings when they leave no doubt. None means the
    book must be downloaded again: it has several authors or series (whose joined names can't be
    split safely), or its title, authors or series changed."""
    author_name = item["author_name"]
    series_name = item["series_name"]
    if item["name"] != cached.name or author_name != (cached.author or "") or ", " in author_name:
        return None
    authors = [author_name] if author_name else []
    if not series_name:
        return (authors, []) if cached.series is None else None
    if cached.series is None:
        return None
    first = {"name": cached.series, "sequence": cached.series_sequence or None}
    # ABS's seriesName is each series as "Name #sequence" (or just "Name"), joined with ", "
    if series_name != _format_series(first):
        return None
    return authors, [first]


def _format_series(series: dict) -> str:
    return f"{series['name']} #{series['sequence']}" if series.get("sequence") else series["name"]


def _extract_authors(metadata: dict) -> list[str]:
    """Every author's name. A full item lists them; ABS joins `authorName` with ", " as a fallback."""
    authors = metadata.get("authors")
    if isinstance(authors, list) and authors:
        return [a["name"] for a in authors if isinstance(a, dict) and a.get("name")]
    return [a.strip() for a in (metadata.get("authorName") or "").split(",") if a.strip()]


def _extract_series_list(metadata: dict) -> list[dict]:
    """Every series as {"name", "sequence"}, in ABS's order (the sequence is None when unset)."""
    series = metadata.get("series")
    if isinstance(series, dict):
        series = [series]
    if not isinstance(series, list):
        return []
    return [
        {"name": s["name"], "sequence": s.get("sequence") or None}
        for s in series
        if isinstance(s, dict) and s.get("name")
    ]
