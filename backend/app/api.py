from fastapi import APIRouter, HTTPException, status

from .scheduler import Scheduler, TaskConflictError, TaskNotFoundError
from .schemas import (
    ClusterResponse,
    CreateTaskRequest,
    DemoResetResponse,
    HealthResponse,
    TaskResponse,
)

router = APIRouter(prefix="/api")
scheduler = Scheduler()


@router.get("/health", response_model=HealthResponse, tags=["system"])
def health_check() -> HealthResponse:
    """Report that the API process is responding."""
    return HealthResponse(status="ok", service="mini-ai-computing-platform")


@router.post(
    "/tasks",
    response_model=TaskResponse,
    status_code=status.HTTP_201_CREATED,
    tags=["tasks"],
)
def create_task(request: CreateTaskRequest) -> dict[str, object]:
    return scheduler.submit(request.name, request.gpu_count)


@router.get("/tasks", response_model=list[TaskResponse], tags=["tasks"])
def list_tasks() -> list[dict[str, object]]:
    return scheduler.list_tasks()


@router.get("/cluster", response_model=ClusterResponse, tags=["cluster"])
def get_cluster() -> dict[str, list[dict[str, object]]]:
    return scheduler.get_cluster()


@router.post("/demo/reset", response_model=DemoResetResponse, tags=["demo"])
def reset_demo_cluster() -> dict[str, object]:
    """Reset in-memory demo state; the UI asks for confirmation before calling."""
    return {"status": "reset", "cleared_tasks": scheduler.reset()}


@router.post("/tasks/{task_id}/complete", response_model=TaskResponse, tags=["tasks"])
def complete_task(task_id: str) -> dict[str, object]:
    try:
        return scheduler.complete(task_id)
    except TaskNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except TaskConflictError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@router.post("/tasks/{task_id}/cancel", response_model=TaskResponse, tags=["tasks"])
def cancel_task(task_id: str) -> dict[str, object]:
    try:
        return scheduler.cancel(task_id)
    except TaskNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except TaskConflictError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
