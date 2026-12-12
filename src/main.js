import "./styles/main.css";
import "./styles/components.css";

import * as utils from "./utils.js";
import state from "./state.js";
import * as render from "./render.js";

const documentTitle = document.title;

const root = render.createRoot();
document.getElementById("app").appendChild(root);

state.onUpdate = render.renderAll;
render.init(root);
render.renderAll();

// Flush any debounced save that is still pending when the page goes away.
window.addEventListener("pagehide", () => state.save());

// App-level events (delegated: the top bar is rebuilt on every data change)
root.addEventListener("keyup", ev => {
  if (ev.key === "Enter" && ev.target instanceof Element && ev.target.classList.contains("new-task")) {
    state.inputTask(ev.target);
  }
});

root.addEventListener("click", ev => {
  if (!(ev.target instanceof Element)) {
    return;
  }
  if (ev.target.closest(".remove-all") != null) {
    state.clearAll(ev.clientY);
  }
});

function updateDocumentTitle() {
  const active = state.getActiveTask();
  if (active == null) {
    document.title = documentTitle;
    return;
  }
  const duration = state.getTaskDuration(active);
  if (duration === 0) {
    document.title = documentTitle;
    return;
  }
  const formatted = utils.formatDuration(duration, {
    showZero: false,
    showSeconds: Math.abs(duration) < 60,
  });
  document.title = active.name ? `${formatted} - ${active.name}` : formatted;
}

function mainLoop() {
  state.setNow();
  render.renderTick();
  updateDocumentTitle();
  setTimeout(() => mainLoop(), 1000);
}

mainLoop();
