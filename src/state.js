import * as utils from "./utils.js";

const initialId = 1;

let nextId = initialId;
let tasksById = {};
let timeslotsById = {};
let now = Date.now();
let confirmation = {
  ok: null,
  okText: null,
  cancel: null,
  cancelText: null,
  text: null,
  always: null,
  posY: null,
};

// Load persisted state
const savedState = utils.getFromStorage("time-tracker");
if (savedState != null) {
  nextId = savedState.nextId;
  tasksById = savedState.tasksById;
  timeslotsById = savedState.timeslotsById;
}

const debouncedSave = utils.debounce(save, 250);

function save() {
  utils.saveToStorage("time-tracker", { nextId, tasksById, timeslotsById });
}

// Every mutation marks dirty: typing in a name editor goes through here
// without a commit/render, so the derived cache must be invalidated here too
// (mirrors Vue, where a v-model keystroke invalidated the computeds AND
// triggered the deep watch that debounces the save).
function markDirty() {
  invalidateDerived();
  debouncedSave();
}

function notify() {
  if (typeof state.onUpdate === "function") {
    state.onUpdate();
  }
}

function commit() {
  markDirty();
  notify();
}

// Derived getters

// Memoized per state change / tick: invalidated by markDirty() (hence every
// commit and every keystroke) and by setNow(), so a tick re-derives the tree
// once even though both the tick updater and the title updater read derived
// data.
let derivedCache = null;

function invalidateDerived() {
  derivedCache = null;
}

function getTasksByParentId() {
  const tasksByParentId = {};
  for (const task of Object.values(tasksById)) {
    if (task.parentId != null) {
      if (tasksByParentId[task.parentId] == null) {
        tasksByParentId[task.parentId] = [];
      }
      tasksByParentId[task.parentId].push(task);
    }
  }
  return tasksByParentId;
}

function getTimeslots() {
  return Object.values(timeslotsById).map(timeslot => ({
    ...timeslot,
    isActive: timeslot.begin != null && timeslot.end == null,
    _source: timeslot,
  }));
}

function getTimeslotsByTask() {
  const timeslotsByTask = {};
  for (const timeslot of getTimeslots()) {
    if (timeslot.taskId != null) {
      if (timeslotsByTask[timeslot.taskId] == null) {
        timeslotsByTask[timeslot.taskId] = [];
      }
      timeslotsByTask[timeslot.taskId].push(timeslot);
    }
  }
  return timeslotsByTask;
}

function computeTasks() {
  if (derivedCache != null) {
    return derivedCache;
  }
  const computedTasks = {};
  const tasksByParentId = getTasksByParentId();
  const timeslotsByTask = getTimeslotsByTask();
  const compute = task => {
    if (computedTasks[task.id] != null) {
      return computedTasks[task.id];
    }
    const timeslots = utils.sort(timeslotsByTask[task.id] || [], ts => ts.begin);
    const subTasks = utils.sort((tasksByParentId[task.id] || []).map(compute), st => st.begin);

    const begins = [...timeslots.map(ts => ts.begin), ...subTasks.map(st => st.begin)].filter(v => v != null);
    const begin = begins.length ? Math.min(...begins) : undefined;

    return (computedTasks[task.id] = {
      ...task,
      begin,
      timeslots,
      subTasks,
      isActive: timeslots.some(timeslot => timeslot.isActive),
      isActiveAncestor: subTasks.some(subTask => subTask.isActive || subTask.isActiveAncestor),
      _source: task,
    });
  };
  return (derivedCache = Object.values(tasksById).map(compute));
}

function getMainTasks() {
  return utils.sort(
    computeTasks().filter(task => task.parentId == null),
    t => t.begin
  );
}

function getActiveTask() {
  return computeTasks().find(task => task.isActive);
}

function getTotalDuration() {
  const currentNow = now;
  return getMainTasks().reduce((sum, task) => sum + utils.computeTaskDuration(task, currentNow), 0);
}

function getTaskDuration(task, currentNow = now) {
  return utils.computeTaskDuration(task, currentNow);
}

function getAncestors(task) {
  const ancestors = [];
  const visited = new Set();
  let parentId = task.parentId;
  while (parentId != null && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = tasksById[parentId];
    if (parent == null) {
      break;
    }
    ancestors.push(parent);
    parentId = parent.parentId;
  }
  return ancestors;
}

function isAncestor(taskA, taskB) {
  return getAncestors(taskB).indexOf(taskA) > -1;
}

// Clock

function getNow() {
  return now;
}

function setNow() {
  now = Date.now();
  invalidateDerived();
}

// Actions

function inputTask(inputElement) {
  const name = inputElement.value;
  inputElement.value = "";
  addTask({ name });
}

function addTask({ name, parentId }) {
  const newTask = createTaskInternal(name, parentId);
  startTaskInternal(newTask.id);
  commit();
  return newTask;
}

function createTask(name, parentId) {
  const task = createTaskInternal(name, parentId);
  commit();
  return task;
}

function createTaskInternal(name, parentId) {
  const id = nextId++;
  const task = { id, parentId, name };
  tasksById[id] = task;
  return task;
}

function moveTask({ taskId, parentId }) {
  if (taskId != null && parentId != null && taskId !== parentId) {
    const task = tasksById[taskId];
    const parent = tasksById[parentId];
    if (task == null || parent == null || task.parentId === parent.id) {
      return;
    }
    if (isAncestor(task, parent)) {
      return;
    }
    task.parentId = parentId;
    commit();
  }
}

function changeTimeslotBegin(args) {
  changeTimeslotTimestamp(args, "begin");
}

function changeTimeslotEnd(args) {
  changeTimeslotTimestamp(args, "end");
}

function changeTimeslotTimestamp({ timeslotId, timestamp }, property) {
  const timeslot = timeslotsById[timeslotId];
  if (timeslot) {
    timeslot[property] = timestamp;
    commit();
  }
}

function startTask(id) {
  startTaskInternal(id);
  commit();
}

function startTaskInternal(id) {
  const oldTask = getActiveTask();
  if (oldTask && oldTask.id !== id) {
    stopTaskInternal(oldTask.id);
  }
  createTimeslotInternal(id);
}

function stopTask(id) {
  if (stopTaskInternal(id)) {
    commit();
  }
}

function stopTaskInternal(id) {
  const currentTime = Date.now();
  let changed = false;
  for (const timeslot of Object.values(timeslotsById)) {
    if (timeslot.taskId === id && timeslot.begin != null && timeslot.end == null) {
      timeslot.end = currentTime;
      changed = true;
    }
  }
  return changed;
}

function createTimeslot(taskId) {
  const timeslot = createTimeslotInternal(taskId);
  commit();
  return timeslot;
}

function createTimeslotInternal(taskId) {
  const id = nextId++;
  const timeslot = { id, taskId, begin: now };
  timeslotsById[id] = timeslot;
  return timeslot;
}

function removeTask(id) {
  if (!tasksById[id]) {
    return;
  }
  removeTaskInternal(id);
  if (Object.keys(tasksById).length === 0) {
    nextId = initialId;
  }
  commit();
}

function removeTaskInternal(id) {
  const task = tasksById[id];
  if (task == null) {
    return;
  }
  delete tasksById[id];
  for (const other of Object.values(tasksById)) {
    if (other.parentId === id) {
      removeTaskInternal(other.id);
    }
  }
  for (const [timeslotId, timeslot] of Object.entries(timeslotsById)) {
    if (timeslot.taskId === id) {
      delete timeslotsById[timeslotId];
    }
  }
}

function removeTaskConfirmation(evt) {
  const taskId = evt.taskId;
  const task = tasksById[taskId];
  if (task == null) {
    return;
  }
  const taskName = task.name || "<no name>";
  showConfirmation({
    text: `Remove ${taskName}?`,
    ok: () => removeTask(taskId),
    always: clearConfirmation,
    posY: evt.posY,
  });
}

function removeTimeslot(id) {
  if (timeslotsById[id] == null) {
    return;
  }
  delete timeslotsById[id];
  commit();
}

function removeTimeslotConfirmation(evt) {
  const timeslotId = evt.timeslotId;
  const timeslot = timeslotsById[timeslotId];
  if (timeslot == null) {
    return;
  }
  const task = tasksById[timeslot.taskId];
  const taskName = (task && task.name) || "<no task>";
  const begin = utils.formatTimestamp(timeslot.begin, "???");
  const end = utils.formatTimestamp(timeslot.end || now, "???");
  showConfirmation({
    text: `Remove ${begin} - ${end} of ${taskName}?`,
    ok: () => removeTimeslot(timeslotId),
    always: clearConfirmation,
    posY: evt.posY,
  });
}

function timeslotToNewTask(id) {
  const timeslot = timeslotsById[id];
  if (timeslot == null) {
    return null;
  }
  const newTask = createTaskInternal(null, timeslot.taskId);
  timeslotToTaskInternal(id, newTask.id);
  commit();
  return newTask;
}

function timeslotToTask({ id, taskId }) {
  if (timeslotToTaskInternal(id, taskId)) {
    commit();
  }
}

function timeslotToTaskInternal(id, taskId) {
  if (tasksById[taskId] == null) {
    return false;
  }
  const timeslot = timeslotsById[id];
  if (timeslot && timeslot.taskId !== taskId) {
    timeslot.taskId = taskId;
    return true;
  }
  return false;
}

function clearAll(posY) {
  const remove = () => {
    nextId = initialId;
    tasksById = {};
    timeslotsById = {};
    commit();
  };
  showConfirmation({
    text: "Remove all tasks?",
    ok: remove,
    always: clearConfirmation,
    posY: posY,
  });
}

function resetTask(id) {
  clearTimeslots(id);
}

function clearTimeslots(taskId) {
  let changed = false;
  for (const [id, timeslot] of Object.entries(timeslotsById)) {
    if (timeslot.taskId === taskId) {
      delete timeslotsById[id];
      changed = true;
    }
  }
  if (changed) {
    commit();
  }
}

function onDropApp({ taskId, timeslotId } = {}) {
  if (timeslotId) {
    return false;
  }
  if (!taskId) {
    return false;
  }
  const task = tasksById[taskId];
  if (task == null) {
    return false;
  }
  delete task.parentId;
  commit();
  return true;
}

function showConfirmation({ text, ok, always, cancel, posY, okText = "Yes", cancelText = "No" }) {
  confirmation = { text, ok, always, cancel, posY, okText, cancelText };
  notify();
}

function clearConfirmation() {
  confirmation = {
    ok: null,
    okText: null,
    cancel: null,
    cancelText: null,
    text: null,
    always: null,
    posY: null,
  };
  notify();
}

function getConfirmation() {
  return confirmation;
}

const state = {
  onUpdate: null,
  markDirty,
  save,
  getNow,
  setNow,
  getTasksByParentId,
  getTimeslotsByTask,
  computeTasks,
  getMainTasks,
  getActiveTask,
  getTotalDuration,
  getTaskDuration,
  getAncestors,
  isAncestor,
  getConfirmation,
  inputTask,
  addTask,
  createTask,
  moveTask,
  changeTimeslotBegin,
  changeTimeslotEnd,
  startTask,
  stopTask,
  createTimeslot,
  removeTask,
  removeTaskConfirmation,
  removeTimeslot,
  removeTimeslotConfirmation,
  timeslotToNewTask,
  timeslotToTask,
  clearAll,
  resetTask,
  clearTimeslots,
  onDropApp,
  showConfirmation,
  clearConfirmation,
};

export default state;
