const statusElement = document.querySelector("#api-status");
const noticeElement = document.querySelector("#notice");
const nodesElement = document.querySelector("#nodes");
const tasksElement = document.querySelector("#tasks");
const clusterSummaryElement = document.querySelector("#cluster-summary");
const taskCountElement = document.querySelector("#task-count");
const taskForm = document.querySelector("#task-form");
const submitButton = document.querySelector("#submit-button");

const STATUS_LABELS = {
  QUEUED: "排队中",
  RUNNING: "运行中",
  COMPLETED: "已完成",
  CANCELED: "已取消",
};

let isRefreshing = false;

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
    const placement = task.node_name
      ? `<strong>${escapeHtml(task.node_name)}</strong><small>GPU ${task.gpu_ids.map(escapeHtml).join(", ")}</small>`
      : '<strong>等待资源</strong><small>FIFO 队列中</small>';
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
    const [tasks, cluster] = await Promise.all([
      requestJson("/api/tasks"),
      requestJson("/api/cluster"),
    ]);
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
  try {
    const task = await requestJson("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: formData.get("name"),
        gpu_count: Number(formData.get("gpu_count")),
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

async function poll() {
  await refreshData();
  window.setTimeout(poll, 5000);
}

poll();
