"""Main client for the Autonomi Control Plane API."""

from __future__ import annotations

import http.client
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Literal, Optional, TypedDict

from .auth import TokenAuth, own_hub
from .types import ApiKey, AuditEntry, Project, Run, RunEvent, Tenant


class PrDecision(TypedDict):
    """An advisory check result for the requested revisions."""

    version: Literal[1]
    head: Optional[str]
    base: Optional[str]
    target: Optional[str]
    evidence_ref: str
    outcome: Literal["verified", "failed", "unproven", "blocked", "stalled", "stale"]
    basis: str
    follow_up: str
    merge_authorized: Literal[False]


class StalePrDecision(PrDecision):
    requested: Dict[str, str]


class UnknownPrDecision(TypedDict):
    outcome: Literal["unknown"]
    merge_authorized: Literal[False]


# The words the Hub's audit log writes for an action that was done. Any other word reads as not done.
_DONE = frozenset((
    "ok", "saved", "updated", "removed", "delivered", "published", "done", "added", "lifted", "claimed",
    "stopped", "cancelled", "queued", "already queued", "started", "accepted", "recorded", "revoked", "trusted", "allowed",
    "verified", "made", "pushed", "armed", "posted", "registered", "deleted", "asked", "paused", "running",
    "requeued", "deferred", "bound", "sealed", "settled", "leased", "permanently_voided", "repeat", "unchanged", "deduped",
    "undone",
))
# These kinds record a stage, a checkpoint name or a digest where the result word goes: the row itself is the done action.
_NO_WORD = frozenset(("queue.stage", "queue.checkpoint", "queue.finish_receipt"))


def _succeeded(a: Dict[str, Any]) -> bool:
    result = str(a.get("result"))
    if len(result) == 3 and result.isdigit():  # run.answer and chat.answer record the HTTP status
        return result.startswith("2")
    return result in _DONE or a.get("kind") in _NO_WORD


class AutonomiError(Exception):
    """Base exception for Autonomi API errors."""

    def __init__(
        self,
        message: str,
        status_code: Optional[int] = None,
        response_body: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.response_body = response_body


class AuthenticationError(AutonomiError):
    """Raised on 401 Unauthorized responses."""

    pass


class ForbiddenError(AutonomiError):
    """Raised on 403 Forbidden responses."""

    pass


class NotFoundError(AutonomiError):
    """Raised on 404 Not Found responses."""

    pass


class NotAvailableOnControlPlaneError(AutonomiError):
    """The Control Plane has no such feature.

    Raised before any request for a method whose classic dashboard route has no
    Control Plane equivalent (status_code None; the message names what to use
    instead), and on a 501 or 410 answer from the Control Plane. No data is
    fabricated; treat the feature as unavailable.
    """

    pass


# The Control Plane (`loki dashboard`, `loki control serve`). The classic
# dashboard server on port 57374 was removed.
DEFAULT_BASE_URL = "http://127.0.0.1:47821"


def default_base_url() -> str:
    """LOKI_CONTROL_URL, else http://127.0.0.1:$LOKI_CONTROL_PORT (default 47821)."""
    url = os.environ.get("LOKI_CONTROL_URL", "").strip()
    if url:
        return url
    port = os.environ.get("LOKI_CONTROL_PORT", "").strip()
    return f"http://127.0.0.1:{port}" if port.isdigit() and port != "0" else DEFAULT_BASE_URL


def _unavailable(what: str, instead: str) -> NotAvailableOnControlPlaneError:
    return NotAvailableOnControlPlaneError(
        f"{what} is not available on the Control Plane: {instead}"
    )


def event_from_control_plane(run_id: str, e: Dict[str, Any]) -> RunEvent:
    """A RunEvent from a Control Plane event ({seq, ts, type, stage, data})."""
    data = e.get("data")
    return RunEvent(
        id=str(e.get("seq", "")),
        run_id=run_id,
        event_type=str(e.get("type", "")),
        phase=e.get("stage"),
        details=data if isinstance(data, dict) else {},
        timestamp=e.get("ts"),
    )

_STATUS_ERROR_MAP = {
    401: AuthenticationError,
    403: ForbiddenError,
    404: NotFoundError,
    410: NotAvailableOnControlPlaneError,
    501: NotAvailableOnControlPlaneError,
}


class AutonomiClient:
    """Synchronous client for the Autonomi Control Plane API.

    Uses only Python standard library (urllib) -- zero external dependencies.

    Usage::

        client = AutonomiClient()  # LOKI_CONTROL_URL / LOKI_CONTROL_TOKEN, else http://127.0.0.1:47821
        runs = client.list_runs()

    base_url defaults to default_base_url(), and token to LOKI_CONTROL_TOKEN, else
    to your own token file when base_url is the Hub you started on this machine.
    """

    def __init__(
        self,
        base_url: Optional[str] = None,
        token: Optional[str] = None,
        timeout: int = 30,
    ) -> None:
        self.base_url = (base_url or default_base_url()).rstrip("/")
        self.timeout = timeout
        if token is None:
            token = os.environ.get("LOKI_CONTROL_TOKEN") or None
            if token is None:
                self.base_url, token = own_hub(self.base_url)
        self._auth: Optional[TokenAuth] = TokenAuth(token) if token else None

    # -- internal helpers ----------------------------------------------------

    def _request(
        self,
        method: str,
        path: str,
        data: Optional[Dict[str, Any]] = None,
        params: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        """Execute an HTTP request and return parsed JSON (or None for 204)."""
        url = f"{self.base_url}{path}"

        if params:
            filtered = {k: v for k, v in params.items() if v is not None}
            if filtered:
                url = f"{url}?{urllib.parse.urlencode(filtered)}"

        body_bytes: Optional[bytes] = None
        if data is not None:
            body_bytes = json.dumps(data).encode("utf-8")

        try:
            req = urllib.request.Request(url, data=body_bytes, method=method)
            req.add_header("Content-Type", "application/json")
            req.add_header("Accept", "application/json")

            if self._auth:
                for key, value in self._auth.headers().items():
                    req.add_header(key, value)

            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                if resp.status == 204:
                    return None
                body = resp.read()
                status = resp.status
            if not body:
                return None
            try:
                return json.loads(body.decode("utf-8"))
            except ValueError as exc:
                raise AutonomiError(f"{method} {path} did not answer with JSON: is {self.base_url} a Loki Hub?", status_code=status) from exc
        except urllib.error.HTTPError as exc:
            response_body = ""
            try:
                response_body = exc.read().decode("utf-8")
            except Exception:
                pass

            error_cls = _STATUS_ERROR_MAP.get(exc.code, AutonomiError)
            message = f"HTTP {exc.code}: {exc.reason}"
            if error_cls is NotAvailableOnControlPlaneError:
                message = f"HTTP {exc.code}: not available on the Control Plane ({method} {path})"

            # Try to extract a message from the JSON body
            try:
                err_data = json.loads(response_body)
                if error_cls is NotAvailableOnControlPlaneError:
                    pass
                elif "error" in err_data:
                    message = f"HTTP {exc.code}: {err_data['error']}"
                elif "message" in err_data:
                    message = f"HTTP {exc.code}: {err_data['message']}"
            except (json.JSONDecodeError, KeyError):
                pass

            raise error_cls(message, status_code=exc.code, response_body=response_body)
        except (OSError, ValueError, http.client.HTTPException) as exc:  # no answer: unreachable, refused, timed out, cut short, bad address
            raise AutonomiError(f"{method} {path} got no answer: {exc}", status_code=0) from exc

    def _get(
        self, path: str, params: Optional[Dict[str, Any]] = None
    ) -> Optional[Dict[str, Any]]:
        return self._request("GET", path, params=params)

    def _read(self, path: str, field: str, kind: type, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """GET an answer that must carry `field`. Another program's answer is an error, never an empty list or a zero."""
        answer = self._get(path, params=params)
        if not isinstance(answer, dict) or not isinstance(answer.get(field), kind):
            raise AutonomiError(f"GET {path} answered without {field}: is {self.base_url} a Loki Hub?")
        return answer

    # -- status --------------------------------------------------------------

    def get_status(self) -> Dict[str, Any]:
        """The Control Plane's health and version, with status running or idle and how many runs are active."""
        active = self._read("/v1/stats", "runs_running", int)["runs_running"]
        return {**self._read("/health", "service", str), "status": "running" if active else "idle", "active_sessions": active}

    # -- projects ------------------------------------------------------------

    _NO_PROJECTS = "runs are grouped by repository, not projects; use list_runs()"

    def list_projects(self) -> List[Project]:
        """Not available: the Control Plane has no projects."""
        raise _unavailable("list_projects", self._NO_PROJECTS)

    def get_project(self, project_id: str) -> Project:
        """Not available: the Control Plane has no projects."""
        raise _unavailable("get_project", self._NO_PROJECTS)

    def create_project(
        self, name: str, description: Optional[str] = None
    ) -> Project:
        """Not available: the Control Plane has no projects."""
        raise _unavailable("create_project", self._NO_PROJECTS)

    # -- tenants -------------------------------------------------------------

    _NO_TENANTS = "the Control Plane serves one local user and has no tenants"

    def list_tenants(self) -> List[Tenant]:
        """Not available: the Control Plane has no tenants."""
        raise _unavailable("list_tenants", self._NO_TENANTS)

    def create_tenant(
        self, name: str, description: Optional[str] = None
    ) -> Tenant:
        """Not available: the Control Plane has no tenants."""
        raise _unavailable("create_tenant", self._NO_TENANTS)

    # -- runs ----------------------------------------------------------------

    def list_runs(
        self,
        project_id: Optional[str] = None,
        status: Optional[str] = None,
    ) -> List[Run]:
        """The newest 50 runs, or the newest 50 with that status (running or completed)."""
        if project_id is not None:
            raise _unavailable("list_runs(project_id=...)", "runs are not grouped into projects; omit project_id")
        if status not in (None, "running", "completed"):
            raise AutonomiError("status must be running or completed")
        out: List[Run] = []
        cursor: Optional[str] = "0"
        while cursor is not None and len(out) < 50:
            page = self._read("/v1/runs", "runs", list, params={"limit": 50 if status is None else 200, "cursor": cursor, "full": 1})
            out += [self._run(r) for r in page["runs"] if status in (None, r.get("status"))]
            cursor = page.get("next_cursor")
        return out[:50]

    @staticmethod
    def _run(r: Dict[str, Any]) -> Run:
        return Run.from_dict({**r, "id": f"{r['source_id']}:{r['run_id']}"})

    def get_pr_decision(
        self, repo: str, pr: int, head: str, base: str, check: str
    ) -> PrDecision | StalePrDecision | UnknownPrDecision:
        """Read the current check by permalink and exact pins. Missing evidence is unknown."""
        unknown: UnknownPrDecision = {"outcome": "unknown", "merge_authorized": False}
        try:
            response = self._get("/v1/verify-pr/proof", params={
                "repo": repo, "pr": pr, "head": head, "base": base, "check": check, "decision": "1",
            })
        except NotFoundError:
            return unknown
        d = response.get("decision") if isinstance(response, dict) else None
        if not isinstance(d, dict) or type(d.get("version")) is not int or d["version"] != 1:
            return unknown
        stale_request = (
            d.get("outcome") == "stale" and "head" in d and "base" in d
            and d["head"] is None and d["base"] is None and d.get("target") is None
            and response.get("requested") == {"head": head, "base": base}
        )
        if d.get("merge_authorized") is not False or (
            not stale_request and (d.get("head") != head or d.get("base") != base)
        ):
            return unknown
        if "target" not in d or d["target"] not in (None, base):
            return unknown
        if not all(isinstance(d.get(k), str) and d[k] for k in ("basis", "follow_up", "evidence_ref")):
            return unknown
        if d["evidence_ref"][:7] != "sha256:" or len(d["evidence_ref"]) != 71 or any(
            c not in "0123456789abcdef" for c in d["evidence_ref"][7:]
        ):
            return unknown
        if d.get("outcome") not in ("verified", "failed", "unproven", "blocked", "stalled", "stale"):
            return unknown
        if d["outcome"] == "verified" and (d["target"] != base or d["basis"] != "independent_check"):
            return unknown
        if stale_request:
            return {**d, "requested": {"head": head, "base": base}}
        return d

    def get_run(self, run_id: str) -> Run:
        """Get a single run by ID ("source:run", or a bare run id)."""
        return self._run(self._read(f"/v1/runs/{urllib.parse.quote(run_id, safe='')}", "run_id", str))

    def cancel_run(self, run_id: str) -> Run:
        """Not available: stop a run where it runs."""
        raise _unavailable(
            "cancel_run",
            'POST /v1/control/stop with {"run_id":"<run ID>"} on a loopback Control Plane, or run `loki stop` in the repository',
        )

    def replay_run(self, run_id: str) -> Run:
        """Not available: start a new run instead."""
        raise _unavailable(
            "replay_run",
            "start a new run with `loki start` (or POST /v1/start on a loopback Control Plane)",
        )

    def get_run_timeline(self, run_id: str) -> List[RunEvent]:
        """Get the event timeline for a run."""
        key = run_id if ":" in run_id else self.get_run(run_id).id
        source, run = (urllib.parse.quote(x, safe="") for x in key.split(":", 1))
        out: List[RunEvent] = []
        after: Optional[int] = None
        while True:
            page = self._read(f"/v1/runs/{source}/{run}/events", "events", list, params={"limit": 500, "after": after})
            out += [event_from_control_plane(key, e) for e in page["events"]]
            after = page.get("next_after")
            if not page.get("has_more") or after is None:
                return out

    # -- API keys ------------------------------------------------------------

    _ONE_TOKEN = "the Control Plane uses one bearer token, set by LOKI_CONTROL_TOKEN where it runs"

    def list_api_keys(self) -> List[ApiKey]:
        """Not available: the Control Plane has no API keys."""
        raise _unavailable("list_api_keys", self._ONE_TOKEN)

    def create_api_key(
        self, name: str, role: str = "viewer"
    ) -> Dict[str, Any]:
        """Not available: the Control Plane has no API keys."""
        raise _unavailable("create_api_key", self._ONE_TOKEN)

    def rotate_api_key(
        self, identifier: str, grace_period_hours: int = 24
    ) -> Dict[str, Any]:
        """Not available: rotate by changing LOKI_CONTROL_TOKEN and restarting the Control Plane."""
        raise _unavailable("rotate_api_key", self._ONE_TOKEN)

    # -- audit ---------------------------------------------------------------

    def query_audit(
        self,
        start_date: Optional[str] = None,
        end_date: Optional[str] = None,
        action: Optional[str] = None,
        limit: int = 100,
    ) -> List[AuditEntry]:
        """The Control Plane's audit log of operator actions (GET /v1/audit), newest first.

        action matches the entry's kind (for example session.stop); start_date
        and end_date (inclusive, ISO dates) bound its timestamp. The route pages
        by cursor, so the filters are applied here.
        """
        out: List[AuditEntry] = []
        cursor: Optional[str] = "0"
        for _ in range(100):
            if cursor is None or len(out) >= limit:
                break
            page = self._read("/v1/audit", "actions", list, params={"limit": 200, "cursor": cursor})
            for a in page["actions"]:
                ts = str(a.get("ts", ""))
                if action is not None and a.get("kind") != action:
                    continue
                if start_date is not None and ts < start_date:
                    continue
                if end_date is not None and ts >= end_date + "\uffff":
                    continue
                out.append(AuditEntry(
                    timestamp=ts,
                    action=str(a.get("kind", "")),
                    resource_type="",
                    resource_id=str(a.get("target") or ""),
                    user_id=a.get("actor"),
                    success=_succeeded(a),
                ))
            nxt = page.get("next_cursor")
            cursor = str(nxt) if nxt is not None else None
        return out[:limit]
