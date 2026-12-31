"""Event polling for the Autonomi SDK."""

from __future__ import annotations

import urllib.parse
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, TYPE_CHECKING

from .client import event_from_control_plane
from .types import RunEvent

if TYPE_CHECKING:
    from .client import AutonomiClient

# Pages read per poll at most (500 events each; the Control Plane allows up to 1000 a page).
_MAX_PAGES = 20


def _instant(text: str) -> Optional[datetime]:
    try:
        when = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith("Z") else text)
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=timezone.utc)


def _not_after(ts: str, since: str) -> bool:
    """Compared as instants: as strings, "10:00:01.500Z" sorts before "10:00:01Z"."""
    a, b = _instant(ts), _instant(since)
    return ts <= since if a is None or b is None else a <= b


class EventStream:
    """Polls a run's events on the Control Plane (stdlib-only, no WebSocket).

    Reads GET /v1/runs/{source}/{run}/events, oldest first.
    """

    def __init__(self, client: AutonomiClient) -> None:
        self._client = client

    def poll_events(
        self,
        run_id: str,
        since: Optional[str] = None,
    ) -> List[RunEvent]:
        """Events of a run after `since`.

        run_id is "source:run" (as get_run returns it) or a bare run id.
        since is an event sequence number (the id of the last RunEvent you
        read) or an ISO timestamp; events at or before it are skipped.
        """
        key = run_id if ":" in run_id else self._client.get_run(run_id).id  # the Control Plane names a run source:run
        source, _, run = key.partition(":")
        path = f"/v1/runs/{urllib.parse.quote(source, safe='')}/{urllib.parse.quote(run, safe='')}/events"
        after: Optional[str] = since if since is not None and since.isdigit() else None
        ts_since: Optional[str] = since if since is not None and after is None else None
        out: List[RunEvent] = []
        for _ in range(_MAX_PAGES):
            params: Dict[str, Any] = {"limit": 500}
            if after is not None:
                params["after"] = after
            page = self._client._get(path, params=params) or {}
            items = page.get("events", []) if isinstance(page, dict) else []
            for e in items:
                if ts_since is not None and _not_after(str(e.get("ts", "")), ts_since):
                    continue
                out.append(event_from_control_plane(key, e))
            nxt = page.get("next_after") if isinstance(page, dict) else None
            if not (isinstance(page, dict) and page.get("has_more")) or nxt is None:
                break
            after = str(nxt)
        return out
