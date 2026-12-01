import os


def _read_task_max_runtime_seconds() -> int:
    raw_value = os.getenv("TASK_MAX_RUNTIME_SECONDS", "300")
    try:
        seconds = int(raw_value)
    except ValueError as error:
        raise ValueError("TASK_MAX_RUNTIME_SECONDS must be a positive integer") from error
    if seconds < 1:
        raise ValueError("TASK_MAX_RUNTIME_SECONDS must be a positive integer")
    return seconds


TASK_MAX_RUNTIME_SECONDS = _read_task_max_runtime_seconds()
MAX_TASK_RUNTIME_SECONDS = 86400

if TASK_MAX_RUNTIME_SECONDS > MAX_TASK_RUNTIME_SECONDS:
    raise ValueError("TASK_MAX_RUNTIME_SECONDS cannot exceed 86400 seconds")
