"""Session management for the Autonomi SDK."""

from __future__ import annotations

from typing import Any, Dict, List, TYPE_CHECKING

from .client import _unavailable

if TYPE_CHECKING:
    from .client import AutonomiClient

_NO_SESSIONS = "a session is a run on the Control Plane; use AutonomiClient.list_runs() and get_run()"


class SessionManager:
    """Manages session lifecycle for a project."""

    def __init__(self, client: AutonomiClient) -> None:
        self._client = client

    def list_sessions(self, project_id: str) -> List[Dict[str, Any]]:
        """Not available: sessions are runs on the Control Plane."""
        raise _unavailable("list_sessions", _NO_SESSIONS)

    def get_session(self, session_id: str) -> Dict[str, Any]:
        """Not available: sessions are runs on the Control Plane."""
        raise _unavailable("get_session", _NO_SESSIONS)
