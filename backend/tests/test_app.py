import time

from fastapi.testclient import TestClient

from app import api
from app.main import app
from app.scheduler import Scheduler

client = TestClient(app)


def test_health_endpoint_reports_api_status() -> None:
    response = client.get("/api/health")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "service": "mini-ai-computing-platform",
    }


def test_homepage_serves_frontend_shell() -> None:
    response = client.get("/")

    assert response.status_code == 200
    assert "Mini AI Computing Platform" in response.text


def test_frontend_assets_are_served() -> None:
    response = client.get("/static/app.js")

    assert response.status_code == 200
    assert "/api/tasks" in response.text


def test_task_api_lifecycle_and_error_statuses(monkeypatch) -> None:
    monkeypatch.setattr(api, "scheduler", Scheduler())

    created = client.post("/api/tasks", json={"name": "  demo job  ", "gpu_count": 4})
    assert created.status_code == 201
    task = created.json()
    assert task["name"] == "demo job"
    assert task["status"] == "RUNNING"
    assert task["node_name"] == "node-a"
    assert task["gpu_ids"] == [0, 1, 2, 3]
    assert task["created_at"].endswith("Z")

    invalid = client.post("/api/tasks", json={"name": "   ", "gpu_count": 1})
    assert invalid.status_code == 422
    too_many_gpus = client.post("/api/tasks", json={"name": "invalid", "gpu_count": 5})
    assert too_many_gpus.status_code == 422

    second = client.post("/api/tasks", json={"name": "node b job", "gpu_count": 2})
    waiting = client.post("/api/tasks", json={"name": "waiting", "gpu_count": 1})
    assert second.json()["node_name"] == "node-b"
    assert waiting.json()["status"] == "QUEUED"
    assert client.post(f"/api/tasks/{waiting.json()['id']}/complete").status_code == 409

    cluster = client.get("/api/cluster").json()
    assert cluster["nodes"][0]["used_gpus"] == 4
    assert cluster["nodes"][0]["gpus"][0]["task_id"] == task["id"]

    completed = client.post(f"/api/tasks/{task['id']}/complete")
    assert completed.status_code == 200
    assert completed.json()["status"] == "COMPLETED"
    assert client.get("/api/tasks").json()[2]["status"] == "RUNNING"
    assert client.post(f"/api/tasks/{task['id']}/complete").status_code == 200
    assert client.post(f"/api/tasks/{task['id']}/cancel").status_code == 409
    assert client.post("/api/tasks/missing/complete").status_code == 404
    canceled = client.post(f"/api/tasks/{waiting.json()['id']}/cancel")
    assert canceled.status_code == 200
    assert canceled.json()["status"] == "CANCELED"
    assert client.post(f"/api/tasks/{waiting.json()['id']}/cancel").status_code == 200

    reset = client.post("/api/demo/reset")
    assert reset.status_code == 200
    assert reset.json() == {"status": "reset", "cleared_tasks": 3}
    assert client.get("/api/tasks").json() == []
    assert client.get("/api/cluster").json()["nodes"][0]["used_gpus"] == 0


def test_app_lifespan_auto_completes_idle_running_task(monkeypatch) -> None:
    short_runtime_scheduler = Scheduler(max_runtime_seconds=1)
    monkeypatch.setattr(api, "scheduler", short_runtime_scheduler)

    with TestClient(app) as lifespan_client:
        task = lifespan_client.post(
            "/api/tasks",
            json={"name": "auto-expire", "gpu_count": 1},
        ).json()
        assert task["runtime_limit_seconds"] == 1
        assert task["remaining_seconds"] == 1

        # Do not poll the API: the application's background expiry loop must act on its own.
        time.sleep(1.2)

        with short_runtime_scheduler._lock:
            expired = short_runtime_scheduler._tasks[task["id"]]
            assert expired.status.value == "COMPLETED"
            assert expired.end_reason == "TIME_LIMIT"
        assert lifespan_client.get("/api/cluster").json()["nodes"][0]["used_gpus"] == 0


def test_runtime_settings_and_task_override_api(monkeypatch) -> None:
    monkeypatch.setattr(api, "scheduler", Scheduler(max_runtime_seconds=300))

    settings = client.get("/api/settings/runtime")
    assert settings.status_code == 200
    assert settings.json() == {"default_runtime_seconds": 300}

    updated = client.put("/api/settings/runtime", json={"default_runtime_seconds": 90})
    assert updated.status_code == 200
    assert updated.json() == {"default_runtime_seconds": 90}

    default_task = client.post("/api/tasks", json={"name": "default", "gpu_count": 1}).json()
    custom_task = client.post(
        "/api/tasks",
        json={"name": "custom", "gpu_count": 1, "runtime_limit_seconds": 17},
    ).json()
    assert default_task["runtime_limit_seconds"] == 90
    assert custom_task["runtime_limit_seconds"] == 17

    invalid_default = client.put("/api/settings/runtime", json={"default_runtime_seconds": 0})
    invalid_override = client.post(
        "/api/tasks",
        json={"name": "invalid", "gpu_count": 1, "runtime_limit_seconds": 86401},
    )
    assert invalid_default.status_code == 422
    assert invalid_override.status_code == 422
