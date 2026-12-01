const statusElement = document.querySelector("#api-status");
const noticeElement = document.querySelector("#notice");
const nodesElement = document.querySelector("#nodes");
const tasksElement = document.querySelector("#tasks");
const clusterSummaryElement = document.querySelector("#cluster-summary");
const taskCountElement = document.querySelector("#task-count");
const taskForm = document.querySelector("#task-form");
const submitButton = document.querySelector("#submit-button");
const defaultRuntimeInput = document.querySelector("#default-runtime-seconds");
const saveDefaultRuntimeButton = document.querySelector("#save-default-runtime");
const runNextButton = document.querySelector("#run-next");
const runAllButton = document.querySelector("#run-all");
const demoStepButtons = [...document.querySelectorAll("[data-demo-step]")];

const STATUS_LABELS = {
  QUEUED: "排队中",
  RUNNING: "运行中",
  COMPLETED: "已完成",
  CANCELED: "已取消",
};

let isRefreshing = false;
let runtimeSettingsLoaded = false;
const demoState = { completedSteps: 0, busy: false, failed: false, tasks: {} };

class DemoDeclinedError extends Error {}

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
  return payload;
}

function assertDemo(condition, message) {
  if (!condition) throw new Error(message);
}

function setDemoCard(index, state, label, detail) {
  const card = document.querySelector(`[data-demo-card="${index}"]`);
  card.dataset.state = state;
  card.querySelector(".step-state").textContent = label;
  if (detail) card.querySelector(".step-copy small").textContent = detail;
  const button = card.querySelector(".step-button");
  if (state === "passed") button.textContent = "完成";
  if (state === "failed") button.textContent = "失败";
}

function updateDemoControls() {
  const allDone = demoState.completedSteps === demoStepButtons.length;
  runNextButton.disabled = demoState.busy || demoState.failed || allDone;
  runNextButton.textContent = allDone ? "演示已完成" : "运行下一步";
  runAllButton.disabled = demoState.busy || demoState.failed || allDone;
  submitButton.disabled = demoState.busy;
  tasksElement.inert = demoState.busy;
  demoStepButtons.forEach((button, index) => {
    button.disabled = demoState.busy || demoState.failed || index !== demoState.completedSteps || allDone;
  });
}

async function executeDemoScenario(index) {
  if (index === 0) {
    const existingTasks = await requestJson("/api/tasks");
    let clearedTasks = 0;
    if (existingTasks.length > 0) {
      const confirmed = window.confirm(
        `当前有 ${existingTasks.length} 个任务。继续演示会清空全部模拟任务，包括运行中任务和历史任务，且无法恢复。是否清空并继续？`,
      );
      if (!confirmed) throw new DemoDeclinedError("已取消演示，现有任务未更改。");
      const reset = await requestJson("/api/demo/reset", { method: "POST" });
      clearedTasks = reset.cleared_tasks;
    }
    const task = await requestJson("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "演示任务-4GPU", gpu_count: 4 }),
    });
    assertDemo(task.status === "RUNNING" && task.node_name === "node-a", "4-GPU 任务没有按预期运行在 node-a。");
    demoState.tasks.fourGpu = task;
    const cleanupMessage = clearedTasks ? `已清空 ${clearedTasks} 个旧任务；` : "";
    return `${cleanupMessage}已分配到 ${task.node_name} / GPU ${task.gpu_ids.join(", ")}`;
  }

  if (index === 1) {
    const task = await requestJson("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "演示任务-2GPU", gpu_count: 2 }),
    });
    assertDemo(task.status === "RUNNING" && task.node_name === "node-b", "2-GPU 任务没有按预期运行在 node-b。");
    demoState.tasks.twoGpu = task;
    return `已分配到 ${task.node_name} / GPU ${task.gpu_ids.join(", ")}`;
  }

  if (index === 2) {
    const task = await requestJson("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "演示任务-排队", gpu_count: 1 }),
    });
    assertDemo(task.status === "QUEUED", "1-GPU 任务未进入等待队列。");
    demoState.tasks.queued = task;
    return "集群资源已满，任务状态为 QUEUED";
  }

  if (index === 3) {
    const completed = await requestJson(`/api/tasks/${encodeURIComponent(demoState.tasks.fourGpu.id)}/complete`, { method: "POST" });
    const tasks = await requestJson("/api/tasks");
    const queued = tasks.find((task) => task.id === demoState.tasks.queued.id);
    assertDemo(completed.status === "COMPLETED", "第一个任务没有进入 COMPLETED。");
    assertDemo(queued && queued.status === "RUNNING" && queued.node_name === "node-a", "释放资源后，等待任务没有自动运行在 node-a。");
    return "首个任务已完成，排队任务自动获得 node-a 的 GPU";
  }

  const firstTaskId = demoState.tasks.fourGpu.id;
  const clusterBeforeRepeat = await requestJson("/api/cluster");
  const repeatedComplete = await requestJson(`/api/tasks/${encodeURIComponent(firstTaskId)}/complete`, { method: "POST" });
  const clusterAfterRepeat = await requestJson("/api/cluster");
  assertDemo(repeatedComplete.status === "COMPLETED", "重复完成操作未返回原终态。");
  assertDemo(JSON.stringify(clusterBeforeRepeat) === JSON.stringify(clusterAfterRepeat), "重复完成操作改变了 GPU 占用。");

  const cancelTask = await requestJson("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "演示任务-重复取消", gpu_count: 1 }),
  });
  assertDemo(cancelTask.status === "RUNNING", "取消幂等性验证任务未能运行。");
  const firstCancel = await requestJson(`/api/tasks/${encodeURIComponent(cancelTask.id)}/cancel`, { method: "POST" });
  const clusterAfterCancel = await requestJson("/api/cluster");
  const repeatedCancel = await requestJson(`/api/tasks/${encodeURIComponent(cancelTask.id)}/cancel`, { method: "POST" });
  const clusterAfterRepeatedCancel = await requestJson("/api/cluster");
  assertDemo(firstCancel.status === "CANCELED" && repeatedCancel.status === "CANCELED", "重复取消操作未保持 CANCELED 状态。");
  assertDemo(JSON.stringify(clusterAfterCancel) === JSON.stringify(clusterAfterRepeatedCancel), "重复取消操作重复释放了 GPU。");

  await requestExpectedStatus("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "演示任务-非法GPU", gpu_count: 0 }),
  }, 422);
  await requestExpectedStatus("/api/tasks/unknown-demo-task/complete", { method: "POST" }, 404);
  return "重复完成/取消未改变资源；非法申请返回 422，未知任务返回 404";
}

async function runDemoStep(index) {
  if (demoState.busy || demoState.failed || index !== demoState.completedSteps) return false;
  demoState.busy = true;
  setDemoCard(index, "running", "执行中", "正在调用后端 API 并核验结果…");
  hideNotice();
  updateDemoControls();

  try {
    const result = await executeDemoScenario(index);
    setDemoCard(index, "passed", "通过", result);
    demoState.completedSteps += 1;
    showNotice(`场景 ${index + 1} 已通过：${result}`);
    await refreshData();
    return true;
  } catch (error) {
    if (error instanceof DemoDeclinedError) {
      setDemoCard(index, "", "待运行", error.message);
      showNotice(error.message);
      return false;
    }
    demoState.failed = true;
    setDemoCard(index, "failed", "未通过", error.message);
    showNotice(`${error.message} 演示已停止；请重启后端并刷新页面重新开始。`, "error");
    return false;
  } finally {
    demoState.busy = false;
    updateDemoControls();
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
    : new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date);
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
    const runtimeInfo = task.status === "RUNNING"
      ? `<small class="task-runtime">最长 ${formatDuration(task.runtime_limit_seconds)} · 剩余 ${formatDuration(task.remaining_seconds)}</small>`
      : endReasonLabel ? `<small class="task-runtime">${endReasonLabel}</small>` : "";
    const placement = task.node_name
      ? `<strong>${escapeHtml(task.node_name)}</strong><small>GPU ${task.gpu_ids.map(escapeHtml).join(", ")}</small>${runtimeInfo}`
      : `<strong>等待资源</strong><small>FIFO 队列中</small>${runtimeInfo}`;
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
        <span class="task-id">${escapeHtml(task.id.slice(0, 8))} · ${formatTime(task.created_at)}</span>
        <span class="status-tag" data-status="${escapeHtml(task.status)}">${STATUS_LABELS[task.status] || escapeHtml(task.status)}</span>
      </div>
      <span class="task-gpus">${task.gpu_count} 张 GPU</span>
      <span class="task-location">${placement}</span>
      <span class="task-actions">${actions}</span>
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
    statusElement.dataset.state = "connected";
    statusElement.textContent = "后端服务已连接";
  } catch (error) {
    statusElement.dataset.state = "error";
    statusElement.textContent = "无法获取最新数据";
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

runNextButton.addEventListener("click", () => runDemoStep(demoState.completedSteps));

runAllButton.addEventListener("click", async () => {
  if (demoState.busy || demoState.failed) return;
  while (demoState.completedSteps < demoStepButtons.length && !demoState.failed) {
    const passed = await runDemoStep(demoState.completedSteps);
    if (!passed) break;
  }
  if (demoState.completedSteps === demoStepButtons.length && !demoState.failed) {
    showNotice("五个验收场景全部通过。演示任务保留在任务列表中，可逐项查看结果。");
  }
});

demoStepButtons.forEach((button) => {
  button.addEventListener("click", () => runDemoStep(Number(button.dataset.demoStep)));
});

updateDemoControls();

async function poll() {
  await refreshData();
  window.setTimeout(poll, 5000);
}

poll();
