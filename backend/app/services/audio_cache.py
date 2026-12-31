"""Persistent cache of the audio files Achew downloads from Audiobookshelf.

Caching is **opt-in**: it only takes effect when the ``ACHEW_AUDIO_CACHE_DIR``
environment variable points at a writable directory. When it is unset (or
empty, or unusable) nothing changes: every pipeline downloads the book's audio
into its temporary directory and deletes it on cleanup.

When enabled, each Audiobookshelf audio file is stored once under the cache
directory, keyed by its Audiobookshelf inode id (``ino``) and keeping its
extension. A pipeline exposes the cached copy inside its own temp directory by
symlinking it (or hard-linking, or copying, when a symlink is not allowed), so
cleaning up the temp directory never touches the cached bytes. A cached copy
only counts as complete when its size matches the Audiobookshelf metadata, so
a file replaced on the server is fetched again. There is no automatic eviction:
delete the directory to reclaim disk space.
"""

import logging
import os
import shutil
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

ENV_VAR = "ACHEW_AUDIO_CACHE_DIR"

# Fresh downloads land next to their entry with this suffix and are only moved
# into place once complete, so an interrupted download is never reused.
_PART_SUFFIX = ".part"


class AudioCache:
    """A directory of downloaded Audiobookshelf audio files, keyed by ``ino``."""

    def __init__(self, cache_dir: Path) -> None:
        self.cache_dir = cache_dir

    @classmethod
    def from_env(cls) -> Optional["AudioCache"]:
        """Read ``ACHEW_AUDIO_CACHE_DIR``, returning ``None`` when caching is off.

        Unset or empty disables caching, as does a directory that cannot be
        created or written to (logged as a warning); the caller then downloads
        as usual.
        """
        raw = os.getenv(ENV_VAR)
        if not raw or not raw.strip():
            return None

        cache_dir = Path(raw).expanduser()
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            if not os.access(cache_dir, os.W_OK):
                raise PermissionError(f"{cache_dir} is not writable")
        except OSError as e:
            logger.warning(f"Audio cache disabled, cannot use {cache_dir}: {e}")
            return None
        return cls(cache_dir)

    def reuse(self, ino: str, rel_path: str, size: int, link_path: str) -> bool:
        """Expose a complete cached copy of the file at ``link_path``.

        Returns False, leaving the download to the caller, when there is no
        complete copy for ``ino`` or the copy cannot be exposed.
        """
        entry = self._entry_path(ino, rel_path)
        try:
            complete = size > 0 and os.path.isfile(entry) and os.path.getsize(entry) == size
        except OSError:
            complete = False
        if not complete:
            return False
        try:
            _expose(entry, link_path)
        except OSError as e:
            logger.warning(f"Could not use cached copy of {rel_path} at {link_path}: {e}")
            return False
        return True

    def download_target(self, ino: str, rel_path: str) -> str:
        """Where a fresh download of the file should be written."""
        entry = self._entry_path(ino, rel_path)
        return str(entry.with_name(entry.name + _PART_SUFFIX))

    def store(self, download_target: str, link_path: str) -> None:
        """Move a finished download from ``download_target`` into the cache and expose it at ``link_path``.

        Raises ``OSError`` when the download cannot be moved or exposed.
        """
        entry = Path(download_target[: -len(_PART_SUFFIX)])
        os.replace(download_target, entry)
        _expose(entry, link_path)

    def discard(self, download_target: str) -> None:
        """Delete a download that will not be kept, so a failed one cannot fill the cache disk."""
        try:
            os.remove(download_target)
        except FileNotFoundError:
            pass
        except OSError as e:
            logger.warning(f"Could not remove partial cache download {download_target}: {e}")

    def _entry_path(self, ino: str, rel_path: str) -> Path:
        ext = os.path.splitext(rel_path)[1]
        return self.cache_dir / f"{ino}{ext}"


def _expose(entry: Path, link_path: str) -> None:
    """Make the cached file ``entry`` available at ``link_path``.

    A symlink costs nothing, but Windows only lets privileged processes create
    them, and hard links only work within one filesystem, so fall back to each
    in turn and copy as a last resort. Whatever ends up at ``link_path`` may be
    the cached bytes themselves, so callers must only ever read from it.
    """
    if os.path.lexists(link_path):
        os.remove(link_path)
    try:
        os.symlink(os.path.abspath(entry), link_path)
        return
    except OSError:
        pass
    try:
        os.link(entry, link_path)
        return
    except OSError:
        pass
    shutil.copyfile(entry, link_path)
