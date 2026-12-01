from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from threading import RLock
from uuid import uuid4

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

    def to_dict(self) -> dict[str, object]:
        return {
            "id": self.id,
            "name": self.name,
            "gpu_count": self.gpu_count,
            "status": self.status.value,
            "node_name": self.node_name,
            "gpu_ids": list(self.gpu_ids),
            "created_at": self.created_at,
        }


@dataclass
class Node:
    name: str
    gpu_owners: list[str | None]


class Scheduler:
    """Thread-safe, in-memory FIFO scheduler for a fixed two-node cluster."""

    def __init__(self) -> None:
        self._lock = RLock()
        self._nodes = [Node("node-a", [None] * 4), Node("node-b", [None] * 2)]
        self._tasks: dict[str, Task] = {}
        self._queue: deque[str] = deque()

    def submit(self, name: str, gpu_count: int) -> dict[str, object]:
        normalized_name = name.strip() if isinstance(name, str) else ""
        if not normalized_name:
            raise InvalidTaskError("任务名称不能为空")
        if isinstance(gpu_count, bool) or not isinstance(gpu_count, int) or gpu_count < 1:
            raise InvalidTaskError("GPU 数量必须是正整数")
        if gpu_count > 4:
            raise InvalidTaskError("GPU 数量不能超过单节点最大容量 4")

        with self._lock:
            task = Task(
                id=str(uuid4()),
                name=normalized_name,
                gpu_count=gpu_count,
                status=TaskStatus.QUEUED,
                node_name=None,
                gpu_ids=[],
                created_at=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            )
            self._tasks[task.id] = task
            self._queue.append(task.id)
            self._schedule_queued_tasks()
            return task.to_dict()

    def list_tasks(self) -> list[dict[str, object]]:
        with self._lock:
            return [task.to_dict() for task in self._tasks.values()]

    def get_cluster(self) -> dict[str, list[dict[str, object]]]:
        with self._lock:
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

    def complete(self, task_id: str) -> dict[str, object]:
        with self._lock:
            task = self._get_task(task_id)
            if task.status is TaskStatus.COMPLETED:
                return task.to_dict()
            if task.status is TaskStatus.CANCELED:
                raise TaskConflictError("已取消的任务不能完成")
            if task.status is TaskStatus.QUEUED:
                raise TaskConflictError("排队中的任务不能完成")

            self._release(task)
            task.status = TaskStatus.COMPLETED
            self._schedule_queued_tasks()
            return task.to_dict()

    def cancel(self, task_id: str) -> dict[str, object]:
        with self._lock:
            task = self._get_task(task_id)
            if task.status is TaskStatus.CANCELED:
                return task.to_dict()
            if task.status is TaskStatus.COMPLETED:
                raise TaskConflictError("已完成的任务不能取消")

            if task.status is TaskStatus.QUEUED:
                self._queue.remove(task.id)
            else:
                self._release(task)
            task.status = TaskStatus.CANCELED
            self._schedule_queued_tasks()
            return task.to_dict()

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
            self._queue.popleft()
