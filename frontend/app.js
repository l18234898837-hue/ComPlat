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
const demoStepButtons = [...document.querySelectorAll("[data-demo-step]")];

const STATUS_LABELS = {
  QUEUED: "排队中",
  RUNNING: "运行中",
  COMPLETED: "已完成",
  CANCELED: "已取消",
};

let isRefreshing = false;
let runtimeSettingsLoaded = false;
const demoScenarios = [
  { name: "验收演示-4GPU分配", gpu_count: 4 },
  { name: "验收演示-2GPU分配", gpu_count: 2 },
  { name: "验收演示-资源排队", gpu_count: 1 },
  { name: "验收演示-完成后调度", gpu_count: 1 },
  { name: "验收演示-幂等操作", gpu_count: 1 },
];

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

function setDemoCard(index, state, label, detail) {
  const card = document.querySelector(`[data-demo-card="${index}"]`);
  card.dataset.state = state;
  card.querySelector(".step-state").textContent = label;
  if (detail) card.querySelector(".step-copy small").textContent = detail;
}

async function createDemoTask(index, button) {
  const scenario = demoScenarios[index];
  button.disabled = true;
  button.textContent = "创建中…";
  setDemoCard(index, "running", "创建中", "正在通过任务 API 创建单个任务…");
  hideNotice();

  try {
    const task = await requestJson("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(scenario),
    });
    const placement = task.node_name
      ? `分配到 ${task.node_name} / GPU ${task.gpu_ids.join(", ")}`
      : "当前资源不足，已进入 FIFO 队列";
    const result = `任务 ${task.id.slice(0, 8)} · ${STATUS_LABELS[task.status] || task.status} · ${placement}`;
    setDemoCard(index, "created", "已创建", result);
    button.textContent = "再创建一个";
    showNotice(`${result}。完整执行详情已显示在右侧任务列表。`);
    await refreshData();
  } catch (error) {
    setDemoCard(index, "failed", "创建失败", error.message);
    button.textContent = "重试创建";
    showNotice(error.message || "演示任务创建失败。", "error");
  } finally {
    button.disabled = false;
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

demoStepButtons.forEach((button) => {
  button.addEventListener("click", () => createDemoTask(Number(button.dataset.demoStep), button));
});

async function poll() {
  await refreshData();
  window.setTimeout(poll, 5000);
}

poll();
