import pytest

from app.scheduler import Scheduler, TaskConflictError, TaskNotFoundError
from app.schemas import TaskStatus


def test_gpu_allocation_queue_and_completion_reschedule() -> None:
    scheduler = Scheduler()

    first = scheduler.submit("train-large", 4)
    second = scheduler.submit("train-medium", 2)
    third = scheduler.submit("train-small", 1)

    assert (first["status"], first["node_name"], first["gpu_ids"]) == (
        TaskStatus.RUNNING.value,
        "node-a",
        [0, 1, 2, 3],
    )
    assert (second["status"], second["node_name"], second["gpu_ids"]) == (
        TaskStatus.RUNNING.value,
        "node-b",
        [0, 1],
    )
    assert third["status"] == TaskStatus.QUEUED.value

    completed = scheduler.complete(str(first["id"]))
    rescheduled = next(task for task in scheduler.list_tasks() if task["id"] == third["id"])

    assert completed["status"] == TaskStatus.COMPLETED.value
    assert completed["node_name"] == "node-a"
    assert completed["gpu_ids"] == [0, 1, 2, 3]
    assert (rescheduled["status"], rescheduled["node_name"], rescheduled["gpu_ids"]) == (
        TaskStatus.RUNNING.value,
        "node-a",
        [0],
    )


def test_strict_fifo_and_canceling_queue_head_reschedules_next_task() -> None:
    scheduler = Scheduler()
    scheduler.submit("occupy-node-a", 4)
    scheduler.submit("partially-occupy-node-b", 1)
    blocked_head = scheduler.submit("needs-four", 4)
    waiting_small = scheduler.submit("needs-one", 1)

    assert blocked_head["status"] == TaskStatus.QUEUED.value
    assert waiting_small["status"] == TaskStatus.QUEUED.value
    assert scheduler.get_cluster()["nodes"][1]["available_gpus"] == 1

    canceled = scheduler.cancel(str(blocked_head["id"]))
    scheduled_small = next(task for task in scheduler.list_tasks() if task["id"] == waiting_small["id"])

    assert canceled["status"] == TaskStatus.CANCELED.value
    assert (scheduled_small["status"], scheduled_small["node_name"], scheduled_small["gpu_ids"]) == (
        TaskStatus.RUNNING.value,
        "node-b",
        [1],
    )


def test_terminal_operations_are_idempotent_and_do_not_double_release() -> None:
    scheduler = Scheduler()
    running = scheduler.submit("complete-me", 2)

    completed = scheduler.complete(str(running["id"]))
    cluster_after_completion = scheduler.get_cluster()
    repeated = scheduler.complete(str(running["id"]))

    assert repeated == completed
    assert scheduler.get_cluster() == cluster_after_completion

    to_cancel = scheduler.submit("cancel-me", 1)
    canceled = scheduler.cancel(str(to_cancel["id"]))
    cluster_after_cancel = scheduler.get_cluster()
    repeated_cancel = scheduler.cancel(str(to_cancel["id"]))

    assert canceled["status"] == TaskStatus.CANCELED.value
    assert repeated_cancel == canceled
    assert scheduler.get_cluster() == cluster_after_cancel


def test_invalid_or_incompatible_scheduler_operations_raise_errors() -> None:
    scheduler = Scheduler()

    for invalid_count in (0, -1, 5, True, 1.5):
        with pytest.raises(ValueError):
            scheduler.submit("invalid", invalid_count)  # type: ignore[arg-type]

    with pytest.raises(TaskNotFoundError):
        scheduler.complete("missing")
    scheduler.submit("fill-node-a", 4)
    scheduler.submit("fill-node-b", 2)
    queued = scheduler.submit("queued", 1)
    assert queued["status"] == TaskStatus.QUEUED.value
    with pytest.raises(TaskConflictError):
        scheduler.complete(str(queued["id"]))


def test_runtime_limit_starts_when_scheduled_and_releases_resources() -> None:
    class FakeClock:
        now = 100.0

        def __call__(self) -> float:
            return self.now

    clock = FakeClock()
    scheduler = Scheduler(max_runtime_seconds=10, monotonic_clock=clock)
    first = scheduler.submit("four-gpu", 4)
    second = scheduler.submit("two-gpu", 2)
    queued = scheduler.submit("wait-for-node-a", 1)

    clock.now += 11
    assert scheduler.expire_due_tasks() == 2

    tasks = {task["id"]: task for task in scheduler.list_tasks()}
    assert tasks[first["id"]]["status"] == TaskStatus.COMPLETED.value
    assert tasks[first["id"]]["end_reason"] == "TIME_LIMIT"
    assert tasks[second["id"]]["status"] == TaskStatus.COMPLETED.value
    assert tasks[queued["id"]]["status"] == TaskStatus.RUNNING.value
    assert tasks[queued["id"]]["remaining_seconds"] == 10
    assert scheduler.get_cluster()["nodes"][0]["used_gpus"] == 1

    clock.now += 10
    expired_queued = next(task for task in scheduler.list_tasks() if task["id"] == queued["id"])
    assert expired_queued["status"] == TaskStatus.COMPLETED.value
    assert expired_queued["end_reason"] == "TIME_LIMIT"
    assert scheduler.get_cluster()["nodes"][0]["used_gpus"] == 0


def test_default_runtime_and_per_task_override() -> None:
    scheduler = Scheduler(max_runtime_seconds=300)
    first = scheduler.submit("uses-initial-default", 1)

    assert scheduler.set_default_runtime_seconds(90) == 90
    second = scheduler.submit("uses-updated-default", 1)
    custom = scheduler.submit("uses-task-override", 1, runtime_limit_seconds=17)

    tasks = {task["id"]: task for task in scheduler.list_tasks()}
    assert tasks[first["id"]]["runtime_limit_seconds"] == 300
    assert tasks[second["id"]]["runtime_limit_seconds"] == 90
    assert tasks[custom["id"]]["runtime_limit_seconds"] == 17
