from enum import Enum
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator

from .config import MAX_TASK_RUNTIME_SECONDS


class TaskStatus(str, Enum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    CANCELED = "CANCELED"


class HealthResponse(BaseModel):
    status: str
    service: str


class DemoResetResponse(BaseModel):
    status: str
    cleared_tasks: int


class RuntimeSettingsRequest(BaseModel):
    default_runtime_seconds: StrictInt = Field(ge=1, le=MAX_TASK_RUNTIME_SECONDS)


class RuntimeSettingsResponse(BaseModel):
    default_runtime_seconds: int


class CreateTaskRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1)
    gpu_count: StrictInt = Field(ge=1, le=4)
    runtime_limit_seconds: Optional[StrictInt] = Field(
        default=None,
        ge=1,
        le=MAX_TASK_RUNTIME_SECONDS,
    )

    @field_validator("name")
    @classmethod
    def name_must_not_be_blank(cls, value: str) -> str:
        if not value:
            raise ValueError("任务名称不能为空")
        return value


class TaskResponse(BaseModel):
    id: str
    name: str
    gpu_count: int
    status: TaskStatus
    node_name: Optional[str]
    gpu_ids: list[int]
    created_at: str
    started_at: Optional[str]
    runtime_limit_seconds: int
    remaining_seconds: Optional[int]
    end_reason: Optional[str]


class GPUResponse(BaseModel):
    id: int
    task_id: Optional[str]


class NodeResponse(BaseModel):
    name: str
    total_gpus: int
    used_gpus: int
    available_gpus: int
    gpus: list[GPUResponse]


class ClusterResponse(BaseModel):
    nodes: list[NodeResponse]
