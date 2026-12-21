"""
Memory Storage Backend for Loki Mode

JSON-based storage with progressive disclosure layers.
Handles episodic, semantic, and procedural memory persistence.
Includes importance scoring with decay and retrieval boost.
Supports namespace-based project isolation (v5.19.0).
"""

import json
import math
import os
import re
import tempfile
import shutil
import fcntl
import threading
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Optional, List, Dict, Any, Union
from contextlib import contextmanager

# Import schemas (will be created in parallel)
try:
    from .schemas import EpisodeTrace, SemanticPattern, ProceduralSkill
except ImportError:
    # Allow module to load even if schemas not yet available
    EpisodeTrace = Any
    SemanticPattern = Any
    ProceduralSkill = Any


# Default namespace constant
DEFAULT_NAMESPACE = "default"

# Per-namespace byte cap for stored memory entries (episodic, semantic, skills).
# Oldest entries are evicted first. 0 disables the cap.
_DEFAULT_NAMESPACE_MAX_BYTES = 256 * 1024 * 1024
# Cap on bytes returned by view_file before the result is marked truncated.
_DEFAULT_VIEW_MAX_BYTES = 64 * 1024
_ENTRY_DIRS = ("episodic", "semantic", "skills")
# Only per-entry files are evictable: episodic/<date>/task-*.json and
# skills/*.json. Whole-store files (semantic/patterns.json) count toward the
# total but are never deleted, since one eviction would drop every pattern.
_EVICTABLE_GLOBS = ("episodic/*/task-*.json", "skills/*.json")


def _env_bytes(name: str, default: int) -> int:
    """Read a non-negative byte count from the environment, else default."""
    try:
        v = int(os.environ.get(name, ""))
    except ValueError:
        return default
    return v if v >= 0 else default
DEFAULT_TENANT = "default"

# Allowed namespace characters. A namespace becomes a single path segment under
# the memory root, so it must not contain separators, traversal, or whitespace.
_NAMESPACE_RE = re.compile(r'^[a-zA-Z0-9_-]+$')


def _validate_namespace_charset(namespace: str) -> None:
    """Reject a namespace whose characters could escape its directory.

    Charset-only check, shared by ``__init__`` and ``with_namespace`` so the two
    validation sites cannot drift. Callers are responsible for deciding whether a
    None/empty namespace is acceptable (it is in ``__init__`` for backward
    compat; it is rejected in ``with_namespace``); this only runs once a concrete
    non-default namespace string is present.

    Raises:
        ValueError: If the namespace contains anything outside [A-Za-z0-9_-].
    """
    if not _NAMESPACE_RE.match(namespace):
        raise ValueError(
            f"Invalid namespace '{namespace}': "
            "only alphanumeric characters, hyphens, and underscores are allowed"
        )


class MemoryStorage:
    """
    Storage backend for Loki Mode's memory system.

    Provides JSON-based storage with progressive disclosure layers:
    - Episodic: Specific interaction traces
    - Semantic: Generalized patterns
    - Skills: Learned procedures
    - Vectors: Embedding storage (future)

    All operations are atomic and support concurrent access via file locking.
    Supports namespace-based project isolation for memory separation.
    """

    # Process-wide read-only switch (the Python MCP server that set it is gone; kept for callers that set it).
    # When True, constructing a store creates nothing (no directories, no
    # index/timeline init, no cleanup), reads take no lock file, and any write
    # raises (every public mutator calls _check_writable). A missing store
    # simply reads as empty.
    READ_ONLY = False

    @staticmethod
    def _check_writable() -> None:
        """Raise PermissionError when the process-wide READ_ONLY flag is set."""
        if MemoryStorage.READ_ONLY:
            raise PermissionError("memory store is read-only in this process")

    VERSION = "1.1.0"

    def __init__(
        self,
        base_path: str = ".loki/memory",
        namespace: Optional[str] = None,
    ):
        """
        Initialize the memory storage backend.

        Args:
            base_path: Base directory for all memory storage.
                       Defaults to .loki/memory in current working directory.
            namespace: Optional namespace for project isolation.
                       If provided, memories are stored in base_path/{namespace}/
                       Defaults to None (uses base_path directly for backward compat).
        """
        # LOKI_MEMORY_BASE_PATH env override (Phase F cross-project context).
        # When set, all MemoryStorage instances under the same app graph
        # write to the shared memory dir. Backward compatible: when unset,
        # the caller-provided base_path is used (original behavior).
        effective_base = os.environ.get("LOKI_MEMORY_BASE_PATH", base_path)
        self._root_path = Path(effective_base)
        self._namespace = namespace

        # Validate namespace to prevent path traversal. None/empty is accepted
        # here for backward compat (it selects the default, un-namespaced root);
        # only a concrete non-default namespace is charset-checked.
        if namespace and namespace != DEFAULT_NAMESPACE:
            _validate_namespace_charset(namespace)

        # Calculate effective base path (with namespace if specified)
        if namespace and namespace != DEFAULT_NAMESPACE:
            self.base_path = self._root_path / namespace
        else:
            self.base_path = self._root_path

        # Reentrant lock tracking: prevents deadlock when _file_lock is
        # called on the same path from nested operations in the same thread.
        self._held_locks: threading.local = threading.local()

        if not MemoryStorage.READ_ONLY:
            self._ensure_directories()
            self._ensure_index()
            self._ensure_timeline()

    @property
    def namespace(self) -> Optional[str]:
        """Get the current namespace."""
        return self._namespace

    @property
    def root_path(self) -> Path:
        """Get the root memory path (before namespace)."""
        return self._root_path

    def with_namespace(self, namespace: str) -> "MemoryStorage":
        """
        Create a new MemoryStorage instance with a different namespace.

        This allows switching namespaces while maintaining the same root path.

        Args:
            namespace: The namespace to switch to

        Returns:
            New MemoryStorage instance for the specified namespace

        Raises:
            ValueError: If namespace is empty/None/non-string, or contains
                characters outside [A-Za-z0-9_-] (path-traversal defense).
        """
        # with_namespace is an explicit "switch to this namespace" call, so an
        # empty, None, whitespace-only, or non-string namespace is meaningless
        # and must be rejected rather than silently resolving to the default
        # root (which is what __init__ would do with a falsy namespace). Reject,
        # do not normalize: normalization would mask a caller bug.
        if not isinstance(namespace, str) or not namespace.strip():
            raise ValueError(
                f"Invalid namespace {namespace!r}: "
                "must be a non-empty string"
            )
        if namespace != DEFAULT_NAMESPACE:
            _validate_namespace_charset(namespace)
        return MemoryStorage(
            base_path=str(self._root_path),
            namespace=namespace,
        )

    # -------------------------------------------------------------------------
    # Directory and File Management
    # -------------------------------------------------------------------------

    def _ensure_directories(self) -> None:
        """Create all required directories if they don't exist."""
        directories = [
            self.base_path / "episodic",
            self.base_path / "semantic",
            self.base_path / "skills",
            self.base_path / "vectors",
        ]
        for directory in directories:
            directory.mkdir(parents=True, exist_ok=True)

        # Clean up stale lock files from previous crashed processes
        self._cleanup_stale_locks()
        # BUG-EP-015: Clean up orphaned temp files from kill -9 crashes
        self._cleanup_stale_tmp_files()

    def _cleanup_stale_locks(self) -> None:
        """Remove stale .lock files older than 5 minutes (safe with concurrent processes).

        Uses file age in seconds (monotonic comparison) instead of wall-clock
        datetime comparison, which breaks when the system clock jumps.
        """
        try:
            import time
            now_mono = time.monotonic()
            now_real = time.time()
            stale_seconds = 300  # 5 minutes
            for lock_file in self.base_path.rglob("*.lock"):
                try:
                    file_mtime = lock_file.stat().st_mtime
                    age_seconds = now_real - file_mtime
                    if age_seconds > stale_seconds:
                        # mtime alone is not proof the lock is abandoned: a
                        # long-running (>5min) writer still holds it. Unlinking
                        # it creates a new inode so a fresh writer can flock the
                        # new file while the old holder keeps writing the old
                        # one (two concurrent writers). Only remove it if we can
                        # take the lock ourselves (i.e. nobody holds it).
                        probe_fd = None
                        try:
                            probe_fd = open(lock_file, "a")
                            fcntl.flock(probe_fd.fileno(),
                                        fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except (OSError, BlockingIOError):
                            # Held by a live process -- leave it alone.
                            continue
                        finally:
                            if probe_fd is not None:
                                try:
                                    fcntl.flock(probe_fd.fileno(),
                                                fcntl.LOCK_UN)
                                except OSError:
                                    pass
                                probe_fd.close()
                        lock_file.unlink()
                except OSError:
                    pass
        except OSError:
            pass

    def _cleanup_stale_tmp_files(self) -> None:
        """Remove orphaned .tmp files older than 5 minutes from crash recovery.

        BUG-EP-015: When a process is killed with SIGKILL during an atomic
        write, the temp file (.tmp_*.json) is left behind because the rename
        never completes. These accumulate over time.
        """
        try:
            import time
            now_real = time.time()
            stale_seconds = 300  # 5 minutes
            for tmp_file in self.base_path.rglob(".tmp_*.json"):
                try:
                    file_mtime = tmp_file.stat().st_mtime
                    age_seconds = now_real - file_mtime
                    if age_seconds > stale_seconds:
                        tmp_file.unlink()
                except OSError:
                    pass
        except OSError:
            pass

    def _ensure_index(self) -> None:
        """Initialize or repair index.json if it doesn't exist or is corrupted."""
        index_path = self.base_path / "index.json"
        needs_init = not index_path.exists()

        # BUG-EP-012: Check for corrupted index.json (exists but invalid JSON)
        if not needs_init:
            try:
                text = index_path.read_text(encoding="utf-8", errors="replace")
                json.loads(text)
            except (json.JSONDecodeError, OSError):
                import logging
                logging.getLogger(__name__).warning(
                    "Corrupted index.json detected, recreating from scratch"
                )
                needs_init = True

        if needs_init:
            initial_index = {
                "version": self.VERSION,
                "last_updated": datetime.now(timezone.utc).isoformat(),
                "topics": []
            }
            self._atomic_write(index_path, initial_index)

    def _ensure_timeline(self) -> None:
        """Initialize or repair timeline.json if it doesn't exist or is corrupted."""
        timeline_path = self.base_path / "timeline.json"
        needs_init = not timeline_path.exists()

        # BUG-EP-012: Check for corrupted timeline.json (exists but invalid JSON)
        if not needs_init:
            try:
                text = timeline_path.read_text(encoding="utf-8", errors="replace")
                json.loads(text)
            except (json.JSONDecodeError, OSError):
                import logging
                logging.getLogger(__name__).warning(
                    "Corrupted timeline.json detected, recreating from scratch"
                )
                needs_init = True

        if needs_init:
            initial_timeline = {
                "version": self.VERSION,
                "last_updated": datetime.now(timezone.utc).isoformat(),
                "recent_actions": [],
                "key_decisions": [],
                "active_context": {}
            }
            self._atomic_write(timeline_path, initial_timeline)

    # -------------------------------------------------------------------------
    # File I/O Utilities
    # -------------------------------------------------------------------------

    @contextmanager
    def _file_lock(self, path: Path, exclusive: bool = True):
        """
        Context manager for reentrant file locking.

        If the current thread already holds the lock for this path,
        the call is a no-op (avoids deadlock from nested lock acquisition).

        Args:
            path: Path to the file to lock
            exclusive: If True, acquire exclusive lock. Otherwise shared lock.

        Yields:
            File handle with lock held
        """
        if MemoryStorage.READ_ONLY:
            # No lock file may be created; reads proceed unlocked.
            yield
            return

        lock_path = path.with_suffix(path.suffix + ".lock")
        lock_key = str(lock_path)

        # Check if this thread already holds the lock (reentrant case)
        if not hasattr(self._held_locks, "paths"):
            self._held_locks.paths = set()

        if lock_key in self._held_locks.paths:
            # Already held by this thread -- skip to avoid deadlock
            yield
            return

        lock_path.parent.mkdir(parents=True, exist_ok=True)

        lock_file = None
        try:
            # Create lock file if it doesn't exist
            lock_file = open(lock_path, "w")
            lock_type = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
            fcntl.flock(lock_file.fileno(), lock_type)
            self._held_locks.paths.add(lock_key)
            yield
        finally:
            self._held_locks.paths.discard(lock_key)
            if lock_file is not None:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
                lock_file.close()
                # Do NOT os.remove(lock_path) here. Unlinking the lock file on
                # release is a flock+unlink inode-replacement race: with 3+
                # contenders, holder A unlinks inode-1 after B (blocked on it)
                # acquires it, then C opens the path, finds it gone, creates
                # inode-2, and flocks inode-2 -- entering the critical section
                # while B is still inside. That dropped index.json topics under
                # concurrent store_pattern/store_episode (reproduced on Linux
                # py3.13, 16 threads). Persistent lock files are the standard
                # flock pattern; stale ones are GC'd by _cleanup_stale_locks,
                # which is itself flock-safe (probe-before-unlink, wave-6).

    def _atomic_write(self, path: Path, data: dict) -> None:
        """
        Atomically write JSON data to a file.

        Uses a temporary file and atomic rename to prevent corruption.

        Args:
            path: Target file path
            data: Dictionary to serialize as JSON
        """
        if MemoryStorage.READ_ONLY:
            raise PermissionError("memory store is read-only in this process")
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)

        with self._file_lock(path, exclusive=True):
            # Write to temp file in same directory for atomic rename
            fd, temp_path = tempfile.mkstemp(
                dir=path.parent,
                prefix=".tmp_",
                suffix=".json"
            )
            try:
                with os.fdopen(fd, "w") as f:
                    json.dump(data, f, indent=2, default=str)
                # Atomic rename
                shutil.move(temp_path, path)
            except Exception:
                # Clean up temp file on error
                if os.path.exists(temp_path):
                    os.unlink(temp_path)
                raise

        self._enforce_namespace_cap(keep=path)

    def _enforce_namespace_cap(self, keep: Path) -> None:
        """Evict oldest memory entries until the namespace is within its byte cap.

        Cap is LOKI_MEMORY_NAMESPACE_MAX_BYTES (0 disables). Only entry files
        under episodic/, semantic/ and skills/ count and are evicted; the file
        just written (``keep``) is never evicted. Each eviction is logged.
        """
        cap = _env_bytes("LOKI_MEMORY_NAMESPACE_MAX_BYTES", _DEFAULT_NAMESPACE_MAX_BYTES)
        if cap == 0:
            return
        base = Path(self.base_path)
        try:
            rel = Path(keep).relative_to(base)
        except ValueError:
            return
        if not rel.parts or rel.parts[0] not in _ENTRY_DIRS:
            return
        entries = []
        total = 0
        for d in _ENTRY_DIRS:
            for f in (base / d).rglob("*.json"):
                if f.name.startswith(".tmp_"):
                    continue
                try:
                    st = f.stat()
                except OSError:
                    continue
                entries.append((st.st_mtime, str(f), st.st_size, f))
                total += st.st_size
        if total <= cap:
            return
        import logging
        log = logging.getLogger(__name__)
        evictable = set()
        for g in _EVICTABLE_GLOBS:
            evictable.update(str(f) for f in base.glob(g))
        for _mtime, _name, size, f in sorted(entries):
            if total <= cap:
                break
            if f == Path(keep) or str(f) not in evictable:
                continue
            try:
                f.unlink()
            except OSError:
                continue  # total only drops on a successful unlink
            total -= size
            log.warning(
                "memory namespace %s over %d bytes: evicted oldest entry %s (%d bytes)",
                self._namespace or DEFAULT_NAMESPACE, cap, f, size,
            )

    def _load_json(self, path: Path) -> Optional[dict]:
        """
        Load JSON data from a file.

        Per-file resilience (Triage #15): a single corrupt, unreadable, or
        non-UTF8 file must NOT propagate an exception to callers iterating
        over many files (e.g. ``.loki/memory/episodic/*.json``). On any
        load failure we log a warning and return None so the caller can
        skip and continue.

        Args:
            path: Path to JSON file

        Returns:
            Parsed JSON as dictionary, or None if file doesn't exist,
            is unreadable, contains invalid JSON, or is not UTF-8.
        """
        path = Path(path)
        if not path.exists():
            return None

        try:
            with self._file_lock(path, exclusive=False):
                with open(path, "r", encoding="utf-8") as f:
                    try:
                        return json.load(f)
                    except json.JSONDecodeError as exc:
                        import logging
                        logging.getLogger(__name__).warning(
                            "Skipping corrupt JSON file %s: %s", path, exc
                        )
                        return None
                    except UnicodeDecodeError as exc:
                        import logging
                        logging.getLogger(__name__).warning(
                            "Skipping non-UTF8 JSON file %s: %s", path, exc
                        )
                        return None
        except (OSError, UnicodeDecodeError) as exc:
            # OSError covers I/O errors, permission errors, and missing
            # files that race with the existence check above.
            # UnicodeDecodeError can also surface from the file_lock /
            # open layer on some platforms.
            import logging
            logging.getLogger(__name__).warning(
                "Skipping unreadable JSON file %s: %s", path, exc
            )
            return None

    def _generate_id(self, prefix: str) -> str:
        """
        Generate a unique ID with the given prefix.

        Format: {prefix}-{timestamp}-{random}

        Args:
            prefix: Prefix for the ID (e.g., "episode", "pattern", "skill")

        Returns:
            Unique identifier string
        """
        import uuid
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
        random_suffix = uuid.uuid4().hex[:8]
        return f"{prefix}-{timestamp}-{random_suffix}"

    # -------------------------------------------------------------------------
    # Episode Storage
    # -------------------------------------------------------------------------

    @staticmethod
    def _sanitize_episode_id(episode_id) -> str:
        """
        Sanitize an episode id for use in a filename.

        Separators and "." segments cannot leak into the path (mirrors
        save_skill). save_episode and load_episode must use the SAME transform
        or a round-tripped id with ":", "/", or "." chars would write to one
        file and read from another.
        """
        return "".join(
            c if c.isalnum() or c in "-_" else "_"
            for c in str(episode_id)
        )

    @staticmethod
    def _stamp_lifecycle(data: dict) -> None:
        """Default tenant and resolve ttl_seconds into expires_at (P12-42). Old records stay valid without either."""
        data["tenant"] = data.get("tenant") or DEFAULT_TENANT
        if data.get("ttl_seconds") is not None and not data.get("expires_at"):
            data["expires_at"] = (datetime.now(timezone.utc) + timedelta(seconds=float(data["ttl_seconds"]))).isoformat()

    def save_episode(self, episode: EpisodeTrace) -> str:
        """
        Save an episode trace to storage.

        Episodes are stored in: episodic/{date}/task-{id}.json

        Args:
            episode: EpisodeTrace object to save

        Returns:
            Episode ID
        """
        self._check_writable()
        # Handle both dict and object
        if hasattr(episode, "to_dict"):
            episode_data = episode.to_dict()
        elif hasattr(episode, "__dict__"):
            episode_data = episode.__dict__.copy()
        else:
            episode_data = dict(episode)

        # Ensure episode has an ID
        episode_id = episode_data.get("id") or self._generate_id("episode")
        episode_data["id"] = episode_id

        # Stamp namespace so retrieval can verify isolation (cross-namespace
        # leak defense, v7.5.10). Defaults to DEFAULT_NAMESPACE for unscoped
        # storage instances.
        episode_data["_namespace"] = self._namespace or DEFAULT_NAMESPACE
        self._stamp_lifecycle(episode_data)

        # Determine storage path based on date
        timestamp = episode_data.get("timestamp", datetime.now(timezone.utc).isoformat())
        if isinstance(timestamp, str):
            date_str = timestamp[:10]  # Extract YYYY-MM-DD
        else:
            date_str = timestamp.strftime("%Y-%m-%d")

        # Path-traversal defense: a poisoned/round-tripped episode whose
        # timestamp is e.g. "../../../../tmp/evil" would otherwise escape the
        # memory root because the path is built straight from the field. Only
        # an exact YYYY-MM-DD date string is allowed as the directory; anything
        # else falls back to today's UTC date. The episode_id is also
        # sanitized (mirrors save_skill) so separators and "." segments cannot
        # leak into the filename.
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
            date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        safe_episode_id = self._sanitize_episode_id(episode_id)

        date_dir = self.base_path / "episodic" / date_str
        date_dir.mkdir(parents=True, exist_ok=True)

        file_path = date_dir / f"task-{safe_episode_id}.json"
        self._atomic_write(file_path, episode_data)

        return episode_id

    def load_episode(self, episode_id: str) -> Optional[dict]:
        """
        Load an episode trace by ID.

        Searches across all date directories.

        Note: Returns a raw dict, not an EpisodeTrace object.
        Callers should convert via EpisodeTrace.from_dict() if needed.

        Args:
            episode_id: The episode ID to load

        Returns:
            dict or None if not found
        """
        episodic_dir = self.base_path / "episodic"
        if not episodic_dir.exists():
            return None

        # Sanitize the same way save_episode does so an id carrying ":", "/",
        # or "." chars resolves to the file it was actually written to.
        safe_episode_id = self._sanitize_episode_id(episode_id)

        # Search all date directories
        for date_dir in episodic_dir.iterdir():
            if date_dir.is_dir():
                file_path = date_dir / f"task-{safe_episode_id}.json"
                if file_path.exists():
                    data = self._load_json(file_path)
                    if data:
                        return data  # Return raw dict; caller can convert

        return None

    def list_episodes(
        self,
        since: Optional[datetime] = None,
        limit: int = 100
    ) -> List[str]:
        """
        List episode IDs, optionally filtered by date.

        Args:
            since: Only return episodes after this datetime
            limit: Maximum number of episodes to return

        Returns:
            List of episode IDs, newest first
        """
        episodic_dir = self.base_path / "episodic"
        if not episodic_dir.exists():
            return []

        episodes = []

        # Get all date directories, sorted newest first
        date_dirs = sorted(
            [d for d in episodic_dir.iterdir() if d.is_dir()],
            reverse=True
        )

        for date_dir in date_dirs:
            # Check if date is before filter
            if since:
                try:
                    dir_date = datetime.strptime(date_dir.name, "%Y-%m-%d").replace(tzinfo=timezone.utc)
                    since_cmp = since.replace(hour=0, minute=0, second=0, microsecond=0)
                    if since_cmp.tzinfo is None:
                        since_cmp = since_cmp.replace(tzinfo=timezone.utc)
                    if dir_date < since_cmp:
                        continue
                except ValueError:
                    continue

            # List episode files in this directory
            for file_path in sorted(date_dir.glob("task-*.json"), reverse=True):
                episode_id = file_path.stem.replace("task-", "")
                episodes.append(episode_id)

                if len(episodes) >= limit:
                    return episodes

        return episodes

    def delete_episode(self, episode_id: str) -> bool:
        """
        Delete an episode by ID.

        Args:
            episode_id: The episode ID to delete

        Returns:
            True if deleted, False if not found
        """
        self._check_writable()
        episodic_dir = self.base_path / "episodic"
        if not episodic_dir.exists():
            return False

        for date_dir in episodic_dir.iterdir():
            if date_dir.is_dir():
                file_path = date_dir / f"task-{episode_id}.json"
                if file_path.exists():
                    with self._file_lock(file_path, exclusive=True):
                        file_path.unlink()
                    # Clean up lock file (safety net in case _file_lock missed it)
                    lock_path = file_path.with_suffix(".json.lock")
                    try:
                        if lock_path.exists():
                            lock_path.unlink()
                    except OSError:
                        pass
                    # Clean up any remaining lock files before checking if dir
                    # is empty. A blanket unlink of every *.lock here is the same
                    # flock+unlink inode-replacement race fixed in _file_lock and
                    # _cleanup_stale_locks: a lock held by a concurrent writer of
                    # a DIFFERENT episode in this same date dir would have its
                    # inode unlinked, letting a third writer create a new inode
                    # and enter the critical section concurrently (data loss).
                    # Only unlink a lock we can take ourselves (nobody holds it);
                    # held locks are left in place (their writer is still active).
                    for stale_lock in date_dir.glob("*.lock"):
                        probe_fd = None
                        try:
                            probe_fd = open(stale_lock, "a")
                            fcntl.flock(probe_fd.fileno(),
                                        fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except (OSError, BlockingIOError):
                            # Held by a live writer -- leave it alone.
                            continue
                        finally:
                            if probe_fd is not None:
                                try:
                                    fcntl.flock(probe_fd.fileno(),
                                                fcntl.LOCK_UN)
                                except OSError:
                                    pass
                                probe_fd.close()
                        try:
                            stale_lock.unlink()
                        except OSError:
                            pass
                    # Clean up empty date directory
                    if not any(date_dir.iterdir()):
                        date_dir.rmdir()
                    return True

        return False

    # -------------------------------------------------------------------------
    # Pattern Storage
    # -------------------------------------------------------------------------

    def save_pattern(self, pattern: SemanticPattern) -> str:
        """
        Save a semantic pattern to storage.

        Patterns are stored in: semantic/patterns.json (append-friendly)

        Args:
            pattern: SemanticPattern object to save

        Returns:
            Pattern ID
        """
        self._check_writable()
        # Handle both dict and object
        if hasattr(pattern, "to_dict"):
            pattern_data = pattern.to_dict()
        elif hasattr(pattern, "__dict__"):
            pattern_data = pattern.__dict__.copy()
        else:
            pattern_data = dict(pattern)

        # Ensure pattern has an ID
        pattern_id = pattern_data.get("id") or self._generate_id("pattern")
        pattern_data["id"] = pattern_id
        pattern_data["created_at"] = pattern_data.get(
            "created_at",
            datetime.now(timezone.utc).isoformat()
        )
        # Stamp namespace for cross-namespace leak defense (v7.5.10).
        pattern_data["_namespace"] = self._namespace or DEFAULT_NAMESPACE
        self._stamp_lifecycle(pattern_data)

        patterns_path = self.base_path / "semantic" / "patterns.json"

        with self._file_lock(patterns_path, exclusive=True):
            # Load existing patterns
            if patterns_path.exists():
                with open(patterns_path, "r") as f:
                    try:
                        patterns_file = json.load(f)
                    except json.JSONDecodeError:
                        patterns_file = {
                            "version": self.VERSION,
                            "patterns": []
                        }
            else:
                patterns_file = {
                    "version": self.VERSION,
                    "patterns": []
                }

            # Defensive: a pre-existing patterns.json that is valid JSON but
            # lacks the "patterns" key (partial/external write, alternate
            # schema, or a {"version": ...}-only file) would otherwise raise
            # KeyError below and silently lose the save. Ensure the list exists.
            patterns_file.setdefault("patterns", [])

            # Upsert: update existing pattern or append new
            existing_idx = None
            for i, p in enumerate(patterns_file["patterns"]):
                if not isinstance(p, dict):
                    continue
                if p.get("id") == pattern_id:
                    existing_idx = i
                    break
            if existing_idx is not None:
                patterns_file["patterns"][existing_idx] = pattern_data
            else:
                patterns_file["patterns"].append(pattern_data)
            patterns_file["last_updated"] = datetime.now(timezone.utc).isoformat()

            # Write atomically
            fd, temp_path = tempfile.mkstemp(
                dir=patterns_path.parent,
                prefix=".tmp_",
                suffix=".json"
            )
            try:
                with os.fdopen(fd, "w") as f:
                    json.dump(patterns_file, f, indent=2, default=str)
                shutil.move(temp_path, patterns_path)
            except Exception:
                if os.path.exists(temp_path):
                    os.unlink(temp_path)
                raise

        return pattern_id

    def load_pattern(self, pattern_id: str) -> Optional[dict]:
        """
        Load a semantic pattern by ID.

        Note: Returns a raw dict, not a SemanticPattern object.
        Callers should convert via SemanticPattern.from_dict() if needed.

        Args:
            pattern_id: The pattern ID to load

        Returns:
            dict or None if not found
        """
        patterns_path = self.base_path / "semantic" / "patterns.json"
        patterns_file = self._load_json(patterns_path)

        if not patterns_file:
            return None

        for pattern in patterns_file.get("patterns", []):
            if not isinstance(pattern, dict):
                continue
            if pattern.get("id") == pattern_id:
                return pattern

        return None

    def list_patterns(self, category: str = None) -> List[str]:
        """
        List pattern IDs, optionally filtered by category.

        Args:
            category: Optional category filter

        Returns:
            List of pattern IDs
        """
        patterns_path = self.base_path / "semantic" / "patterns.json"
        patterns_file = self._load_json(patterns_path)

        if not patterns_file:
            return []

        pattern_ids = []
        for pattern in patterns_file.get("patterns", []):
            if not isinstance(pattern, dict):
                continue
            if category is None or pattern.get("category") == category:
                pattern_ids.append(pattern.get("id"))

        return pattern_ids

    def update_pattern(self, pattern: SemanticPattern) -> bool:
        """
        Update an existing pattern.

        Args:
            pattern: SemanticPattern with updated data (must have id)

        Returns:
            True if updated, False if not found
        """
        self._check_writable()
        # Handle both dict and object
        if hasattr(pattern, "to_dict"):
            pattern_data = pattern.to_dict()
        elif hasattr(pattern, "__dict__"):
            pattern_data = pattern.__dict__.copy()
        else:
            pattern_data = dict(pattern)

        pattern_id = pattern_data.get("id")
        if not pattern_id:
            return False

        patterns_path = self.base_path / "semantic" / "patterns.json"

        with self._file_lock(patterns_path, exclusive=True):
            if not patterns_path.exists():
                return False

            with open(patterns_path, "r") as f:
                try:
                    patterns_file = json.load(f)
                except json.JSONDecodeError:
                    return False

            # Find and update pattern
            found = False
            for i, p in enumerate(patterns_file.get("patterns", [])):
                if not isinstance(p, dict):
                    continue
                if p.get("id") == pattern_id:
                    pattern_data["updated_at"] = datetime.now(timezone.utc).isoformat()
                    patterns_file["patterns"][i] = pattern_data
                    found = True
                    break

            if not found:
                return False

            patterns_file["last_updated"] = datetime.now(timezone.utc).isoformat()

            # Write atomically
            fd, temp_path = tempfile.mkstemp(
                dir=patterns_path.parent,
                prefix=".tmp_",
                suffix=".json"
            )
            try:
                with os.fdopen(fd, "w") as f:
                    json.dump(patterns_file, f, indent=2, default=str)
                shutil.move(temp_path, patterns_path)
            except Exception:
                if os.path.exists(temp_path):
                    os.unlink(temp_path)
                raise

        return True

    def update_pattern_with_merge(self, pattern_id: str, merge_fn) -> bool:
        """Atomically merge into an existing pattern under a single lock.

        Closes the consolidation lost-update (BUG-MEM C1): the previous flow read
        the pattern (load_pattern) and wrote the merged result (update_pattern) in
        SEPARATE lock acquisitions, so a concurrent increment_pattern_usage() bump
        landing between the read and the write was lost. Here the read of the
        current on-disk record, the caller's merge, and the write all happen
        inside ONE exclusive _file_lock on patterns.json -- the same path
        increment_pattern_usage() and update_pattern() lock -- so they mutually
        exclude and no bump is clobbered.

        Args:
            pattern_id: Id of the existing pattern to merge into.
            merge_fn: Callable taking the current on-disk pattern dict and
                returning the merged record (dict, or any object exposing
                to_dict()/__dict__). It must preserve the id. The dict it
                receives is a fresh read performed under the lock.

        Returns:
            True if the pattern was found and the merged record written, False if
            the pattern id was not present (caller should fall back to a create).
        """
        self._check_writable()
        if not pattern_id:
            return False

        patterns_path = self.base_path / "semantic" / "patterns.json"

        with self._file_lock(patterns_path, exclusive=True):
            if not patterns_path.exists():
                return False

            with open(patterns_path, "r", encoding="utf-8") as f:
                try:
                    patterns_file = json.load(f)
                except (json.JSONDecodeError, UnicodeDecodeError):
                    return False

            patterns = patterns_file.get("patterns", [])
            target_idx = None
            current = None
            for i, p in enumerate(patterns):
                if isinstance(p, dict) and p.get("id") == pattern_id:
                    target_idx = i
                    current = p
                    break

            if target_idx is None:
                return False

            # Caller merges against the fresh, lock-protected current record.
            merged = merge_fn(current)
            if hasattr(merged, "to_dict"):
                merged_data = merged.to_dict()
            elif hasattr(merged, "__dict__"):
                merged_data = merged.__dict__.copy()
            else:
                merged_data = dict(merged)

            # Never let a merge orphan the record by changing its id.
            merged_data["id"] = pattern_id
            merged_data["updated_at"] = datetime.now(timezone.utc).isoformat()
            patterns_file["patterns"][target_idx] = merged_data
            patterns_file["last_updated"] = datetime.now(timezone.utc).isoformat()

            self._atomic_write(patterns_path, patterns_file)

        return True

    # -------------------------------------------------------------------------
    # Skill Storage
    # -------------------------------------------------------------------------

    def save_skill(self, skill: ProceduralSkill) -> str:
        """
        Save a procedural skill to storage.

        Skills are stored in: skills/{skill-name}.json

        Args:
            skill: ProceduralSkill object to save

        Returns:
            Skill ID
        """
        self._check_writable()
        # Handle both dict and object
        if hasattr(skill, "to_dict"):
            skill_data = skill.to_dict()
        elif hasattr(skill, "__dict__"):
            skill_data = skill.__dict__.copy()
        else:
            skill_data = dict(skill)

        # Ensure skill has an ID
        skill_id = skill_data.get("id") or self._generate_id("skill")
        skill_data["id"] = skill_id
        skill_data["created_at"] = skill_data.get(
            "created_at",
            datetime.now(timezone.utc).isoformat()
        )
        # Stamp namespace for cross-namespace leak defense (v7.5.10).
        skill_data["_namespace"] = self._namespace or DEFAULT_NAMESPACE
        self._stamp_lifecycle(skill_data)

        # Use skill name for filename if available, otherwise use ID
        skill_name = skill_data.get("name", skill_id)
        # Sanitize filename
        safe_name = "".join(
            c if c.isalnum() or c in "-_" else "_"
            for c in skill_name
        )

        file_path = self.base_path / "skills" / f"{safe_name}.json"
        self._atomic_write(file_path, skill_data)

        return skill_id

    def load_skill(self, skill_id: str) -> Optional[dict]:
        """
        Load a procedural skill by ID.

        Note: Returns a raw dict, not a ProceduralSkill object.
        Callers should convert via ProceduralSkill.from_dict() if needed.

        Args:
            skill_id: The skill ID to load

        Returns:
            dict or None if not found
        """
        skills_dir = self.base_path / "skills"
        if not skills_dir.exists():
            return None

        # Search all skill files
        for file_path in skills_dir.glob("*.json"):
            data = self._load_json(file_path)
            if data and data.get("id") == skill_id:
                return data

        return None

    def list_skills(self) -> List[str]:
        """
        List all skill IDs.

        Returns:
            List of skill IDs
        """
        skills_dir = self.base_path / "skills"
        if not skills_dir.exists():
            return []

        skill_ids = []
        for file_path in skills_dir.glob("*.json"):
            data = self._load_json(file_path)
            if data and data.get("id"):
                skill_ids.append(data.get("id"))

        return skill_ids

    # -------------------------------------------------------------------------
    # Index Management
    # -------------------------------------------------------------------------

    def update_index(self) -> None:
        """
        Rebuild the index.json file.

        Scans all memory stores and builds a topic index for efficient lookup.
        """
        self._check_writable()
        index = {
            "version": self.VERSION,
            "last_updated": datetime.now(timezone.utc).isoformat(),
            "topics": []
        }

        # Index episodes
        for episode_id in self.list_episodes(limit=1000):
            episode = self.load_episode(episode_id)
            if episode:
                topic = {
                    "id": episode_id,
                    "type": "episode",
                    "summary": episode.get("summary", ""),
                    "relevance_score": episode.get("importance", 0.5),
                    "token_count": episode.get("token_count", 0)
                }
                index["topics"].append(topic)

        # Index patterns
        for pattern_id in self.list_patterns():
            pattern = self.load_pattern(pattern_id)
            if pattern:
                topic = {
                    "id": pattern_id,
                    "type": "pattern",
                    "summary": pattern.get("description", ""),
                    "relevance_score": pattern.get("confidence", 0.5),
                    "token_count": pattern.get("token_count", 0)
                }
                index["topics"].append(topic)

        # Index skills
        for skill_id in self.list_skills():
            skill = self.load_skill(skill_id)
            if skill:
                topic = {
                    "id": skill_id,
                    "type": "skill",
                    "summary": skill.get("description", ""),
                    "relevance_score": skill.get("success_rate", 0.5),
                    "token_count": skill.get("token_count", 0)
                }
                index["topics"].append(topic)

        index_path = self.base_path / "index.json"
        self._atomic_write(index_path, index)

    def get_index(self) -> dict:
        """
        Get the current index.

        Returns:
            Index dictionary with topics and metadata
        """
        index_path = self.base_path / "index.json"
        return self._load_json(index_path) or {
            "version": self.VERSION,
            "last_updated": None,
            "topics": []
        }

    # -------------------------------------------------------------------------
    # Timeline Management
    # -------------------------------------------------------------------------

    def update_timeline(self, action: dict) -> None:
        """
        Add an action to the timeline.

        Args:
            action: Action dictionary with type, description, timestamp, etc.
        """
        self._check_writable()
        timeline_path = self.base_path / "timeline.json"

        with self._file_lock(timeline_path, exclusive=True):
            if timeline_path.exists():
                with open(timeline_path, "r") as f:
                    try:
                        timeline = json.load(f)
                    except json.JSONDecodeError:
                        timeline = {
                            "version": self.VERSION,
                            "recent_actions": [],
                            "key_decisions": [],
                            "active_context": {}
                        }
            else:
                timeline = {
                    "version": self.VERSION,
                    "recent_actions": [],
                    "key_decisions": [],
                    "active_context": {}
                }

            # Add timestamp if not present
            if "timestamp" not in action:
                action["timestamp"] = datetime.now(timezone.utc).isoformat()

            # Add to recent actions
            timeline["recent_actions"].insert(0, action)

            # Keep only last 100 actions
            timeline["recent_actions"] = timeline["recent_actions"][:100]

            # Track key decisions separately
            if action.get("is_key_decision"):
                timeline["key_decisions"].insert(0, action)
                timeline["key_decisions"] = timeline["key_decisions"][:50]

            timeline["last_updated"] = datetime.now(timezone.utc).isoformat()

            # Write atomically
            fd, temp_path = tempfile.mkstemp(
                dir=timeline_path.parent,
                prefix=".tmp_",
                suffix=".json"
            )
            try:
                with os.fdopen(fd, "w") as f:
                    json.dump(timeline, f, indent=2, default=str)
                shutil.move(temp_path, timeline_path)
            except Exception:
                if os.path.exists(temp_path):
                    os.unlink(temp_path)
                raise

    def get_timeline(self) -> dict:
        """
        Get the current timeline.

        Returns:
            Timeline dictionary with actions, decisions, and context
        """
        timeline_path = self.base_path / "timeline.json"
        return self._load_json(timeline_path) or {
            "version": self.VERSION,
            "last_updated": None,
            "recent_actions": [],
            "key_decisions": [],
            "active_context": {}
        }

    # -------------------------------------------------------------------------
    # Context Management
    # -------------------------------------------------------------------------

    def set_active_context(self, context: dict) -> None:
        """
        Set the active context in the timeline.

        Args:
            context: Dictionary of current context variables
        """
        self._check_writable()
        timeline_path = self.base_path / "timeline.json"

        with self._file_lock(timeline_path, exclusive=True):
            if timeline_path.exists():
                with open(timeline_path, "r") as f:
                    try:
                        timeline = json.load(f)
                    except json.JSONDecodeError:
                        timeline = {
                            "version": self.VERSION,
                            "recent_actions": [],
                            "key_decisions": [],
                            "active_context": {}
                        }
            else:
                timeline = {
                    "version": self.VERSION,
                    "recent_actions": [],
                    "key_decisions": [],
                    "active_context": {}
                }

            timeline["active_context"] = context
            timeline["last_updated"] = datetime.now(timezone.utc).isoformat()

            # Write atomically
            fd, temp_path = tempfile.mkstemp(
                dir=timeline_path.parent,
                prefix=".tmp_",
                suffix=".json"
            )
            try:
                with os.fdopen(fd, "w") as f:
                    json.dump(timeline, f, indent=2, default=str)
                shutil.move(temp_path, timeline_path)
            except Exception:
                if os.path.exists(temp_path):
                    os.unlink(temp_path)
                raise

    def get_active_context(self) -> dict:
        """
        Get the current active context.

        Returns:
            Active context dictionary
        """
        timeline = self.get_timeline()
        return timeline.get("active_context", {})

    # -------------------------------------------------------------------------
    # Public Wrapper Methods (used by engine.py)
    # -------------------------------------------------------------------------

    def ensure_directory(self, subpath: str) -> None:
        """Create directory if it doesn't exist."""
        self._check_writable()
        path = os.path.join(self.base_path, subpath)
        os.makedirs(path, exist_ok=True)

    def _resolve_path(self, filepath: str) -> str:
        """Resolve filepath within base_path, preventing path traversal."""
        if os.path.isabs(filepath):
            raise ValueError(f"Absolute paths not allowed: {filepath}")
        if ".." in filepath.split(os.sep):
            raise ValueError(f"Path traversal not allowed: {filepath}")
        full_path = os.path.join(self.base_path, filepath)
        real_base = os.path.realpath(self.base_path)
        real_full = os.path.realpath(full_path)
        if not real_full.startswith(real_base + os.sep) and real_full != real_base:
            raise ValueError(f"Path escapes base directory: {filepath}")
        return full_path

    def read_json(self, filepath: str) -> Optional[dict]:
        """Read JSON file, return None if not found."""
        full_path = self._resolve_path(filepath)
        return self._load_json(full_path)

    def view_file(self, filepath: str, max_bytes: Optional[int] = None) -> Optional[dict]:
        """Read a file's text capped at max_bytes (default LOKI_MEMORY_VIEW_MAX_BYTES).

        Returns {"content", "bytes", "truncated"} or None if not found. ``bytes``
        is the full file size; ``truncated`` is True when content was cut.
        """
        full_path = self._resolve_path(filepath)
        cap = max_bytes if max_bytes is not None else _env_bytes(
            "LOKI_MEMORY_VIEW_MAX_BYTES", _DEFAULT_VIEW_MAX_BYTES)
        try:
            size = os.path.getsize(full_path)
            with open(full_path, "rb") as f:
                raw = f.read(cap) if cap > 0 else f.read()
        except OSError:
            return None
        return {
            "content": raw.decode("utf-8", errors="ignore"),
            "bytes": size,
            "truncated": cap > 0 and size > cap,
        }

    def write_json(self, filepath: str, data: dict) -> None:
        """Write JSON file atomically."""
        self._check_writable()
        full_path = self._resolve_path(filepath)
        self._atomic_write(full_path, data)

    def list_files(self, subpath: str, pattern: str = "*.json") -> List[Path]:
        """List files in directory matching pattern. Returns Path objects."""
        path = Path(self.base_path) / subpath
        if not path.exists():
            return []
        return list(path.glob(pattern))

    def delete_file(self, filepath: str) -> bool:
        """Delete file, return True if deleted."""
        self._check_writable()
        full_path = self._resolve_path(filepath)
        try:
            os.remove(full_path)
            return True
        except (OSError, FileNotFoundError):
            return False

    # -------------------------------------------------------------------------
    # Importance Scoring Functions
    # -------------------------------------------------------------------------

    def calculate_importance(
        self,
        memory: Dict[str, Any],
        task_type: Optional[str] = None,
    ) -> float:
        """
        Calculate importance score for a memory based on various signals.

        Factors considered:
        - Base importance (default 0.5)
        - Outcome success (boost for success, penalty for failure)
        - Error resolution (higher if errors were resolved)
        - Access frequency (more accessed = more important)
        - Task type match (boost if memory matches current task type)
        - Confidence (for semantic patterns)

        Args:
            memory: Memory dictionary (episode, pattern, or skill)
            task_type: Optional current task type for relevance matching

        Returns:
            Calculated importance score between 0.0 and 1.0
        """
        # Guard against an explicit null importance (corrupt or hand-edited
        # record) crashing the arithmetic below with a TypeError. Use an is-None
        # check (not `or`) so a legitimate stored importance of 0.0 is preserved
        # rather than silently promoted to 0.5.
        base = memory.get("importance")
        base = 0.5 if base is None else base

        # Outcome adjustment for episodes
        outcome = memory.get("outcome", "")
        if outcome == "success":
            base = min(1.0, base + 0.1)
        elif outcome == "failure":
            base = max(0.0, base - 0.1)

        # Error resolution boost
        errors = memory.get("errors_encountered", [])
        if errors:
            # If there are errors but outcome is success, errors were resolved
            if outcome == "success":
                base = min(1.0, base + 0.05 * min(len(errors), 3))

        # Access frequency boost (diminishing returns).
        # `or 0` guards an explicit null access_count; the isinstance/`< 0`
        # clamp additionally guards a non-numeric (e.g. a stored "5") or negative
        # value (corrupt or hand-edited record) reaching the `> 0` comparison and
        # log1p() below. A bare string raises TypeError on `"5" > 0`, and a
        # negative <= -1 raises a math domain error in log1p; bool is excluded so
        # a stray True is not treated as a count of 1. All coerce to 0 (no boost)
        # so importance scoring never crashes the scan.
        access_count = memory.get("access_count") or 0
        if (
            not isinstance(access_count, (int, float))
            or isinstance(access_count, bool)
            or access_count < 0
        ):
            access_count = 0
        if access_count > 0:
            # Log scale boost, caps at about 0.15 for 100+ accesses
            access_boost = 0.05 * math.log1p(access_count)
            base = min(1.0, base + access_boost)

        # Confidence factor for semantic patterns
        confidence = memory.get("confidence")
        if confidence is not None:
            # Blend with confidence
            base = (base + confidence) / 2

        # Task type relevance boost
        if task_type:
            context = memory.get("context") or {}
            phase = (context.get("phase") or memory.get("phase") or "").lower()
            category = (memory.get("category") or "").lower()

            task_type_lower = task_type.lower()

            # Phase match boost
            if task_type_lower in phase or phase in task_type_lower:
                base = min(1.0, base + 0.1)

            # Category match boost for patterns
            if task_type_lower in category or category in task_type_lower:
                base = min(1.0, base + 0.1)

        return round(min(1.0, max(0.0, base)), 3)

    def apply_decay(
        self,
        memories: List[Dict[str, Any]],
        decay_rate: float = 0.1,
        half_life_days: int = 30,
    ) -> List[Dict[str, Any]]:
        """
        Apply time-based decay to importance scores.

        Uses exponential decay based on time since last access.
        Decay formula: importance * exp(-decay_rate * days_since_access / half_life)

        Args:
            memories: List of memory dictionaries to decay
            decay_rate: Base decay rate (default 0.1)
            half_life_days: Days until importance halves without access (default 30)

        Returns:
            List of memories with decayed importance scores
        """
        now = datetime.now(timezone.utc)

        for memory in memories:
            # Get the reference time (last_accessed or timestamp or last_used)
            ref_time = None
            for time_field in ["last_accessed", "timestamp", "last_used"]:
                time_value = memory.get(time_field)
                if time_value:
                    if isinstance(time_value, str):
                        if time_value.endswith("Z"):
                            time_value = time_value[:-1]
                        try:
                            ref_time = datetime.fromisoformat(time_value)
                            if ref_time.tzinfo is None:
                                ref_time = ref_time.replace(tzinfo=timezone.utc)
                            break
                        except ValueError:
                            continue
                    elif isinstance(time_value, datetime):
                        ref_time = time_value
                        if ref_time.tzinfo is None:
                            ref_time = ref_time.replace(tzinfo=timezone.utc)
                        break

            if ref_time is None:
                continue

            # Calculate days since reference time
            days_elapsed = (now - ref_time).total_seconds() / 86400

            if days_elapsed <= 0:
                continue

            # Apply exponential decay
            # Use an is-None check (not get(..., 0.5) or `or`) so a record with
            # an explicit null importance (corrupt/hand-edited file) falls back
            # to the default instead of crashing the arithmetic, while a
            # legitimate stored 0.0 is preserved (it then floors at 0.01 below).
            current_importance = memory.get("importance")
            current_importance = 0.5 if current_importance is None else current_importance
            decay_factor = math.exp(-decay_rate * days_elapsed / half_life_days)
            decayed_importance = current_importance * decay_factor

            # Ensure minimum importance of 0.01 (memories don't fully disappear)
            memory["importance"] = round(max(0.01, decayed_importance), 3)

        return memories

    def boost_on_retrieval(
        self,
        memory: Dict[str, Any],
        boost: float = 0.1,
    ) -> Dict[str, Any]:
        """
        Boost importance and update access tracking when a memory is retrieved.

        This implements the "use it or lose it" principle - frequently accessed
        memories maintain their importance while unused ones decay.

        Args:
            memory: Memory dictionary to boost
            boost: Amount to boost importance (default 0.1)

        Returns:
            Memory with boosted importance and updated access tracking
        """
        now = datetime.now(timezone.utc)

        # Update access tracking. `or 0` guards against an explicit null
        # access_count (corrupt/hand-edited record) crashing the increment.
        memory["last_accessed"] = now.isoformat()
        memory["access_count"] = (memory.get("access_count") or 0) + 1

        # Boost importance (with diminishing returns for high importance).
        # Use an is-None check (not `or`) so an explicit null importance
        # (corrupt/hand-edited record) falls back to the default without
        # crashing, while a legitimate stored 0.0 is preserved.
        current_importance = memory.get("importance")
        current_importance = 0.5 if current_importance is None else current_importance

        # Diminishing returns: boost is reduced as importance approaches 1.0
        effective_boost = boost * (1.0 - current_importance)
        new_importance = min(1.0, current_importance + effective_boost)

        memory["importance"] = round(new_importance, 3)

        return memory

    def persist_boost(
        self,
        memory: Dict[str, Any],
        boost: float = 0.1,
    ) -> bool:
        """
        Persist a retrieval-time boost to disk ("use it or lose it").

        boost_on_retrieval mutates an in-memory dict only; without this the
        stored importance/access_count never rises, so repeated retrieval can
        never reinforce a memory against decay (retrieval-F1). This method
        applies the SAME boost math to the record as it currently exists on
        disk, under one exclusive _file_lock spanning a FRESH read -> mutate
        -> _atomic_write (mirrors _decay_episodic / _decay_semantic).

        Race-safety: the boost is applied to the freshly-read record, NOT to
        the passed-in `memory` dict. So a concurrent content edit landed by
        another writer is preserved (we only overwrite importance,
        access_count, last_accessed), and no retrieval-only transient fields
        (_score, _source, _collection) leak into the stored record. This is
        the lost-update-safe pattern WAVE6 established for decay.

        Keyed by memory["id"] and the collection marker retrieval attaches
        (_source, falling back to _collection). Covers episodic (per-file) and
        semantic patterns.json. Collections without an updater degrade
        gracefully (return False, no crash):
          - skills are keyed on disk by name, not id, so an id-keyed boost
            cannot reliably target the file; skipped honestly.
          - the legacy semantic/anti-patterns.json store has NO updater
            anywhere in this module, so there is nothing to write back to;
            skipped honestly rather than fabricating a writer.

        Args:
            memory: A retrieved memory dict (must carry "id" and a source
                marker). The dict itself is not written to disk.
            boost: Amount to boost importance (default 0.1).

        Returns:
            True if a record was found and persisted, False otherwise.
        """
        self._check_writable()
        memory_id = memory.get("id")
        if not memory_id:
            return False

        source = memory.get("_source") or memory.get("_collection") or ""

        if source == "episodic":
            return self._persist_boost_episodic(str(memory_id), boost)
        if source == "semantic":
            return self._persist_boost_semantic(str(memory_id), boost)

        # skills (keyed by name on disk) and the legacy anti-patterns.json
        # store (no updater exists in this module) cannot be safely targeted
        # by an id-keyed boost; skip rather than fabricate a writer.
        return False

    def _persist_boost_episodic(self, memory_id: str, boost: float) -> bool:
        """Apply and persist a boost to one episodic record, keyed by id.

        Locates the per-file record (task-<id>.json across date dirs) then does
        a lock-spanning fresh-read -> boost -> atomic-write, mirroring
        _decay_episodic. The id is sanitized exactly as save_episode does so a
        sanitized-on-write filename is still found.
        """
        episodic_dir = self.base_path / "episodic"
        if not episodic_dir.exists():
            return False

        safe_id = "".join(
            c if c.isalnum() or c in "-_" else "_"
            for c in memory_id
        )

        for date_dir in episodic_dir.iterdir():
            if not date_dir.is_dir():
                continue
            file_path = date_dir / f"task-{safe_id}.json"
            if not file_path.exists():
                continue

            # One exclusive lock spanning read-mutate-write. boost_on_retrieval
            # mutates the freshly-read record in place (importance/access_count/
            # last_accessed only), so a concurrent content edit on disk is
            # preserved. _atomic_write re-enters the same reentrant lock.
            with self._file_lock(file_path, exclusive=True):
                if not file_path.exists():
                    return False
                try:
                    with open(file_path, "r", encoding="utf-8") as f:
                        data = json.load(f)
                except (json.JSONDecodeError, OSError, UnicodeDecodeError):
                    return False
                if not data:
                    return False
                self.boost_on_retrieval(data, boost=boost)
                self._atomic_write(file_path, data)
            return True

        return False

    def _persist_boost_semantic(self, memory_id: str, boost: float) -> bool:
        """Apply and persist a boost to one semantic pattern, keyed by id.

        Patterns live in a single semantic/patterns.json list. Lock-spanning
        fresh read -> boost the matching entry -> atomic write, mirroring
        _decay_semantic / save_pattern.
        """
        patterns_path = self.base_path / "semantic" / "patterns.json"
        if not patterns_path.exists():
            return False

        with self._file_lock(patterns_path, exclusive=True):
            if not patterns_path.exists():
                return False
            try:
                with open(patterns_path, "r", encoding="utf-8") as f:
                    patterns_file = json.load(f)
            except (json.JSONDecodeError, OSError, UnicodeDecodeError):
                return False
            if not patterns_file:
                return False

            patterns = patterns_file.get("patterns", [])
            for pattern in patterns:
                if not isinstance(pattern, dict):
                    continue
                if pattern.get("id") == memory_id:
                    self.boost_on_retrieval(pattern, boost=boost)
                    patterns_file["last_updated"] = datetime.now(
                        timezone.utc
                    ).isoformat()
                    self._atomic_write(patterns_path, patterns_file)
                    return True

        return False

    def increment_pattern_usage(self, pattern_id: str) -> bool:
        """Atomically increment a semantic pattern's usage_count, keyed by id.

        The entire read-mutate-write happens inside a single exclusive
        _file_lock so concurrent increments cannot lose updates. Mirrors the
        lock-spanning idiom of _persist_boost_semantic / save_pattern: fresh
        read of patterns.json under the lock -> bump the matching entry ->
        atomic write (which reuses the same reentrant lock).

        Args:
            pattern_id: Pattern identifier to increment.

        Returns:
            True if the pattern was found and incremented, False otherwise.
        """
        self._check_writable()
        patterns_path = self.base_path / "semantic" / "patterns.json"
        if not patterns_path.exists():
            return False

        with self._file_lock(patterns_path, exclusive=True):
            if not patterns_path.exists():
                return False
            try:
                with open(patterns_path, "r", encoding="utf-8") as f:
                    patterns_file = json.load(f)
            except (json.JSONDecodeError, OSError, UnicodeDecodeError):
                return False
            if not patterns_file:
                return False

            patterns = patterns_file.get("patterns", [])
            for pattern in patterns:
                if not isinstance(pattern, dict):
                    continue
                if pattern.get("id") == pattern_id:
                    # `or 0` guards an explicit null usage_count (corrupt or
                    # hand-edited record); null and 0 are equivalent here.
                    pattern["usage_count"] = (pattern.get("usage_count") or 0) + 1
                    pattern["last_used"] = datetime.now(timezone.utc).isoformat()
                    patterns_file["last_updated"] = datetime.now(
                        timezone.utc
                    ).isoformat()
                    self._atomic_write(patterns_path, patterns_file)
                    return True

        return False

    def batch_apply_decay(
        self,
        collection: str = "all",
        decay_rate: float = 0.1,
        half_life_days: int = 30,
    ) -> int:
        """
        Apply decay to all memories in a collection and persist changes.

        Args:
            collection: Which collection to decay ("episodic", "semantic",
                       "skills", or "all")
            decay_rate: Base decay rate
            half_life_days: Days until importance halves

        Returns:
            Number of memories updated
        """
        self._check_writable()
        updated_count = 0

        collections_to_process = []
        if collection == "all":
            collections_to_process = ["episodic", "semantic", "skills"]
        else:
            collections_to_process = [collection]

        for coll in collections_to_process:
            if coll == "episodic":
                updated_count += self._decay_episodic(decay_rate, half_life_days)
            elif coll == "semantic":
                updated_count += self._decay_semantic(decay_rate, half_life_days)
            elif coll == "skills":
                updated_count += self._decay_skills(decay_rate, half_life_days)

        return updated_count

    def _decay_episodic(self, decay_rate: float, half_life_days: int) -> int:
        """Apply decay to episodic memories."""
        updated = 0
        episodic_dir = self.base_path / "episodic"
        if not episodic_dir.exists():
            return 0

        for date_dir in episodic_dir.iterdir():
            if not date_dir.is_dir():
                continue

            for file_path in date_dir.glob("task-*.json"):
                # Hold one exclusive lock spanning the read-mutate-write so a
                # concurrent writer cannot clobber the decayed record (lost
                # update). Raw open/json.load inside the lock mirrors
                # save_pattern; _atomic_write re-enters the same lock (no-op).
                with self._file_lock(file_path, exclusive=True):
                    if not file_path.exists():
                        continue
                    try:
                        with open(file_path, "r", encoding="utf-8") as f:
                            data = json.load(f)
                    except (json.JSONDecodeError, OSError, UnicodeDecodeError):
                        continue
                    if not data:
                        continue
                    original_importance = data.get("importance") or 0.5
                    memories = self.apply_decay([data], decay_rate, half_life_days)
                    if abs((memories[0].get("importance") or 0.5) - original_importance) > 0.001:
                        self._atomic_write(file_path, memories[0])
                        updated += 1

        return updated

    def _decay_semantic(self, decay_rate: float, half_life_days: int) -> int:
        """Apply decay to semantic patterns."""
        patterns_path = self.base_path / "semantic" / "patterns.json"
        if not patterns_path.exists():
            return 0

        # Hold ONE exclusive lock spanning the read-mutate-write. Previously
        # the read (_load_json) and write (_atomic_write) each took a separate
        # lock scope, so a concurrent save_pattern/update_pattern between them
        # was clobbered (stale-snapshot lost update). Mirror save_pattern:
        # raw open/json.load inside the lock for the read; _atomic_write
        # re-enters the same reentrant lock (no-op) for the write.
        with self._file_lock(patterns_path, exclusive=True):
            if not patterns_path.exists():
                return 0
            try:
                with open(patterns_path, "r", encoding="utf-8") as f:
                    patterns_file = json.load(f)
            except (json.JSONDecodeError, OSError, UnicodeDecodeError):
                return 0

            if not patterns_file:
                return 0

            patterns = patterns_file.get("patterns", [])
            if not patterns:
                return 0

            updated = 0
            for pattern in patterns:
                if not isinstance(pattern, dict):
                    continue
                original = pattern.get("importance") or 0.5
                self.apply_decay([pattern], decay_rate, half_life_days)
                if abs((pattern.get("importance") or 0.5) - original) > 0.001:
                    updated += 1

            if updated > 0:
                patterns_file["last_updated"] = datetime.now(timezone.utc).isoformat()
                self._atomic_write(patterns_path, patterns_file)

        return updated

    def _decay_skills(self, decay_rate: float, half_life_days: int) -> int:
        """Apply decay to procedural skills."""
        updated = 0
        skills_dir = self.base_path / "skills"
        if not skills_dir.exists():
            return 0

        for file_path in skills_dir.glob("*.json"):
            # Hold one exclusive lock spanning the read-mutate-write so a
            # concurrent writer cannot clobber the decayed record (lost
            # update). Mirrors _decay_semantic / save_pattern.
            with self._file_lock(file_path, exclusive=True):
                if not file_path.exists():
                    continue
                try:
                    with open(file_path, "r", encoding="utf-8") as f:
                        data = json.load(f)
                except (json.JSONDecodeError, OSError, UnicodeDecodeError):
                    continue
                if data:
                    original = data.get("importance") or 0.5
                    self.apply_decay([data], decay_rate, half_life_days)
                    if abs((data.get("importance") or 0.5) - original) > 0.001:
                        self._atomic_write(file_path, data)
                        updated += 1

        return updated

    # -------------------------------------------------------------------------
    # Namespace Management
    # -------------------------------------------------------------------------

    def list_namespaces(self) -> List[str]:
        """
        List all available namespaces in the memory system.

        Returns:
            List of namespace names
        """
        namespaces = []

        # Check for namespace directories
        if self._root_path.exists():
            for item in self._root_path.iterdir():
                if item.is_dir() and not item.name.startswith("."):
                    # Check if it looks like a namespace (has memory subdirs)
                    has_memory_dirs = any(
                        (item / subdir).exists()
                        for subdir in ["episodic", "semantic", "skills"]
                    )
                    if has_memory_dirs:
                        namespaces.append(item.name)

        # Also check if root has direct memory dirs (default namespace)
        has_root_memory = any(
            (self._root_path / subdir).exists()
            for subdir in ["episodic", "semantic", "skills"]
        )
        if has_root_memory and DEFAULT_NAMESPACE not in namespaces:
            namespaces.insert(0, DEFAULT_NAMESPACE)

        return sorted(namespaces)

    def get_namespace_stats(self, namespace: Optional[str] = None) -> Dict[str, Any]:
        """
        Get statistics for a specific namespace.

        Args:
            namespace: Namespace to get stats for (uses current if None)

        Returns:
            Dictionary with episode, pattern, and skill counts
        """
        storage = self if namespace is None else self.with_namespace(namespace)

        # Count episodes
        episode_count = 0
        episodic_dir = storage.base_path / "episodic"
        if episodic_dir.exists():
            for date_dir in episodic_dir.iterdir():
                if date_dir.is_dir():
                    episode_count += len(list(date_dir.glob("task-*.json")))

        # Count patterns
        pattern_count = 0
        patterns_path = storage.base_path / "semantic" / "patterns.json"
        if patterns_path.exists():
            patterns_data = storage._load_json(patterns_path)
            if patterns_data:
                pattern_count = len(patterns_data.get("patterns", []))

        # Count skills
        skill_count = 0
        skills_dir = storage.base_path / "skills"
        if skills_dir.exists():
            skill_count = len(list(skills_dir.glob("*.json")))

        return {
            "namespace": namespace or self._namespace or DEFAULT_NAMESPACE,
            "episode_count": episode_count,
            "pattern_count": pattern_count,
            "skill_count": skill_count,
            "total_count": episode_count + pattern_count + skill_count,
            "path": str(storage.base_path),
        }

    def copy_to_namespace(
        self,
        target_namespace: str,
        include_episodes: bool = True,
        include_patterns: bool = True,
        include_skills: bool = True,
    ) -> Dict[str, int]:
        """
        Copy memories from current namespace to target namespace.

        Args:
            target_namespace: Namespace to copy to
            include_episodes: Copy episodic memories
            include_patterns: Copy semantic patterns
            include_skills: Copy procedural skills

        Returns:
            Dictionary with counts of copied items
        """
        self._check_writable()
        target = self.with_namespace(target_namespace)
        copied = {"episodes": 0, "patterns": 0, "skills": 0}

        # Copy episodes
        if include_episodes:
            for episode_id in self.list_episodes(limit=10000):
                episode = self.load_episode(episode_id)
                if episode:
                    target.save_episode(episode)
                    copied["episodes"] += 1

        # Copy patterns
        if include_patterns:
            for pattern_id in self.list_patterns():
                pattern = self.load_pattern(pattern_id)
                if pattern:
                    target.save_pattern(pattern)
                    copied["patterns"] += 1

        # Copy skills
        if include_skills:
            for skill_id in self.list_skills():
                skill = self.load_skill(skill_id)
                if skill:
                    target.save_skill(skill)
                    copied["skills"] += 1

        return copied

    def merge_from_namespace(
        self,
        source_namespace: str,
        deduplicate: bool = True,
    ) -> Dict[str, int]:
        """
        Merge memories from another namespace into current namespace.

        Args:
            source_namespace: Namespace to merge from
            deduplicate: Skip items that already exist (by ID)

        Returns:
            Dictionary with counts of merged items
        """
        self._check_writable()
        source = self.with_namespace(source_namespace)
        merged = {"episodes": 0, "patterns": 0, "skills": 0}

        # Get existing IDs for deduplication
        existing_episodes = set(self.list_episodes(limit=10000)) if deduplicate else set()
        existing_patterns = set(self.list_patterns()) if deduplicate else set()
        existing_skills = set(self.list_skills()) if deduplicate else set()

        # Merge episodes
        for episode_id in source.list_episodes(limit=10000):
            if episode_id not in existing_episodes:
                episode = source.load_episode(episode_id)
                if episode:
                    self.save_episode(episode)
                    merged["episodes"] += 1

        # Merge patterns
        for pattern_id in source.list_patterns():
            if pattern_id not in existing_patterns:
                pattern = source.load_pattern(pattern_id)
                if pattern:
                    self.save_pattern(pattern)
                    merged["patterns"] += 1

        # Merge skills
        for skill_id in source.list_skills():
            if skill_id not in existing_skills:
                skill = source.load_skill(skill_id)
                if skill:
                    self.save_skill(skill)
                    merged["skills"] += 1

        return merged
