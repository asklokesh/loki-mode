"""
Project Registry for Loki Mode Dashboard.

Manages cross-project registration, discovery, and tracking.
Projects are stored in ~/.loki/dashboard/projects.json
"""

from __future__ import annotations

import json
import os
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Optional
import hashlib


# Registry file location
REGISTRY_DIR = Path.home() / ".loki" / "dashboard"
REGISTRY_FILE = REGISTRY_DIR / "projects.json"


def _ensure_registry_dir() -> None:
    """Ensure the registry directory exists."""
    REGISTRY_DIR.mkdir(parents=True, exist_ok=True)


@contextmanager
def _registry_lock() -> Iterator[None]:
    """
    Best-effort advisory lock around a read-modify-write of the registry.

    Two concurrent writers (e.g. two `loki docker start` in different repos, or
    a docker run racing a host `loki start`) would otherwise both load the old
    registry, mutate, and save, dropping one writer's entry (lost update). This
    serializes the leaf mutators so they take turns.

    Degrades gracefully: if fcntl is unavailable (Windows) or the lock cannot
    be acquired for any reason, execution proceeds without a lock rather than
    blocking a build. The atomic write in _save_registry still guarantees no
    reader ever sees a torn file; only the lost-update protection is
    best-effort.

    The lock path is derived from the current REGISTRY_DIR at call time (not a
    module-level constant) so tests that monkeypatch REGISTRY_DIR stay
    hermetic. Not reentrant: do not nest this around another leaf mutator (the
    leaf mutators do not call one another).
    """
    _ensure_registry_dir()
    lock_fd = None
    locked = False
    try:
        import fcntl  # POSIX only; absent on Windows

        lock_path = REGISTRY_DIR / ".registry.lock"
        try:
            lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o644)
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
            locked = True
        except OSError:
            # Could not open or lock the file; proceed without the lock.
            locked = False
    except ImportError:
        # fcntl not available (e.g. Windows); proceed without the lock.
        lock_fd = None

    try:
        yield
    finally:
        if lock_fd is not None:
            try:
                if locked:
                    import fcntl

                    fcntl.flock(lock_fd, fcntl.LOCK_UN)
            except (OSError, ImportError):
                pass
            try:
                os.close(lock_fd)
            except OSError:
                pass


def _read_registry() -> Optional[dict]:
    """The registry on disk (empty if there is none), or None if the file is unreadable or not a registry."""
    try:
        with open(REGISTRY_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {"version": "1.0", "projects": {}}
    except (ValueError, OSError):  # ValueError covers bad JSON and bad UTF-8
        return None
    if isinstance(data, dict) and isinstance(data.get("projects"), dict):
        return data
    return None


def _load_registry() -> dict:
    """Load the project registry from disk."""
    _ensure_registry_dir()
    data = _read_registry()
    return data if data is not None else {"version": "1.0", "projects": {}}


def _save_registry(registry: dict) -> None:
    """
    Save the project registry to disk atomically.

    Writes to a temp file in the SAME directory as REGISTRY_FILE (so os.replace
    is an atomic rename on the same filesystem), flushes and fsyncs it, then
    os.replace()s it over the destination. Every reader therefore sees either
    the complete old file or the complete new file, never a half-written (torn)
    one. The temp file is removed on any error path so partial files never
    leak.

    Note: atomic write alone eliminates torn reads but does not by itself
    prevent lost updates under true simultaneity. The leaf mutators wrap their
    load->mutate->save in _registry_lock() to serialize concurrent writers and
    reduce that window; when locking is unavailable the degradation is honest
    (torn reads still impossible, lost-update still possible).
    """
    _ensure_registry_dir()
    tmp_fd, tmp_path = tempfile.mkstemp(
        dir=str(REGISTRY_DIR), prefix=".projects.", suffix=".tmp"
    )
    try:
        with os.fdopen(tmp_fd, "w") as f:
            json.dump(registry, f, indent=2, default=str)
            f.flush()
            os.fsync(f.fileno())
        if _read_registry() is None:  # keep the unreadable bytes; never overwrite them
            os.replace(str(REGISTRY_FILE), "%s.corrupt-%d" % (REGISTRY_FILE, time.time_ns()))
        os.replace(tmp_path, str(REGISTRY_FILE))
    except BaseException:
        # Clean up the temp file on any failure so we never leak partial files.
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _generate_project_id(path: str) -> str:
    """Generate a unique project ID from path."""
    return hashlib.sha256(path.encode()).hexdigest()[:12]


def register_project(
    path: str,
    name: Optional[str] = None,
    alias: Optional[str] = None,
    pid: Optional[int] = None,
    port: Optional[int] = None,
    status: Optional[str] = None,
) -> dict:
    """
    Register a project in the registry.

    Args:
        path: Absolute path to the project directory
        name: Display name (defaults to directory name)
        alias: Short alias for CLI usage
        pid: Live runtime pid for the project's current build (optional)
        port: Live runtime port for the project's current build (optional)
        status: Runtime status override, e.g. "active" / "running" (optional)

    The pid / port / status kwargs let a caller register a project AND set its
    runtime fields in one atomic, locked load->mutate->save. Before this, the
    runner had to call register_project() and then do a SECOND, unlocked
    load-mutate-save to stamp pid/port/status, which lost-updates a concurrent
    writer (two writers each load the registry, set their own runtime fields,
    and save -- the last save wins and silently drops the other's entry). Set
    these here so the whole change happens inside _registry_lock(). When all
    three are omitted the behavior is unchanged (backward compatible).

    Returns:
        The registered project entry
    """
    path = os.path.abspath(os.path.expanduser(path))

    if not os.path.isdir(path):
        raise ValueError(f"Path does not exist: {path}")

    project_id = _generate_project_id(path)

    # Lock the load->mutate->save so concurrent registrations serialize and do
    # not lost-update each other (the multi-repo `loki docker` happy path).
    with _registry_lock():
        registry = _load_registry()

        # Check if already registered
        if project_id in registry["projects"]:
            # Update existing entry
            project = registry["projects"][project_id]
            if name:
                project["name"] = name
            if alias:
                project["alias"] = alias
            project["updated_at"] = datetime.now(timezone.utc).isoformat()
        else:
            # Create new entry
            project = {
                "id": project_id,
                "path": path,
                "name": name or os.path.basename(path),
                "alias": alias,
                "registered_at": datetime.now(timezone.utc).isoformat(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "last_accessed": None,
                "has_loki_dir": os.path.isdir(os.path.join(path, ".loki")),
                "status": "active",
            }
            registry["projects"][project_id] = project

        # Atomically stamp runtime fields inside the same lock (both the create
        # and update branches). None means "leave as-is" so omitting these
        # keeps the legacy behavior.
        if pid is not None:
            project["pid"] = pid
        if port is not None:
            project["port"] = port
        if status is not None:
            project["status"] = status

        _save_registry(registry)
    return project


def unregister_project(identifier: str) -> bool:
    """
    Remove a project from the registry.

    Args:
        identifier: Project ID, path, or alias

    Returns:
        True if removed, False if not found
    """
    with _registry_lock():
        registry = _load_registry()

        # Find by ID, path, or alias
        project_id = None
        for pid, project in registry["projects"].items():
            if pid == identifier or project["path"] == identifier or project.get("alias") == identifier:
                project_id = pid
                break

        if project_id:
            del registry["projects"][project_id]
            _save_registry(registry)
            return True
    return False


def get_project(identifier: str) -> Optional[dict]:
    """
    Get a project by ID, path, or alias.

    Args:
        identifier: Project ID, path, or alias

    Returns:
        Project entry or None
    """
    registry = _load_registry()

    for pid, project in registry["projects"].items():
        if pid == identifier or project["path"] == identifier or project.get("alias") == identifier:
            return project
    return None


def list_projects(include_inactive: bool = False) -> list[dict]:
    """
    List all registered projects.

    Args:
        include_inactive: Whether to include inactive projects

    Returns:
        List of project entries
    """
    registry = _load_registry()
    projects = list(registry["projects"].values())

    if not include_inactive:
        projects = [p for p in projects if p.get("status") == "active"]

    # Sort by last accessed (most recent first)
    projects.sort(
        key=lambda p: p.get("last_accessed") or p.get("registered_at") or "",
        reverse=True
    )
    return projects


def mark_project_stopped(identifier: str) -> Optional[dict]:
    """
    Mark a project's runtime status as stopped and clear its live pid.

    Used when a session ends (loki stop, dashboard per-project stop, or a
    graceful Ctrl+C teardown) so the multi-project switcher reflects the
    project as not-running immediately, without waiting for pid-liveness to
    catch up. The entry is intentionally kept (not unregistered) so the
    project stays selectable and re-registers cleanly on the next loki start.

    Args:
        identifier: Project ID, path, or alias

    Returns:
        The updated project entry, or None if no matching project was found.
        Idempotent: marking an already-stopped project is a no-op that still
        returns the entry.
    """
    with _registry_lock():
        registry = _load_registry()

        for pid_key, project in registry["projects"].items():
            if (
                pid_key == identifier
                or project["path"] == identifier
                or project.get("alias") == identifier
            ):
                project["status"] = "stopped"
                project["pid"] = None
                project["updated_at"] = datetime.now(timezone.utc).isoformat()
                _save_registry(registry)
                return project
    return None


def discover_projects(
    search_paths: Optional[list[str]] = None,
    max_depth: int = 3,
) -> list[dict]:
    """
    Auto-discover projects with .loki directories.

    Args:
        search_paths: Paths to search (defaults to home and common dev dirs)
        max_depth: Maximum directory depth to search

    Returns:
        List of discovered project paths with metadata
    """
    if search_paths is None:
        home = Path.home()
        search_paths = [
            str(home / "git"),
            str(home / "projects"),
            str(home / "code"),
            str(home / "dev"),
            str(home / "workspace"),
            str(home / "src"),
        ]

    discovered = []
    visited = set()

    def search_dir(path: Path, depth: int) -> None:
        if depth > max_depth:
            return

        path_str = str(path.resolve())
        if path_str in visited:
            return
        visited.add(path_str)

        try:
            if not path.is_dir():
                return

            # Check for .loki directory
            loki_dir = path / ".loki"
            if loki_dir.is_dir():
                discovered.append({
                    "path": path_str,
                    "name": path.name,
                    "has_state": (loki_dir / "state" / "session.json").exists(),
                    "has_prd": any(
                        (path / f).exists()
                        for f in ["PRD.md", "prd.md", "docs/PRD.md"]
                    ),
                })
                return  # Don't search subdirectories of loki projects

            # Search subdirectories
            for child in path.iterdir():
                # Skip symlinks to avoid following into unexpected directories
                if child.is_dir() and not child.name.startswith(".") and not child.is_symlink():
                    search_dir(child, depth + 1)

        except (PermissionError, OSError):
            pass

    for search_path in search_paths:
        path = Path(search_path)
        if path.exists():
            search_dir(path, 0)

    return discovered


def sync_registry_with_discovery() -> dict:
    """
    Sync the registry with discovered projects.

    Returns:
        Summary of sync results
    """
    discovered = discover_projects()

    # Track results
    added = []
    updated = []
    missing = []

    # Mutate a single registry copy under the lock and save it ONCE at the end.
    # Previously this loaded the registry, then called register_project() in the
    # loop (which loads+mutates+saves its OWN copy), and finally saved the stale
    # original over the top -- silently dropping every newly added project (the
    # summary said "added: N" while the on-disk registry kept zero of them). All
    # mutations now happen on the same in-memory dict that gets persisted.
    with _registry_lock():
        registry = _load_registry()

        # Add/update discovered projects
        for project_info in discovered:
            path = project_info["path"]
            project_id = _generate_project_id(path)

            if project_id not in registry["projects"]:
                # New project
                now = datetime.now(timezone.utc).isoformat()
                project = {
                    "id": project_id,
                    "path": path,
                    "name": os.path.basename(path),
                    "alias": None,
                    "registered_at": now,
                    "updated_at": now,
                    "last_accessed": None,
                    "has_loki_dir": os.path.isdir(os.path.join(path, ".loki")),
                    "status": "active",
                }
                registry["projects"][project_id] = project
                added.append(project)
            else:
                # Update existing
                project = registry["projects"][project_id]
                project["has_loki_dir"] = True
                project["updated_at"] = datetime.now(timezone.utc).isoformat()
                updated.append(project)

        # Check for missing projects
        for project_id, project in registry["projects"].items():
            if not os.path.isdir(project["path"]):
                project["status"] = "missing"
                missing.append(project)

        _save_registry(registry)

    return {
        "added": len(added),
        "updated": len(updated),
        "missing": len(missing),
        "total": len(registry["projects"]),
        "details": {
            "added": added,
            "updated": updated,
            "missing": missing,
        }
    }
