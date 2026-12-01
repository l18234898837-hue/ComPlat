# Kubernetes GPU 任务接入设计

当前项目只在本地内存中模拟 GPU 分配，不连接 Kubernetes API。未来接入集群时，平台负责把用户任务转换为 Kubernetes Job，并跟踪 Job/Pod 状态；Kubernetes Scheduler 负责将 Pod 调度到满足资源和约束条件的节点。

## 任务转换和资源声明

平台收到任务后，可创建一个 Kubernetes `Job`，将任务镜像、启动命令、环境变量和 GPU 数量写入 Job 的 Pod 模板。示例见同目录下的 [`gpu-job.yaml`](gpu-job.yaml)。平台应保存内部任务 ID 与 Job/Pod 名称的对应关系，便于查询、取消和状态同步。

集群需安装并正确配置 NVIDIA device plugin，使节点向 Kubernetes 发布 `nvidia.com/gpu` 扩展资源。容器在 `resources.limits` 中声明所需 GPU 数量；Scheduler 根据节点可分配资源和 Pod 的其他调度约束执行节点选择与绑定。真实集群中的节点容量和 GPU 分配状态应从 Kubernetes API 获取，不再由当前内存调度器维护。

## Pending 排查

Pod 长时间处于 `Pending` 时，先查看 Pod 事件和状态原因，再逐层检查：

1. 运行 `kubectl describe pod <pod-name>` 查看调度事件，例如资源不足或约束不匹配。
2. 确认目标节点的 GPU `capacity` 与 `allocatable`，以及当前已分配请求是否已耗尽资源。
3. 确认 Pod 的 GPU 请求值、CPU/内存请求及节点选择器、亲和性配置能够匹配节点。
4. 检查节点污点与 Pod 容忍是否匹配，及命名空间 ResourceQuota 是否限制资源申请。
5. 确认 NVIDIA device plugin 正常运行，节点已向 API Server 发布 GPU 扩展资源。
6. 检查 Kubernetes Scheduler 是否正常，以及集群中是否有其他调度限制或准入策略。

## 运行状态同步

平台可通过 Kubernetes API 查询 Job/Pod 状态，也可 Watch 相关资源变更。收到事件后，将 Kubernetes 状态映射到平台状态，例如：尚未调度的 Pod 对应 `QUEUED`，运行中的 Pod 对应 `RUNNING`，Job 成功对应 `COMPLETED`，用户删除或取消工作负载对应 `CANCELED`。生产实现还应考虑 Watch 断线后的重新 List、事件重复处理和 Job 清理；这些不属于当前 MVP。

## 平台调度与 Kubernetes Scheduler 的职责

当前模拟调度器在单进程内维护 FIFO 队列，并直接为任务分配模拟节点和 GPU 编号。它只用于验证任务状态与资源约束逻辑。

接入 Kubernetes 后，平台可以保留任务接入、鉴权、队列策略、配额和状态展示职责，将工作负载提交给 Kubernetes。Kubernetes Scheduler 根据真实节点资源、GPU 扩展资源和调度约束选择节点并绑定 Pod。平台不应再同时对同一批真实 GPU 做一份独立的“最终分配”，以免平台状态与 Kubernetes 实际状态冲突。

## 示例说明

[`gpu-job.yaml`](gpu-job.yaml) 演示了一个申请单张 NVIDIA GPU 的 Job。示例镜像和命令仅用于说明资源字段；实际运行前需换成包含真实任务代码、CUDA 依赖和合适启动命令的镜像，并确认集群支持对应镜像运行环境。
