import * as utils from "./utils.js";
import { createIcon } from "./icons.js";
import state from "./state.js";

let rootEl = null;

// Component-local state that survives rebuilds, keyed by task/timeslot id.
const collapsedByTaskId = new Map();
const editingTaskIds = new Set();
const timeslotEdits = new Map();
const mountedTaskIds = new Set();
const taskElsById = new Map();
const timeslotElsById = new Map();

// Set when an edit opens during a click dispatch: the same bubbling click
// must not cancel the edit it just opened, but other open editors still
// cancel (per-id exemption, not a global skip).
let newlyOpenedEdit = null;
let pendingFocus = null;

// Nodes filled in during renderAll that renderTick is allowed to touch.
const registry = {
  timeslots: [],
  taskDurations: [],
  totalWrapper: null,
  totalClock: null,
};

function text(value) {
  return value == null ? "" : value;
}

// Root

export function createRoot() {
  const root = document.createElement("div");
  root.id = "time-tracker";
  root.classList.add("loaded");
  return root;
}

export function init(root) {
  rootEl = root;

  root.addEventListener("dragover", onRootDragOver);
  root.addEventListener("dragleave", onRootDragLeave);
  root.addEventListener("drop", onRootDrop);

  document.addEventListener("click", onDocumentClick);
  document.addEventListener("keyup", onDocumentKeyup);
}

// Central outside-click cancel

function onDocumentClick(ev) {
  // Consume the exemption before any defensive early-return so it can never
  // leak to a later dispatch (unreachable today, bulletproof regardless).
  let exemptTaskId = null;
  let exemptTimeslotId = null;
  if (newlyOpenedEdit != null) {
    if (newlyOpenedEdit.kind === "task") {
      exemptTaskId = String(newlyOpenedEdit.id);
    } else {
      exemptTimeslotId = String(newlyOpenedEdit.id);
    }
    newlyOpenedEdit = null;
  }

  const target = ev.target;
  if (target == null || target.parentNode == null) {
    return;
  }

  // An edit opened during this same click dispatch keeps its own editor open,
  // but other open editors still cancel (outside-click semantics).

  // Compare ids, not element identity: a click handler may have rebuilt the
  // DOM already, in which case the event path still points at the old nodes.
  let changed = false;
  const clickedTaskEl = target instanceof Element ? target.closest(".task") : null;
  const clickedTaskId = clickedTaskEl != null ? clickedTaskEl.dataset.taskId : null;
  for (const id of Array.from(editingTaskIds)) {
    if (clickedTaskId !== String(id) && exemptTaskId !== String(id)) {
      editingTaskIds.delete(id);
      changed = true;
    }
  }

  const clickedTimeslotEl = target instanceof Element ? target.closest(".timeslot") : null;
  const clickedTimeslotId = clickedTimeslotEl != null ? clickedTimeslotEl.dataset.timeslotId : null;
  for (const id of Array.from(timeslotEdits.keys())) {
    if (clickedTimeslotId !== String(id) && exemptTimeslotId !== String(id)) {
      timeslotEdits.delete(id);
      changed = true;
    }
  }

  if (changed) {
    renderAll();
  }
}

function onDocumentKeyup(ev) {
  if (ev.key !== "Escape") {
    return;
  }
  const confirmation = state.getConfirmation();
  if (confirmation.ok) {
    utils.runIfFn(confirmation.cancel);
    utils.runIfFn(confirmation.always);
  }
}

// App-level (background) drag & drop

function hasTimeslotPayload(ev) {
  const types = ev.dataTransfer != null ? Array.from(ev.dataTransfer.types) : [];
  return types.some(type => String(type).toLowerCase() === "timeslotid");
}

function onRootDragOver(ev) {
  // The background does not accept timeslot drags: no preventDefault, so the
  // browser shows the "not allowed" cursor and no drop can happen on the root.
  if (hasTimeslotPayload(ev)) {
    return;
  }
  ev.preventDefault();
  rootEl.classList.add("dropzone");
}

function onRootDragLeave(ev) {
  ev.preventDefault();
  rootEl.classList.remove("dropzone");
}

function onRootDrop(ev) {
  ev.preventDefault();
  rootEl.classList.remove("dropzone");
  const timeslotId = ev.dataTransfer.getData("timeslotId");
  if (timeslotId || hasTimeslotPayload(ev)) {
    return;
  }
  state.onDropApp({ taskId: ev.dataTransfer.getData("taskId"), timeslotId });
}

// Full rebuild

// Forget component-local state of tasks/timeslots that no longer exist.
function pruneLocalState() {
  for (const id of mountedTaskIds) {
    if (!taskElsById.has(id)) {
      mountedTaskIds.delete(id);
    }
  }
  for (const id of editingTaskIds) {
    if (!taskElsById.has(id)) {
      editingTaskIds.delete(id);
    }
  }
  for (const id of collapsedByTaskId.keys()) {
    if (!taskElsById.has(id)) {
      collapsedByTaskId.delete(id);
    }
  }
  for (const id of timeslotEdits.keys()) {
    if (!timeslotElsById.has(id)) {
      timeslotEdits.delete(id);
    }
  }
}

export function renderAll() {
  if (rootEl == null) {
    return;
  }

  const prevActive = document.activeElement;
  const prevNewTaskInput = rootEl.querySelector(".new-task");
  const newTaskValue = prevNewTaskInput != null ? prevNewTaskInput.value : "";

  registry.timeslots.length = 0;
  registry.taskDurations.length = 0;
  registry.totalWrapper = null;
  registry.totalClock = null;
  taskElsById.clear();
  timeslotElsById.clear();

  const mainTasks = state.getMainTasks();
  const fragment = document.createDocumentFragment();
  const main = document.createElement("main");
  main.appendChild(buildTopBar(mainTasks));
  for (const task of mainTasks) {
    main.appendChild(buildTask(task));
  }
  fragment.appendChild(main);

  const confirmation = state.getConfirmation();
  let dialog = null;
  if (confirmation.ok) {
    dialog = buildConfirmDialog(confirmation);
    fragment.appendChild(dialog);
  }

  rootEl.replaceChildren(fragment);

  pruneLocalState();

  const newTaskInput = rootEl.querySelector(".new-task");
  if (newTaskInput != null) {
    newTaskInput.value = newTaskValue;
  }

  let focusTarget = null;
  if (pendingFocus != null) {
    focusTarget = resolveFocusTarget(pendingFocus);
    pendingFocus = null;
  }
  if (focusTarget == null && prevActive instanceof HTMLElement) {
    if (prevActive.classList.contains("new-task")) {
      focusTarget = newTaskInput;
    } else if (prevActive.classList.contains("remove-all")) {
      // The remove-all button is rebuilt by this render; keep it focused so
      // its :focus state (and the hover-revealed label) survives, like the
      // Vue original whose button element was never replaced.
      focusTarget = rootEl.querySelector(".remove-all");
    } else if (prevActive.classList.contains("edit") && prevActive.dataset.taskId != null) {
      focusTarget = resolveFocusTarget({ taskId: prevActive.dataset.taskId });
    } else if (prevActive.classList.contains("edit-time") && prevActive.dataset.timeslotId != null) {
      focusTarget = resolveFocusTarget({
        timeslotId: prevActive.dataset.timeslotId,
        field: prevActive.dataset.field,
      });
    }
  }
  if (focusTarget != null) {
    focusTarget.focus();
  }

  if (dialog != null) {
    positionDialog(dialog, confirmation);
  }
}

function resolveFocusTarget(request) {
  if (request.taskId != null) {
    return rootEl.querySelector(`input.task-name.edit[data-task-id="${request.taskId}"]`);
  }
  if (request.timeslotId != null && request.field != null) {
    return rootEl.querySelector(
      `input.edit-time[data-timeslot-id="${request.timeslotId}"][data-field="${request.field}"]`
    );
  }
  return null;
}

// Top bar

function buildTopBar(mainTasks) {
  const container = document.createElement("div");
  container.className = "top-container";

  const left = document.createElement("div");
  left.className = "left";
  if (mainTasks.length > 0) {
    const removeAll = document.createElement("button");
    removeAll.type = "button";
    removeAll.className = "remove-all";
    removeAll.appendChild(createIcon("fa-trash-alt-regular"));
    const label = document.createElement("span");
    label.className = "text";
    label.textContent = "remove all";
    removeAll.appendChild(label);
    left.appendChild(removeAll);
  }

  const center = document.createElement("div");
  center.className = "center";
  const newTask = document.createElement("input");
  newTask.className = "new-task";
  newTask.type = "text";
  newTask.placeholder = "New task";
  center.appendChild(newTask);

  const right = document.createElement("div");
  right.className = "right";
  const totalWrapper = document.createElement("div");
  totalWrapper.className = "total-duration";
  totalWrapper.appendChild(createIcon("fa-clock"));
  const totalClock = document.createElement("span");
  totalClock.className = "clock";
  const totalDuration = state.getTotalDuration();
  totalClock.textContent = utils.formatDuration(totalDuration, { showSeconds: Math.abs(totalDuration) < 60 });
  totalWrapper.appendChild(totalClock);
  if (Math.abs(totalDuration) > 0) {
    totalWrapper.classList.add("visible");
  }
  right.appendChild(totalWrapper);
  registry.totalWrapper = totalWrapper;
  registry.totalClock = totalClock;

  container.appendChild(left);
  container.appendChild(center);
  container.appendChild(right);
  return container;
}

// Tasks

function buildTask(task) {
  const taskId = task.id;
  const el = document.createElement("div");
  el.className = "task";
  if (task.isActive) {
    el.classList.add("active");
  }
  if (task.isActiveAncestor) {
    el.classList.add("active-ancestor");
  }
  if (task.parentId != null) {
    el.classList.add("subtask");
  }
  const collapsed = collapsedByTaskId.get(taskId) === true;
  if (collapsed) {
    el.classList.add("collapsed");
  }
  el.dataset.taskId = String(taskId);
  taskElsById.set(taskId, el);

  // A task that mounts with an empty name opens its name editor (like the
  // focus directive on the template input did on mount).
  if (!mountedTaskIds.has(taskId)) {
    mountedTaskIds.add(taskId);
    if (!task.name) {
      editingTaskIds.add(taskId);
      pendingFocus = { taskId };
    }
  }

  el.addEventListener("dragstart", ev => onTaskDragStart(ev, el, taskId));
  el.addEventListener("dragend", ev => onTaskDragEnd(ev, el));
  el.addEventListener("dragover", ev => onTaskDragOver(ev, el));
  el.addEventListener("dragleave", ev => onTaskDragLeave(ev, el));
  el.addEventListener("drop", ev => onTaskDrop(ev, el, taskId));

  el.appendChild(buildTaskHead(task, collapsed));

  if (task.timeslots.length || task.subTasks.length) {
    const body = document.createElement("div");
    body.className = "task-body";

    if (task.timeslots.length) {
      const timeslots = document.createElement("div");
      timeslots.className = "timeslots";
      for (const timeslot of task.timeslots) {
        timeslots.appendChild(buildTimeslot(timeslot));
      }
      body.appendChild(timeslots);
    }

    if (task.subTasks.length) {
      const subtasks = document.createElement("div");
      subtasks.className = "subtasks";
      for (const subTask of task.subTasks) {
        subtasks.appendChild(buildTask(subTask));
      }
      body.appendChild(subtasks);
    }

    el.appendChild(body);
  }

  return el;
}

function buildTaskHead(task, collapsed) {
  const head = document.createElement("div");
  head.className = "task-head";
  head.setAttribute("draggable", "true");

  const left = document.createElement("div");
  left.className = "left";
  if (!task.isActive) {
    left.appendChild(createButton("Start", "fa-play", () => state.startTask(task.id)));
  } else {
    left.appendChild(createButton("Stop", "fa-stop", () => state.stopTask(task.id)));
  }

  const addSubtask = createButton("Add subtask", "fa-plus-circle", () => addSubTask(task.id));
  addSubtask.classList.add("add-subtask");
  left.appendChild(addSubtask);

  if (task.timeslots.length || task.subTasks.length) {
    const toggleCollapse = createButton(
      collapsed ? "Expand" : "Collapse",
      collapsed ? "fa-caret-down" : "fa-caret-up",
      () => toggleTaskCollapse(task.id)
    );
    toggleCollapse.classList.add("toggle-collapse");
    left.appendChild(toggleCollapse);
  }

  left.appendChild(
    createButton("Remove", "fa-trash-alt-solid", ev =>
      state.removeTaskConfirmation({ taskId: task.id, posY: ev.clientY })
    )
  );
  head.appendChild(left);

  const center = document.createElement("div");
  center.className = "center";
  if (editingTaskIds.has(task.id)) {
    const input = document.createElement("input");
    input.type = "text";
    input.className = "task-name edit";
    input.placeholder = "Task name";
    input.dataset.taskId = String(task.id);
    input.value = text(task.name);
    input.addEventListener("input", () => {
      task._source.name = input.value;
      state.markDirty();
    });
    input.addEventListener("keyup", ev => {
      if (ev.key === "Enter" || ev.key === "Escape") {
        editingTaskIds.delete(task.id);
        renderAll();
      }
    });
    center.appendChild(input);
  } else {
    const name = document.createElement("div");
    name.className = "task-name";
    name.textContent = text(task.name);
    name.addEventListener("click", () => {
      editingTaskIds.add(task.id);
      pendingFocus = { taskId: task.id };
      renderAll();
    });
    center.appendChild(name);
  }
  head.appendChild(center);

  const right = document.createElement("div");
  right.className = "right";
  const durationWrapper = document.createElement("div");
  durationWrapper.className = "task-duration-wrapper";
  const durationSpan = document.createElement("span");
  durationSpan.className = "task-duration";
  const duration = state.getTaskDuration(task);
  durationSpan.textContent = text(utils.formatDuration(duration, { showZero: false, showSeconds: duration < 60 }));
  durationWrapper.appendChild(durationSpan);
  if (!(duration > 0)) {
    durationWrapper.style.display = "none";
  }
  if (task.isActive || task.isActiveAncestor) {
    registry.taskDurations.push({ node: task, span: durationSpan, wrapper: durationWrapper });
  }
  right.appendChild(durationWrapper);
  head.appendChild(right);

  return head;
}

function createButton(title, iconName, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.title = title;
  const icon = createIcon(iconName);
  if (icon != null) {
    button.appendChild(icon);
  }
  if (onClick != null) {
    button.addEventListener("click", onClick);
  }
  return button;
}

function addSubTask(taskId) {
  if (collapsedByTaskId.get(taskId) === true) {
    collapsedByTaskId.delete(taskId);
  }
  const newTask = state.addTask({ parentId: taskId });
  newlyOpenedEdit = { kind: "task", id: newTask.id };
}

function toggleTaskCollapse(taskId) {
  if (collapsedByTaskId.get(taskId) === true) {
    collapsedByTaskId.delete(taskId);
  } else {
    collapsedByTaskId.set(taskId, true);
  }
  renderAll();
}

// Timeslots

function buildTimeslot(timeslot) {
  const id = timeslot.id;
  const el = document.createElement("div");
  el.className = "timeslot";
  el.setAttribute("draggable", "true");
  if (timeslot.isActive) {
    el.classList.add("active");
  }
  el.dataset.timeslotId = String(id);
  timeslotElsById.set(id, el);

  el.addEventListener("dragstart", ev => onTimeslotDragStart(ev, el, timeslot));
  el.addEventListener("dragend", ev => onTimeslotDragEnd(ev, el));

  const controls = document.createElement("span");
  controls.className = "timeslot-controls";

  const moveToNewTask = document.createElement("span");
  moveToNewTask.className = "timeslot-control";
  moveToNewTask.title = "Move to new subtask";
  moveToNewTask.appendChild(createIcon("fa-window-maximize"));
  moveToNewTask.addEventListener("click", () => {
    const newTask = state.timeslotToNewTask(id);
    if (newTask != null) {
      newlyOpenedEdit = { kind: "task", id: newTask.id };
    }
  });
  controls.appendChild(moveToNewTask);

  const remove = document.createElement("span");
  remove.className = "timeslot-control timeslot-remove";
  remove.title = "Remove";
  remove.appendChild(createIcon("fa-trash-alt-solid"));
  remove.addEventListener("click", ev => state.removeTimeslotConfirmation({ timeslotId: id, posY: ev.clientY }));
  controls.appendChild(remove);

  el.appendChild(controls);

  const period = document.createElement("span");
  period.className = "timeslot-period";

  const edit = timeslotEdits.get(id);
  const beginEditValue = edit != null ? edit.begin : null;
  const endEditValue = edit != null ? edit.end : null;

  const beginWrapper = document.createElement("span");
  beginWrapper.className = "timeslot-begin";
  if (beginEditValue != null) {
    beginWrapper.appendChild(buildTimeEditInput(timeslot, "begin", beginEditValue));
  } else {
    const beginText = document.createElement("span");
    beginText.textContent = utils.formatTimestamp(timeslot.begin, "???");
    beginText.addEventListener("click", () =>
      openTimeslotEdit(id, "begin", utils.formatTimestamp(timeslot.begin, "???"))
    );
    beginWrapper.appendChild(beginText);
  }
  period.appendChild(beginWrapper);

  const separator = document.createElement("span");
  separator.className = "timeslot-separator";
  separator.textContent = "\u2013";
  period.appendChild(separator);

  const endWrapper = document.createElement("span");
  endWrapper.className = "timeslot-end";
  let endSpan = null;
  if (endEditValue != null) {
    endWrapper.appendChild(buildTimeEditInput(timeslot, "end", endEditValue));
  } else {
    endSpan = document.createElement("span");
    endSpan.textContent = utils.formatTimestamp(timeslot.end || state.getNow(), "???");
    endSpan.addEventListener("click", () =>
      openTimeslotEdit(id, "end", utils.formatTimestamp(timeslot.end || state.getNow(), "???"))
    );
    endWrapper.appendChild(endSpan);
  }
  period.appendChild(endWrapper);

  el.appendChild(period);

  const right = document.createElement("span");
  right.className = "timeslot-right";
  const durationSpan = document.createElement("span");
  durationSpan.className = "timeslot-duration";
  const duration = timeslotDuration(timeslot, state.getNow());
  durationSpan.textContent = text(utils.formatDuration(duration, { showZero: false }));
  right.appendChild(durationSpan);
  el.appendChild(right);

  if (timeslot.end == null) {
    registry.timeslots.push({ node: timeslot, endSpan, durationSpan });
  }

  return el;
}

function timeslotDuration(timeslot, currentNow) {
  if (timeslot.begin == null) {
    return 0;
  }
  return Math.round(((timeslot.end || currentNow) - timeslot.begin) / 1000);
}

function openTimeslotEdit(id, field, value) {
  let edit = timeslotEdits.get(id);
  if (edit == null) {
    edit = { begin: null, end: null };
    timeslotEdits.set(id, edit);
  }
  edit[field] = value;
  pendingFocus = { timeslotId: id, field };
  renderAll();
}

function buildTimeEditInput(timeslot, field, value) {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "edit-time";
  input.value = value;
  input.dataset.timeslotId = String(timeslot.id);
  input.dataset.field = field;
  input.addEventListener("input", () => {
    const edit = timeslotEdits.get(timeslot.id);
    if (edit != null) {
      edit[field] = input.value;
    }
  });
  input.addEventListener("keyup", ev => {
    if (ev.key === "Escape") {
      closeTimeslotEdit(timeslot.id, field);
    } else if (ev.key === "Enter") {
      const edit = timeslotEdits.get(timeslot.id);
      const time = edit != null ? edit[field] : null;
      clearTimeslotEditValue(timeslot.id, field);
      commitTimeslotEdit(timeslot.id, field, time);
    }
  });
  return input;
}

function clearTimeslotEditValue(id, field) {
  const edit = timeslotEdits.get(id);
  if (edit == null) {
    return;
  }
  edit[field] = null;
  if (edit.begin == null && edit.end == null) {
    timeslotEdits.delete(id);
  }
}

function closeTimeslotEdit(id, field) {
  clearTimeslotEditValue(id, field);
  renderAll();
}

function commitTimeslotEdit(id, field, time) {
  const timestamp = utils.timeToTimestamp(time);
  if (field === "begin") {
    state.changeTimeslotBegin({ timeslotId: id, timestamp });
  } else {
    state.changeTimeslotEnd({ timeslotId: id, timestamp });
  }
}

// Task drag & drop (listeners sit on the task root, exactly like the templates)

function onTaskDragStart(ev, el, taskId) {
  ev.stopPropagation();
  ev.dataTransfer.effectAllowed = "move";
  ev.dataTransfer.dropEffect = "move";
  ev.dataTransfer.setData("taskId", String(taskId));
  setTimeout(() => el.classList.add("dragging"));
}

function onTaskDragEnd(ev, el) {
  ev.preventDefault();
  ev.stopPropagation();
  el.classList.remove("dragging");
}

function onTaskDragOver(ev, el) {
  ev.preventDefault();
  ev.stopPropagation();
  if (el.classList.contains("dragging")) {
    ev.dataTransfer.dropEffect = "none";
  } else {
    el.classList.add("dropzone");
  }
}

function onTaskDragLeave(ev, el) {
  ev.preventDefault();
  el.classList.remove("dropzone");
}

function onTaskDrop(ev, el, taskId) {
  ev.preventDefault();
  ev.stopPropagation();
  el.classList.remove("dropzone");

  const droppedTaskId = parseInt(ev.dataTransfer.getData("taskId"), 10);
  const timeslotId = parseInt(ev.dataTransfer.getData("timeslotId"), 10);

  if (!isNaN(droppedTaskId)) {
    if (!isNaN(timeslotId)) {
      state.timeslotToTask({ id: timeslotId, taskId });
    } else {
      state.moveTask({ taskId: droppedTaskId, parentId: taskId });
    }
  }
}

function onTimeslotDragStart(ev, el, timeslot) {
  ev.stopPropagation();
  ev.dataTransfer.effectAllowed = "move";
  ev.dataTransfer.dropEffect = "move";
  ev.dataTransfer.setData("timeslotId", String(timeslot.id));
  ev.dataTransfer.setData("taskId", String(timeslot.taskId));
  setTimeout(() => el.classList.add("dragging"));
}

function onTimeslotDragEnd(ev, el) {
  ev.preventDefault();
  ev.stopPropagation();
  el.classList.remove("dragging");
}

// Confirmation dialog

function buildConfirmDialog(config) {
  const wrapper = document.createElement("div");
  wrapper.className = "confirm-dialog-wrapper";

  const dialog = document.createElement("div");
  dialog.className = "confirm-dialog";

  const dialogText = document.createElement("div");
  dialogText.className = "text";
  dialogText.textContent = text(config.text);

  const buttons = document.createElement("div");
  buttons.className = "buttons";

  const cancelButton = document.createElement("button");
  cancelButton.className = "cancel";
  cancelButton.type = "button";
  cancelButton.textContent = text(config.cancelText);
  cancelButton.addEventListener("click", () => runCancel(config));

  const okButton = document.createElement("button");
  okButton.className = "ok";
  okButton.type = "button";
  okButton.textContent = text(config.okText);
  okButton.addEventListener("click", () => runOk(config));

  buttons.appendChild(cancelButton);
  buttons.appendChild(okButton);
  dialog.appendChild(dialogText);
  dialog.appendChild(buttons);
  wrapper.appendChild(dialog);

  wrapper.addEventListener("click", ev => {
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.target === ev.currentTarget) {
      runCancel(config);
    }
  });

  return wrapper;
}

function runOk(config) {
  utils.runIfFn(config.ok);
  utils.runIfFn(config.always);
}

function runCancel(config) {
  utils.runIfFn(config.cancel);
  utils.runIfFn(config.always);
}

function positionDialog(wrapper, config) {
  const dialog = wrapper.querySelector(".confirm-dialog");
  if (config.posY == null || dialog == null) {
    return;
  }

  const viewport = { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight };
  const minMarginPercentage = 0.02;
  const minMargin = minMarginPercentage * viewport.height;
  const dialogRect = dialog.getBoundingClientRect();

  const rearrangeable = dialogRect.height + 2 * minMargin < viewport.height;

  let top;
  if (rearrangeable) {
    top = config.posY - dialogRect.height / 2;
    const bottom = top + dialogRect.height;
    if (top < minMargin) {
      top = minMargin;
    } else if (viewport.height - bottom < minMargin) {
      top = viewport.height - minMargin - dialogRect.height;
    }
  } else {
    top = viewport.height / 2 - dialogRect.height / 2;
  }

  dialog.style.position = "absolute";
  dialog.style.top = `${top}px`;
}

// Per-second targeted updates (never rebuilds structure, never steals focus).
// Every write is value-guarded: a tick only touches a node when its text or
// style actually changed, so idle DOM write volume stays minimal.

function setText(node, value) {
  if (node != null && node.textContent !== value) {
    node.textContent = value;
  }
}

export function renderTick() {
  if (registry.timeslots.length === 0 && registry.taskDurations.length === 0) {
    return;
  }

  const currentNow = state.getNow();

  for (const record of registry.timeslots) {
    const timeslot = record.node;
    if (record.endSpan != null && timeslot.end == null) {
      setText(record.endSpan, utils.formatTimestamp(currentNow, "???"));
    }
    setText(
      record.durationSpan,
      text(utils.formatDuration(timeslotDuration(timeslot, currentNow), { showZero: false }))
    );
  }

  for (const record of registry.taskDurations) {
    const duration = utils.computeTaskDuration(record.node, currentNow);
    setText(
      record.span,
      text(utils.formatDuration(duration, { showZero: false, showSeconds: duration < 60 }))
    );
    const display = duration > 0 ? "" : "none";
    if (record.wrapper.style.display !== display) {
      record.wrapper.style.display = display;
    }
  }

  const totalDuration = state.getTotalDuration();
  setText(
    registry.totalClock,
    utils.formatDuration(totalDuration, {
      showSeconds: Math.abs(totalDuration) < 60,
    })
  );
  if (registry.totalWrapper != null) {
    const showTotal = Math.abs(totalDuration) > 0;
    if (showTotal !== registry.totalWrapper.classList.contains("visible")) {
      registry.totalWrapper.classList.toggle("visible", showTotal);
    }
  }
}
