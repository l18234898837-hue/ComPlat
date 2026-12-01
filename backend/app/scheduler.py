from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from math import ceil
from threading import RLock
from time import monotonic
from typing import Callable, Optional
from uuid import uuid4

from .config import MAX_TASK_RUNTIME_SECONDS, TASK_MAX_RUNTIME_SECONDS
from .schemas import TaskStatus


class TaskNotFoundError(Exception):
    """Raised when a task ID is not present in the scheduler."""


class TaskConflictError(Exception):
    """Raised when a task operation is incompatible with its current state."""


class InvalidTaskError(ValueError):
    """Raised when a task cannot ever fit in the simulated cluster."""


@dataclass
class Task:
    id: str
    name: str
    gpu_count: int
    status: TaskStatus
    node_name: str | None
    gpu_ids: list[int]
    created_at: str
    runtime_limit_seconds: int
    started_at: Optional[str] = None
    runtime_deadline: Optional[float] = None
    end_reason: Optional[str] = None

    def to_dict(self, now: Optional[float] = None) -> dict[str, object]:
        remaining_seconds = None
        if self.runtime_deadline is not None:
            current_time = monotonic() if now is None else now
            remaining_seconds = max(0, ceil(self.runtime_deadline - current_time))
        return {
            "id": self.id,
            "name": self.name,
            "gpu_count": self.gpu_count,
            "status": self.status.value,
            "node_name": self.node_name,
            "gpu_ids": list(self.gpu_ids),
            "created_at": self.created_at,
            "started_at": self.started_at,
            "runtime_limit_seconds": self.runtime_limit_seconds,
            "remaining_seconds": remaining_seconds,
            "end_reason": self.end_reason,
        }


@dataclass
class Node:
    name: str
    gpu_owners: list[str | None]


class Scheduler:
    """Thread-safe, in-memory FIFO scheduler for a fixed two-node cluster."""

    def __init__(
        self,
        max_runtime_seconds: int = TASK_MAX_RUNTIME_SECONDS,
        monotonic_clock: Callable[[], float] = monotonic,
    ) -> None:
        if (
            isinstance(max_runtime_seconds, bool)
            or not isinstance(max_runtime_seconds, int)
            or max_runtime_seconds < 1
            or max_runtime_seconds > MAX_TASK_RUNTIME_SECONDS
        ):
            raise ValueError("max_runtime_seconds must be a positive integer")
        self._lock = RLock()
        self._max_runtime_seconds = max_runtime_seconds
        self._monotonic_clock = monotonic_clock
        self._nodes = [Node("node-a", [None] * 4), Node("node-b", [None] * 2)]
        self._tasks: dict[str, Task] = {}
        self._queue: deque[str] = deque()

    @property
    def max_runtime_seconds(self) -> int:
        with self._lock:
            return self._max_runtime_seconds

    def set_default_runtime_seconds(self, seconds: int) -> int:
        if (
            isinstance(seconds, bool)
            or not isinstance(seconds, int)
            or seconds < 1
            or seconds > MAX_TASK_RUNTIME_SECONDS
        ):
            raise ValueError("default runtime must be between 1 and 86400 seconds")
        with self._lock:
            self._max_runtime_seconds = seconds
            return self._max_runtime_seconds

    def submit(
        self,
        name: str,
        gpu_count: int,
        runtime_limit_seconds: Optional[int] = None,
    ) -> dict[str, object]:
        normalized_name = name.strip() if isinstance(name, str) else ""
        if not normalized_name:
            raise InvalidTaskError("任务名称不能为空")
        if isinstance(gpu_count, bool) or not isinstance(gpu_count, int) or gpu_count < 1:
            raise InvalidTaskError("GPU 数量必须是正整数")
        if gpu_count > 4:
            raise InvalidTaskError("GPU 数量不能超过单节点最大容量 4")
        if runtime_limit_seconds is not None and (
            isinstance(runtime_limit_seconds, bool)
            or not isinstance(runtime_limit_seconds, int)
            or runtime_limit_seconds < 1
            or runtime_limit_seconds > MAX_TASK_RUNTIME_SECONDS
        ):
            raise InvalidTaskError("任务运行时长必须在 1 到 86400 秒之间")

        with self._lock:
            task = Task(
                id=str(uuid4()),
                name=normalized_name,
                gpu_count=gpu_count,
                status=TaskStatus.QUEUED,
                node_name=None,
                gpu_ids=[],
                created_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                runtime_limit_seconds=(
                    runtime_limit_seconds
                    if runtime_limit_seconds is not None
                    else self._max_runtime_seconds
                ),
            )
            self._tasks[task.id] = task
            self._queue.append(task.id)
            self._schedule_queued_tasks()
            return task.to_dict(self._monotonic_clock())

    def list_tasks(self) -> list[dict[str, object]]:
        with self._lock:
            self._expire_due_tasks_locked()
            now = self._monotonic_clock()
            return [task.to_dict(now) for task in self._tasks.values()]

    def get_cluster(self) -> dict[str, list[dict[str, object]]]:
        with self._lock:
            self._expire_due_tasks_locked()
            nodes: list[dict[str, object]] = []
            for node in self._nodes:
                gpus = [
                    {"id": gpu_id, "task_id": task_id}
                    for gpu_id, task_id in enumerate(node.gpu_owners)
                ]
                used = sum(task_id is not None for task_id in node.gpu_owners)
                nodes.append(
                    {
                        "name": node.name,
                        "total_gpus": len(node.gpu_owners),
                        "used_gpus": used,
                        "available_gpus": len(node.gpu_owners) - used,
                        "gpus": gpus,
                    }
                )
            return {"nodes": nodes}

    def reset(self) -> int:
        """Clear all in-memory tasks and restore the simulated cluster."""
        with self._lock:
            cleared_tasks = len(self._tasks)
            self._nodes = [Node("node-a", [None] * 4), Node("node-b", [None] * 2)]
            self._tasks.clear()
            self._queue.clear()
            return cleared_tasks

    def expire_due_tasks(self) -> int:
        """Complete tasks whose runtime limit has elapsed and schedule waiters."""
        with self._lock:
            return self._expire_due_tasks_locked()

    def complete(self, task_id: str) -> dict[str, object]:
        with self._lock:
            self._expire_due_tasks_locked()
            task = self._get_task(task_id)
            if task.status is TaskStatus.COMPLETED:
                return task.to_dict(self._monotonic_clock())
            if task.status is TaskStatus.CANCELED:
                raise TaskConflictError("已取消的任务不能完成")
            if task.status is TaskStatus.QUEUED:
                raise TaskConflictError("排队中的任务不能完成")

            self._release(task)
            task.status = TaskStatus.COMPLETED
            task.end_reason = "MANUAL_COMPLETION"
            task.runtime_deadline = None
            self._schedule_queued_tasks()
            return task.to_dict(self._monotonic_clock())

    def cancel(self, task_id: str) -> dict[str, object]:
        with self._lock:
            self._expire_due_tasks_locked()
            task = self._get_task(task_id)
            if task.status is TaskStatus.CANCELED:
                return task.to_dict(self._monotonic_clock())
            if task.status is TaskStatus.COMPLETED:
                raise TaskConflictError("已完成的任务不能取消")

            if task.status is TaskStatus.QUEUED:
                self._queue.remove(task.id)
            else:
                self._release(task)
            task.status = TaskStatus.CANCELED
            task.end_reason = "USER_CANCELLATION"
            task.runtime_deadline = None
            self._schedule_queued_tasks()
            return task.to_dict(self._monotonic_clock())

    def _get_task(self, task_id: str) -> Task:
        task = self._tasks.get(task_id)
        if task is None:
            raise TaskNotFoundError(f"任务不存在: {task_id}")
        return task

    def _release(self, task: Task) -> None:
        if task.node_name is None:
            return
        node = next(node for node in self._nodes if node.name == task.node_name)
        for gpu_id in task.gpu_ids:
            if node.gpu_owners[gpu_id] == task.id:
                node.gpu_owners[gpu_id] = None

    def _expire_due_tasks_locked(self) -> int:
        now = self._monotonic_clock()
        expired = [
            task
            for task in self._tasks.values()
            if task.status is TaskStatus.RUNNING
            and task.runtime_deadline is not None
            and task.runtime_deadline <= now
        ]
        for task in expired:
            self._release(task)
            task.status = TaskStatus.COMPLETED
            task.end_reason = "TIME_LIMIT"
            task.runtime_deadline = None
        if expired:
            self._schedule_queued_tasks()
        return len(expired)

    def _schedule_queued_tasks(self) -> None:
        while self._queue:
            task = self._tasks[self._queue[0]]
            selected_node = next(
                (
                    node
                    for node in self._nodes
                    if sum(owner is None for owner in node.gpu_owners) >= task.gpu_count
                ),
                None,
            )
            if selected_node is None:
                return

            free_gpu_ids = [
                gpu_id
                for gpu_id, owner in enumerate(selected_node.gpu_owners)
                if owner is None
            ][: task.gpu_count]
            for gpu_id in free_gpu_ids:
                selected_node.gpu_owners[gpu_id] = task.id
            task.node_name = selected_node.name
            task.gpu_ids = free_gpu_ids
            task.status = TaskStatus.RUNNING
            task.started_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            task.runtime_deadline = self._monotonic_clock() + task.runtime_limit_seconds
            task.end_reason = None
            self._queue.popleft()
