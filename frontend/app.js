const noticeElement = document.querySelector("#notice");
const nodesElement = document.querySelector("#nodes");
const tasksElement = document.querySelector("#tasks");
const clusterSummaryElement = document.querySelector("#cluster-summary");
const taskCountElement = document.querySelector("#task-count");
const taskForm = document.querySelector("#task-form");
const submitButton = document.querySelector("#submit-button");
const resetResourcesButton = document.querySelector("#reset-resources-button");
const defaultRuntimeInput = document.querySelector("#default-runtime-seconds");
const saveDefaultRuntimeButton = document.querySelector("#save-default-runtime");
const demoActionButtons = [...document.querySelectorAll("[data-demo-action]")];

const STATUS_LABELS = {
  QUEUED: "排队中",
  RUNNING: "运行中",
  COMPLETED: "已完成",
  CANCELED: "已取消",
};

let isRefreshing = false;
let runtimeSettingsLoaded = false;
let demoBusy = false;
let resetInProgress = false;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Accept: "application/json", ...options.headers },
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.detail || `请求失败（HTTP ${response.status}）`);
  }
  return payload;
}

async function requestExpectedStatus(url, options, expectedStatus) {
  const response = await fetch(url, {
    ...options,
    headers: { Accept: "application/json", ...options.headers },
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status !== expectedStatus) {
    throw new Error(`预期 HTTP ${expectedStatus}，实际为 ${response.status}`);
  }
  return { status: response.status, payload };
}

function setDemoCard(index, state, label, detail) {
  const card = document.querySelector(`[data-demo-card="${index}"]`);
  card.dataset.state = state;
  card.querySelector(".step-state").textContent = label;
  if (detail) card.querySelector(".demo-result").textContent = detail;
}

function clusterOccupancySignature(cluster) {
  return JSON.stringify(cluster.nodes.map((node) => node.gpus.map((gpu) => gpu.task_id)));
}

function setDemoBusy(button, label) {
  demoBusy = true;
  button.textContent = label;
  demoActionButtons.forEach((actionButton) => { actionButton.disabled = true; });
  submitButton.disabled = true;
  tasksElement.inert = true;
}

async function requireEmptyCluster(label) {
  const [tasks, cluster] = await Promise.all([requestJson("/api/tasks"), requestJson("/api/cluster")]);
  if (tasks.some((task) => task.status === "RUNNING" || task.status === "QUEUED")
      || cluster.nodes.some((node) => node.used_gpus > 0)) {
    throw new Error(label + "需要空闲集群。请先完成或取消运行/排队任务；已有历史任务不会被删除。");
  }
}

function createTaskRequest(name, gpuCount, runtimeSeconds = 120) {
  return requestJson("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, gpu_count: gpuCount, runtime_limit_seconds: runtimeSeconds }),
  });
}

async function prepareSchedulingFlow() {
  await requireEmptyCluster("调度演示");

  const runId = Date.now().toString(36);
  const specs = [
    { name: `验收-${runId}-4GPU`, gpu_count: 4 },
    { name: `验收-${runId}-2GPU`, gpu_count: 2 },
    { name: `验收-${runId}-1GPU排队`, gpu_count: 1 },
  ];
  const createdTasks = [];
  for (const spec of specs) {
    const task = await createTaskRequest(spec.name, spec.gpu_count);
    createdTasks.push(task);
  }

  const [fourGpuTask, twoGpuTask, queuedTask] = createdTasks;
  const passed = fourGpuTask.status === "RUNNING" && fourGpuTask.node_name === "node-a"
    && twoGpuTask.status === "RUNNING" && twoGpuTask.node_name === "node-b"
    && queuedTask.status === "QUEUED";
  const detail = createdTasks.map((task) => `${task.gpu_count} GPU：${STATUS_LABELS[task.status]}${task.node_name ? ` / ${task.node_name}` : ""}`).join("；");
  setDemoCard(0, passed ? "created" : "failed", passed ? "场景已准备" : "结果需检查", detail);
  showNotice(passed
    ? "三个任务已自动创建，右侧可查看各自详情。接下来完成 4-GPU 任务以验证排队恢复。"
    : `任务已创建，但状态与预期不完全一致：${detail}`, passed ? "success" : "error");
}

async function verifyIdempotency() {
  const [tasks, cluster] = await Promise.all([requestJson("/api/tasks"), requestJson("/api/cluster")]);
  if (tasks.some((task) => task.status === "QUEUED")) {
    throw new Error("幂等校验要求当前没有排队任务，请先处理 FIFO 队列。");
  }
  const freeGpuCount = cluster.nodes.reduce((total, node) => total + node.available_gpus, 0);
  if (freeGpuCount < 2) throw new Error("幂等校验需要至少 2 张空闲 GPU，请先完成或取消部分运行任务。");

  const runId = Date.now().toString(36);
  const createOneGpu = (suffix) => createTaskRequest("幂等-" + runId + "-" + suffix, 1);
  const completedTask = await createOneGpu("重复完成");
  const canceledTask = await createOneGpu("重复取消");
  if (completedTask.status !== "RUNNING" || canceledTask.status !== "RUNNING") {
    throw new Error("幂等校验任务未能同时运行；已创建任务会保留在右侧列表，请先整理集群资源。");
  }

  await requestJson(`/api/tasks/${encodeURIComponent(completedTask.id)}/complete`, { method: "POST" });
  const clusterAfterComplete = await requestJson("/api/cluster");
  const repeatedComplete = await requestJson(`/api/tasks/${encodeURIComponent(completedTask.id)}/complete`, { method: "POST" });
  const clusterAfterRepeatedComplete = await requestJson("/api/cluster");
  const completePassed = repeatedComplete.status === "COMPLETED"
    && clusterOccupancySignature(clusterAfterComplete) === clusterOccupancySignature(clusterAfterRepeatedComplete);

  await requestJson(`/api/tasks/${encodeURIComponent(canceledTask.id)}/cancel`, { method: "POST" });
  const clusterAfterCancel = await requestJson("/api/cluster");
  const repeatedCancel = await requestJson(`/api/tasks/${encodeURIComponent(canceledTask.id)}/cancel`, { method: "POST" });
  const clusterAfterRepeatedCancel = await requestJson("/api/cluster");
  const cancelPassed = repeatedCancel.status === "CANCELED"
    && clusterOccupancySignature(clusterAfterCancel) === clusterOccupancySignature(clusterAfterRepeatedCancel);

  const passed = completePassed && cancelPassed;
  const detail = `重复完成：${completePassed ? "资源未重复释放" : "检查失败"}；重复取消：${cancelPassed ? "资源未重复释放" : "检查失败"}`;
  setDemoCard(1, passed ? "created" : "failed", passed ? "校验通过" : "校验失败", detail);
  showNotice(detail, passed ? "success" : "error");
}

async function verifyErrorHandling() {
  const [invalidGpu, missingTask] = await Promise.all([
    requestExpectedStatus("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "验收-非法GPU", gpu_count: 0 }),
    }, 422),
    requestExpectedStatus("/api/tasks/not-found-demo-task/complete", { method: "POST" }, 404),
  ]);
  const detail = `非法 GPU 申请：HTTP ${invalidGpu.status}；不存在的任务：HTTP ${missingTask.status}`;
  const responseDetail = detail + "。返回信息：非法 GPU 申请 "
    + JSON.stringify(invalidGpu.payload.detail) + "；不存在的任务 " + JSON.stringify(missingTask.payload.detail);
  setDemoCard(2, "created", "校验通过", responseDetail);
  showNotice(responseDetail);
}

async function verifyCancelQueueRecovery() {
  await requireEmptyCluster("取消队首恢复调度演示");
  const runId = Date.now().toString(36);
  const fullNode = await createTaskRequest("取消队首-" + runId + "-占满node-a", 4);
  const queueHead = await createTaskRequest("取消队首-" + runId + "-队首4GPU", 4);
  const smallWaiter = await createTaskRequest("取消队首-" + runId + "-后续1GPU", 1);
  if (fullNode.status !== "RUNNING" || queueHead.status !== "QUEUED"
      || smallWaiter.status !== "QUEUED") {
    throw new Error("资源占用或初始排队状态与预期不同。任务保留在右侧列表，请检查集群后重试。");
  }

  await requestJson("/api/tasks/" + encodeURIComponent(queueHead.id) + "/cancel", { method: "POST" });
  const tasks = await requestJson("/api/tasks");
  const canceled = tasks.find((task) => task.id === queueHead.id);
  const resumed = tasks.find((task) => task.id === smallWaiter.id);
  const passed = canceled?.status === "CANCELED" && resumed?.status === "RUNNING" && resumed.node_name === "node-b";
  const detail = "取消队首 4-GPU：" + (canceled?.status || "未知") + "；后续 1-GPU：" + (resumed?.status || "未知")
    + (resumed?.node_name ? " / " + resumed.node_name : "");
  setDemoCard(3, passed ? "created" : "failed", passed ? "校验通过" : "校验失败", detail);
  showNotice(passed ? detail + "，取消后已重新调度。" : detail + "，结果与预期不符。", passed ? "success" : "error");
}

async function verifyFifoHeadOfLineBlocking() {
  await requireEmptyCluster("FIFO 队首阻塞演示");
  const runId = Date.now().toString(36);
  const largeTask = await createTaskRequest("FIFO-" + runId + "-node-a占用", 4);
  const smallNodeTask = await createTaskRequest("FIFO-" + runId + "-node-b占用", 2);
  const largeHead = await createTaskRequest("FIFO-" + runId + "-队首4GPU", 4);
  const smallWaiter = await createTaskRequest("FIFO-" + runId + "-后续1GPU", 1);
  if ([largeTask, smallNodeTask].some((task) => task.status !== "RUNNING")
      || [largeHead, smallWaiter].some((task) => task.status !== "QUEUED")) {
    throw new Error("FIFO 队列未按预期建立。任务保留在右侧列表，请检查集群后重试。");
  }

  await requestJson("/api/tasks/" + encodeURIComponent(smallNodeTask.id) + "/complete", { method: "POST" });
  const tasks = await requestJson("/api/tasks");
  const head = tasks.find((task) => task.id === largeHead.id);
  const waiter = tasks.find((task) => task.id === smallWaiter.id);
  const passed = head?.status === "QUEUED" && waiter?.status === "QUEUED";
  const detail = "释放 node-b 的 2 张 GPU 后，队首 4-GPU：" + (head?.status || "未知")
    + "；后续 1-GPU：" + (waiter?.status || "未知");
  setDemoCard(4, passed ? "created" : "failed", passed ? "校验通过" : "校验失败", detail);
  showNotice(passed ? detail + "，小任务按严格 FIFO 继续等待。" : detail + "，结果与预期不符。", passed ? "success" : "error");
}

async function verifyTimeoutRecovery(button) {
  await requireEmptyCluster("超时释放演示");
  const runId = Date.now().toString(36);
  const expiring = await createTaskRequest("超时-" + runId + "-3秒任务", 4, 3);
  const remainingCapacity = await createTaskRequest("超时-" + runId + "-node-b占用", 2, 120);
  const waiter = await createTaskRequest("超时-" + runId + "-等待任务", 1, 120);
  if (expiring.status !== "RUNNING" || remainingCapacity.status !== "RUNNING" || waiter.status !== "QUEUED") {
    throw new Error("超时演示初始状态与预期不符，已创建任务保留在右侧列表。");
  }

  const deadline = Date.now() + 15000;
  let expired;
  let resumed;
  while (Date.now() < deadline) {
    const tasks = await requestJson("/api/tasks");
    expired = tasks.find((task) => task.id === expiring.id);
    resumed = tasks.find((task) => task.id === waiter.id);
    if (expired?.status === "COMPLETED" && expired.end_reason === "TIME_LIMIT" && resumed?.status === "RUNNING") break;
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    setDemoCard(5, "running", "等待自动超时", "短任务剩余约 " + remaining + " 秒；到期后会检查排队任务是否启动。");
    button.textContent = "等待超时…";
    await new Promise((resolve) => window.setTimeout(resolve, 500));
  }
  const passed = expired?.status === "COMPLETED" && expired.end_reason === "TIME_LIMIT"
    && resumed?.status === "RUNNING" && resumed.node_name === "node-a";
  const detail = "短任务：" + (expired?.end_reason === "TIME_LIMIT" ? "超时完成" : expired?.status || "未完成")
    + "；等待任务：" + (resumed?.status || "未知") + (resumed?.node_name ? " / " + resumed.node_name : "");
  setDemoCard(5, passed ? "created" : "failed", passed ? "校验通过" : "校验失败", detail);
  showNotice(passed ? detail + "，超时后 GPU 已释放并自动调度。" : detail + "，未在预期时间内完成。", passed ? "success" : "error");
}

async function verifyConcurrentSubmission() {
  await requireEmptyCluster("并发提交演示");
  const runId = Date.now().toString(36);
  const submitted = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    createTaskRequest("并发-" + runId + "-" + (index + 1), 1, 120)));
  const [tasks, cluster] = await Promise.all([requestJson("/api/tasks"), requestJson("/api/cluster")]);
  const createdIds = new Set(submitted.map((task) => task.id));
  const createdTasks = tasks.filter((task) => createdIds.has(task.id));
  const running = createdTasks.filter((task) => task.status === "RUNNING");
  const queued = createdTasks.filter((task) => task.status === "QUEUED");
  const gpuOwners = cluster.nodes.flatMap((node) => node.gpus.map((gpu) => gpu.task_id).filter(Boolean));
  const ownerCounts = new Map();
  gpuOwners.forEach((id) => ownerCounts.set(id, (ownerCounts.get(id) || 0) + 1));
  const used = cluster.nodes.reduce((count, node) => count + node.used_gpus, 0);
  const assignmentsMatch = running.every((task) => task.gpu_ids.length === task.gpu_count)
    && running.every((task) => task.gpu_ids.length === 1)
    && running.every((task) => gpuOwners.filter((owner) => owner === task.id).length === 1);
  const passed = createdTasks.length === 8 && running.length === 6 && queued.length === 2
    && used === 6 && ownerCounts.size === 6 && [...ownerCounts.values()].every((count) => count === 1)
    && assignmentsMatch;
  const detail = "并发提交 " + createdTasks.length + " 个；运行 " + running.length + " 个；排队 " + queued.length
    + " 个；GPU 使用 " + used + "/6；重复占用 " + (ownerCounts.size === used ? "无" : "有");
  setDemoCard(6, passed ? "created" : "failed", passed ? "校验通过" : "校验失败", detail);
  showNotice(detail, passed ? "success" : "error");
}

async function verifyExpandedErrorCases() {
  const [tasks, cluster] = await Promise.all([requestJson("/api/tasks"), requestJson("/api/cluster")]);
  if (tasks.some((task) => task.status === "QUEUED")
      || cluster.nodes.reduce((count, node) => count + node.available_gpus, 0) < 2) {
    throw new Error("异常边界演示需要没有排队任务且至少有 2 张空闲 GPU。");
  }
  const tooManyGpus = await requestExpectedStatus("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "异常-单节点超限", gpu_count: 5 }),
  }, 422);
  const completedTask = await createTaskRequest("异常-已完成", 1);
  const canceledTask = await createTaskRequest("异常-已取消", 1);
  if (completedTask.status !== "RUNNING" || canceledTask.status !== "RUNNING") {
    throw new Error("无法准备终态冲突测试任务；已创建任务保留在右侧列表。");
  }
  await requestJson("/api/tasks/" + encodeURIComponent(completedTask.id) + "/complete", { method: "POST" });
  await requestJson("/api/tasks/" + encodeURIComponent(canceledTask.id) + "/cancel", { method: "POST" });
  const [cancelCompleted, completeCanceled] = await Promise.all([
    requestExpectedStatus("/api/tasks/" + encodeURIComponent(completedTask.id) + "/cancel", { method: "POST" }, 409),
    requestExpectedStatus("/api/tasks/" + encodeURIComponent(canceledTask.id) + "/complete", { method: "POST" }, 409),
  ]);
  const passed = tooManyGpus.status === 422 && cancelCompleted.status === 409 && completeCanceled.status === 409;
  const detail = "单节点申请 5 GPU：HTTP " + tooManyGpus.status + "；取消已完成任务：HTTP "
    + cancelCompleted.status + "；完成已取消任务：HTTP " + completeCanceled.status;
  setDemoCard(7, passed ? "created" : "failed", passed ? "校验通过" : "校验失败", detail);
  showNotice(detail, passed ? "success" : "error");
}

async function runDemoAction(button) {
  const action = button.dataset.demoAction;
  const index = Number(button.dataset.demoCard);
  const initialLabel = button.dataset.label;
  setDemoBusy(button, "执行中…");
  setDemoCard(index, "running", "执行中", "正在调用后端 API…");
  hideNotice();

  try {
    if (action === "prepare-flow") await prepareSchedulingFlow();
    if (action === "idempotency") await verifyIdempotency();
    if (action === "errors") await verifyErrorHandling();
    if (action === "cancel-queue") await verifyCancelQueueRecovery();
    if (action === "fifo-block") await verifyFifoHeadOfLineBlocking();
    if (action === "timeout") await verifyTimeoutRecovery(button);
    if (action === "concurrent") await verifyConcurrentSubmission();
    if (action === "error-boundaries") await verifyExpandedErrorCases();
    await refreshData();
  } catch (error) {
    setDemoCard(index, "failed", "未完成", error.message);
    showNotice(error.message || "验收演示执行失败。", "error");
    await refreshData();
  } finally {
    demoBusy = false;
    tasksElement.inert = false;
    submitButton.disabled = false;
    demoActionButtons.forEach((actionButton) => { actionButton.disabled = false; });
    button.textContent = initialLabel;
  }
}

function showNotice(message, kind = "success") {
  noticeElement.textContent = message;
  noticeElement.dataset.kind = kind;
  noticeElement.hidden = false;
}

function hideNotice() {
  noticeElement.hidden = true;
  noticeElement.textContent = "";
}

function formatTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "时间未知"
    : new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(date);
}

function formatDuration(seconds) {
  if (seconds === null || seconds === undefined) return "排队中，获得资源后开始计时";
  const safeSeconds = Math.max(0, Number(seconds));
  const minutes = Math.floor(safeSeconds / 60);
  const remainder = safeSeconds % 60;
  return minutes > 0 ? `${minutes} 分 ${remainder} 秒` : `${remainder} 秒`;
}

function renderNodes(nodes, tasks) {
  const taskNames = new Map(tasks.map((task) => [task.id, task.name]));
  const total = nodes.reduce((sum, node) => sum + node.total_gpus, 0);
  const used = nodes.reduce((sum, node) => sum + node.used_gpus, 0);
  clusterSummaryElement.textContent = `${used} / ${total} 张 GPU 使用中`;

  nodesElement.innerHTML = nodes.map((node) => {
    const chips = node.gpus.map((gpu) => {
      const isUsed = gpu.task_id !== null;
      const owner = isUsed ? taskNames.get(gpu.task_id) || "任务运行中" : "空闲";
      return `<div class="gpu-chip${isUsed ? " is-used" : ""}" title="${escapeHtml(owner)}">
        <span class="gpu-label">GPU ${gpu.id}</span>
        <span class="gpu-owner">${escapeHtml(owner)}</span>
      </div>`;
    }).join("");

    return `<article class="node-card">
      <div class="node-heading">
        <span class="node-name">${escapeHtml(node.name)}</span>
        <span class="node-usage">${node.used_gpus} / ${node.total_gpus} 使用中</span>
      </div>
      <div class="gpu-grid" data-count="${node.total_gpus}">${chips}</div>
      <div class="legend"><span><i></i>空闲</span><span><i class="used-key"></i>已分配</span></div>
    </article>`;
  }).join("");
}

function renderTasks(tasks) {
  taskCountElement.textContent = `${tasks.length} 个任务`;
  if (tasks.length === 0) {
    tasksElement.innerHTML = '<div class="empty-state">还没有任务，提交一个任务开始体验。</div>';
    return;
  }

  tasksElement.innerHTML = tasks.map((task) => {
    const endReasonLabel = {
      TIME_LIMIT: "达到最长时长，已自动完成",
      MANUAL_COMPLETION: "手动完成",
      USER_CANCELLATION: "用户取消",
    }[task.end_reason];
    const placement = task.node_name
      ? `${escapeHtml(task.node_name)} · GPU ${task.gpu_ids.map(escapeHtml).join(", ")}`
      : "尚未分配（FIFO 队列）";
    const runtimeInfo = task.status === "RUNNING"
      ? `运行中 · 剩余 ${formatDuration(task.remaining_seconds)}`
      : task.status === "QUEUED" ? "排队中 · 获得 GPU 后开始计时" : (endReasonLabel || "已结束");
    let actions = "";
    if (task.status === "RUNNING") {
      actions = `<button class="action-button" type="button" data-action="complete" data-task-id="${escapeHtml(task.id)}">完成</button>
        <button class="action-button danger" type="button" data-action="cancel" data-task-id="${escapeHtml(task.id)}">取消</button>`;
    } else if (task.status === "QUEUED") {
      actions = `<button class="action-button danger" type="button" data-action="cancel" data-task-id="${escapeHtml(task.id)}">取消排队</button>`;
    }

    return `<article class="task-row">
      <div class="task-main">
        <p class="task-name" title="${escapeHtml(task.name)}">${escapeHtml(task.name)}</p>
        <span class="task-id">任务 ID：${escapeHtml(task.id)}</span>
      </div>
      <span class="status-tag" data-status="${escapeHtml(task.status)}">${STATUS_LABELS[task.status] || escapeHtml(task.status)}</span>
      <span class="task-gpus">${task.gpu_count} 张 GPU</span>
      <span class="task-actions">${actions}</span>
      <div class="task-details">
        <span><b>创建时间</b>${formatTime(task.created_at)}</span>
        <span><b>开始时间</b>${task.started_at ? formatTime(task.started_at) : "尚未开始"}</span>
        <span><b>运行位置</b>${placement}</span>
        <span><b>时长 / 执行情况</b>最长 ${formatDuration(task.runtime_limit_seconds)} · ${runtimeInfo}</span>
      </div>
    </article>`;
  }).join("");
}

async function refreshData() {
  if (isRefreshing) return;
  isRefreshing = true;
  try {
    const [tasks, cluster, runtimeSettings] = await Promise.all([
      requestJson("/api/tasks"),
      requestJson("/api/cluster"),
      requestJson("/api/settings/runtime"),
    ]);
    if (!runtimeSettingsLoaded || document.activeElement !== defaultRuntimeInput) {
      defaultRuntimeInput.value = runtimeSettings.default_runtime_seconds;
      runtimeSettingsLoaded = true;
    }
    renderTasks(tasks);
    renderNodes(cluster.nodes, tasks);
  } catch (error) {
    nodesElement.innerHTML = '<div class="empty-state">暂时无法读取节点资源。</div>';
    tasksElement.innerHTML = '<div class="empty-state">暂时无法读取任务列表。</div>';
    showNotice(error.message || "连接后端失败，请稍后重试。", "error");
  } finally {
    isRefreshing = false;
  }
}

taskForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  hideNotice();
  submitButton.disabled = true;

  const formData = new FormData(taskForm);
  const taskRuntimeValue = formData.get("runtime_limit_seconds");
  try {
    const task = await requestJson("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: formData.get("name"),
        gpu_count: Number(formData.get("gpu_count")),
        runtime_limit_seconds: taskRuntimeValue ? Number(taskRuntimeValue) : null,
      }),
    });
    taskForm.reset();
    showNotice(task.status === "QUEUED" ? "任务已提交，当前资源不足，已进入 FIFO 队列。" : "任务已提交并分配 GPU，进入运行状态。");
    await refreshData();
  } catch (error) {
    showNotice(error.message || "任务提交失败，请检查输入后重试。", "error");
  } finally {
    submitButton.disabled = false;
  }
});

saveDefaultRuntimeButton.addEventListener("click", async () => {
  const seconds = Number(defaultRuntimeInput.value);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
    showNotice("默认时长必须是 1 到 86400 之间的整数秒。", "error");
    return;
  }

  saveDefaultRuntimeButton.disabled = true;
  hideNotice();
  try {
    const settings = await requestJson("/api/settings/runtime", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_runtime_seconds: seconds }),
    });
    defaultRuntimeInput.value = settings.default_runtime_seconds;
    showNotice(`新任务的默认最长时长已设置为 ${settings.default_runtime_seconds} 秒。`);
  } catch (error) {
    showNotice(error.message || "保存默认时长失败。", "error");
  } finally {
    saveDefaultRuntimeButton.disabled = false;
  }
});

tasksElement.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;

  const action = button.dataset.action;
  const taskId = button.dataset.taskId;
  const actionLabel = action === "complete" ? "完成" : "取消";
  button.disabled = true;
  hideNotice();

  try {
    const task = await requestJson(`/api/tasks/${encodeURIComponent(taskId)}/${action}`, { method: "POST" });
    showNotice(action === "complete" ? "任务已完成，GPU 资源已释放。" : `任务已取消，当前状态：${STATUS_LABELS[task.status] || task.status}。`);
    await refreshData();
  } catch (error) {
    showNotice(error.message || `任务${actionLabel}失败。`, "error");
  } finally {
    button.disabled = false;
  }
});

resetResourcesButton.addEventListener("click", async () => {
  if (demoBusy || resetInProgress) return;
  resetInProgress = true;
  resetResourcesButton.disabled = true;
  resetResourcesButton.textContent = "正在检查…";
  submitButton.disabled = true;
  tasksElement.inert = true;
  demoActionButtons.forEach((button) => { button.disabled = true; });
  hideNotice();

  try {
    const tasks = await requestJson("/api/tasks");
    const activeTasks = tasks.filter((task) => task.status === "RUNNING" || task.status === "QUEUED");
    if (activeTasks.length === 0) {
      showNotice("当前没有运行中或排队中的任务，集群资源已空闲。");
      return;
    }

    const confirmed = window.confirm(
      "即将取消 " + activeTasks.length + " 个运行中或排队中的任务并释放 GPU。已完成和已取消的历史任务会保留。是否继续？",
    );
    if (!confirmed) return;

    resetResourcesButton.textContent = "正在释放…";

    let canceledCount = 0;
    for (const task of activeTasks) {
      try {
        const canceled = await requestJson("/api/tasks/" + encodeURIComponent(task.id) + "/cancel", { method: "POST" });
        if (canceled.status === "CANCELED") canceledCount += 1;
      } catch (error) {
        const latestTasks = await requestJson("/api/tasks");
        const latestTask = latestTasks.find((item) => item.id === task.id);
        if (latestTask?.status === "RUNNING" || latestTask?.status === "QUEUED") throw error;
      }
    }

    showNotice("已取消 " + canceledCount + " 个任务并释放 GPU；历史任务记录保留。");
    await refreshData();
  } catch (error) {
    showNotice(error.message || "重置集群资源失败，请重试。", "error");
    await refreshData();
  } finally {
    resetInProgress = false;
    resetResourcesButton.disabled = false;
    resetResourcesButton.textContent = "重置资源";
    submitButton.disabled = demoBusy;
    tasksElement.inert = false;
    demoActionButtons.forEach((button) => { button.disabled = demoBusy; });
  }
});

document.querySelector(".demo-steps").addEventListener("click", (event) => {
  const toggle = event.target.closest(".step-toggle");
  if (!toggle) return;
  const details = document.getElementById(toggle.getAttribute("aria-controls"));
  const isExpanded = toggle.getAttribute("aria-expanded") === "true";
  toggle.setAttribute("aria-expanded", String(!isExpanded));
  details.hidden = isExpanded;
});

demoActionButtons.forEach((button) => {
  button.addEventListener("click", () => {
    if (!demoBusy) runDemoAction(button);
  });
});

async function poll() {
  await refreshData();
  window.setTimeout(poll, 5000);
}

poll();
