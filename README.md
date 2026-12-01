# Mini AI Computing Platform

一个用于演示 GPU 任务管理与资源调度基础的最小全栈项目。用户可以通过 Web 页面提交计算任务，查看任务状态与模拟集群资源，并手动完成或取消任务。

## 功能

- 使用 FastAPI 提供真实任务和集群 API，并同时托管 Web 页面。
- 模拟 `node-a`（4 张 GPU）和 `node-b`（2 张 GPU）。
- 提交任务后按严格 FIFO 调度；任务不可跨节点拆分 GPU 需求。
- 资源不足时排队；完成或取消运行任务会释放 GPU 并触发重新调度。
- 取消排队队首也会立即重新调度，避免后续小任务继续无故等待。
- 页面展示节点 GPU 占用和任务状态，提供任务提交、完成、取消操作，并每 5 秒刷新数据。
- 运行中的任务默认最多运行 5 分钟，到期由后端自动完成并释放资源；排队期间不计时，用户也可提前手动完成或取消。
- 页面提供五步验收演示，可逐步运行或一键执行，通过真实 API 核验分配、排队恢复、重复操作和异常响应。

## 架构与目录

```text
.
├── backend/
│   ├── app/
│   │   ├── main.py          # FastAPI 应用、静态页面入口
│   │   ├── api.py           # HTTP 路由
│   │   ├── schemas.py       # 请求、响应及状态模型
│   │   └── scheduler.py     # 独立的内存任务与 GPU 调度器
│   ├── tests/
│   └── requirements.txt
├── frontend/                # 原生 HTML、CSS、JavaScript
├── docs/                    # 需求、实现方案和 Kubernetes 说明
└── README.md
```

调度器不依赖 Web 层。它通过单把线程锁保护任务和 GPU 状态；API 路由负责输入校验和 HTTP 错误映射。前端使用同源 `fetch` 调用 API，由 FastAPI 从 `/` 提供页面、从 `/static` 提供前端资源。

### 调度策略

等待队列采用严格 FIFO。每轮从队首任务开始，按 `node-a`、`node-b` 顺序找出第一个能整体容纳任务需求的节点；节点内分配编号最小的空闲 GPU。若队首放不下就停止本轮调度，后续任务不越过队首。该策略简单、可解释，但可能产生队首阻塞和资源短暂闲置，这是 MVP 接受的取舍。

## 技术选型

- Python 3.9+
- FastAPI、Pydantic
- Uvicorn
- 原生 HTML、CSS、JavaScript
- pytest、HTTPX

项目使用进程内存保存任务和 GPU 状态，不依赖数据库、Redis 或真实 GPU。服务重启会清空状态；请以单个 Uvicorn worker 运行。多 worker 会各自持有独立内存状态，不适用于当前实现。

## 本地运行

需要 Python 3.9 或更高版本。以下为 Windows PowerShell 示例：

```powershell
cd backend
py -3.9 -m venv .venv
.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

打开 <http://127.0.0.1:8000/> 使用平台，访问 <http://127.0.0.1:8000/docs> 查看交互式 API 文档。开发时可使用 `--reload`；代码变更触发重启时，内存中的模拟任务会被清空。

## API

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查 |
| `POST` | `/api/tasks` | 提交任务，JSON 包含 `name`、`gpu_count` |
| `GET` | `/api/tasks` | 按创建顺序列出任务 |
| `GET` | `/api/cluster` | 查询节点与 GPU 占用 |
| `GET` / `PUT` | `/api/settings/runtime` | 查询或更新新任务的默认最长时长（秒） |
| `POST` | `/api/tasks/{task_id}/complete` | 手动完成运行中任务 |
| `POST` | `/api/tasks/{task_id}/cancel` | 取消运行中或排队中任务 |

任务 GPU 数量必须是 1 到 4 的整数，名称去除首尾空格后不能为空。无效输入返回 `422`，任务不存在返回 `404`，不允许的状态转换返回 `409`。对相同终态重复操作是幂等的，不会重复释放资源。

默认运行时长为 300 秒。页面可更新“所有新任务默认时长”，也可在提交单个任务时填写覆盖值（1–86400 秒）；单任务不填写时继承提交时的默认值。修改默认值不影响已提交的排队或运行任务。默认值可在启动后端前通过环境变量 `TASK_MAX_RUNTIME_SECONDS` 设置，例如 PowerShell 中运行 `$env:TASK_MAX_RUNTIME_SECONDS = "60"` 可将初始默认值设为 60 秒。计时在任务进入 `RUNNING` 时开始；后端后台检查器会在到期后自动标记 `COMPLETED`，响应中的 `end_reason` 为 `TIME_LIMIT`。页面展示任务的最长时长、剩余时长和结束原因。默认设置保存在进程内存中，服务重启后恢复为环境变量指定值或 300 秒。

提交示例：

```json
{
  "name": "video-generation-demo",
  "gpu_count": 2
}
```

页面中的「验收场景演示」会创建演示任务并保留在列表中。若任务列表已有内容，页面会在清空全部内存任务（包括运行中和历史任务）前请求确认；取消确认不会改变现有状态。演示专用接口为 `POST /api/demo/reset`。

## 测试

在 `backend/` 目录下运行：

```powershell
python -m pytest -q
```

测试重点覆盖 GPU 节点分配、排队与自动恢复、严格 FIFO 队首阻塞、取消队首后的恢复、重复终态操作，以及主要 API 输入校验和状态码。

## Kubernetes 设计

本项目不连接 Kubernetes 集群。GPU Job 示例见 [`docs/gpu-job.yaml`](docs/gpu-job.yaml)，Pending 排查、GPU 声明、状态同步以及平台调度器与 Kubernetes Scheduler 的职责说明见 [`docs/kubernetes.md`](docs/kubernetes.md)。

## AI 辅助开发

- **工具：** OpenAI Codex。
- **协助范围：** 需求整理、架构和目录方案讨论、调度器与 API 实现、前端页面、测试及文档整理。
- **发现并处理的问题：** 初版响应模型用了 Python 3.10 的联合类型写法，而项目运行环境包含 Python 3.9；测试收集时发现兼容性错误后改为 `Optional`。调度测试初始场景也未真正构造出 FIFO 队首阻塞，依据资源分配结果修正了场景，再验证取消队首会触发后续任务调度。
- **正确性验证：** 通过 pytest 验证资源分配、状态转换、资源释放、FIFO 和 API 响应；再通过本地服务执行页面/API 联调。AI 生成内容以实际测试和运行结果为准。

## 已知限制与后续方向

- 状态仅存在于内存，服务重启会清空；多 worker 或多副本之间不共享状态。
- 没有真实 GPU 执行器；任务可手动完成，也会在最长模拟运行时长到期后自动完成。
- 严格 FIFO 可能造成队首阻塞；可后续评估允许小任务越过队首的策略。
- Kubernetes 文件是设计示例，实际使用前需替换任务镜像和启动命令，并确认集群 GPU 设备插件及资源名称。
