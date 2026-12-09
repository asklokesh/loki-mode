"""Task management for the Autonomi SDK."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, TYPE_CHECKING

from .client import _unavailable
from .types import Task

if TYPE_CHECKING:
    from .client import AutonomiClient

_NO_QUEUE = "the Control Plane has no task queue; list_tasks() reads the current run's tasks (read-only)"


class TaskManager:
    """Manages task operations."""

    def __init__(self, client: AutonomiClient) -> None:
        self._client = client

    def list_tasks(
        self,
        project_id: Optional[str] = None,
        status: Optional[str] = None,
    ) -> List[Task]:
        """List tasks, optionally filtered by project and/or status."""
        params: Dict[str, Any] = {}
        if project_id is not None:
            params["project_id"] = project_id
        if status is not None:
            params["status"] = status
        result = self._client._get("/api/tasks", params=params or None)
        if not result:
            return []
        items = result if isinstance(result, list) else result.get("tasks", [])
        return [Task.from_dict(t) for t in items]

    def get_task(self, task_id: str) -> Task:
        """Not available: the Control Plane has no task queue."""
        raise _unavailable("get_task", _NO_QUEUE)

    def create_task(
        self,
        project_id: str,
        title: str,
        description: Optional[str] = None,
        priority: str = "medium",
    ) -> Task:
        """Not available: the Control Plane has no task queue."""
        raise _unavailable("create_task", _NO_QUEUE)

    def update_task(
        self,
        task_id: str,
        status: Optional[str] = None,
        priority: Optional[str] = None,
    ) -> Task:
        """Not available: the Control Plane has no task queue."""
        raise _unavailable("update_task", _NO_QUEUE)
