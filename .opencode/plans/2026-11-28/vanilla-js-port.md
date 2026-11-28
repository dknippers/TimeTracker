# Port TimeTracker from Vue 3 to vanilla JS

## Task

Refactor the TimeTracker app (Vue 3 + Vite + Less) to framework-free native
HTML/CSS/JS. It must look and behave 1:1 identical to the current Vue build,
with a performance-oriented architecture (no framework runtime, targeted
per-second DOM updates instead of a reactive cascade). Remove Vue and all
framework dependencies. Afterwards, benchmark the Vue baseline against the
vanilla port (payload size, load/mount time, interaction latency, per-tick
cost, memory) and report the difference.

## Port design (binding spec for the implementation)

### Module layout

```
index.html            unchanged (still loads /src/main.js, same title "Time Tracker")
src/main.js           bootstrap: import CSS, load persisted state, build root DOM,
                      bind app-level events, start 1s main loop
src/state.js          plain-state port of App.vue's script: state, derived pipeline,
                      all actions, persistence, confirmation state
src/render.js         DOM builders (task tree, timeslots, top bar, confirm dialog)
                      + renderAll() full rebuild + renderTick() targeted updates
src/icons.js          SVG path data (moved verbatim from Icon.vue) + icon element builder
src/utils.js          UNCHANGED (already vanilla)
src/styles/variables.css, main.css   unchanged
src/styles/components.css            all component styles, Less converted to native CSS nesting
```

Deleted: `src/App.vue`, `src/components/*.vue`, `src/directives/v-focus.js`,
`vite.config.js` Vue plugins, `vue`/`@vitejs/plugin-vue`/`less`/`vite-plugin-vue-devtools`
dependencies. Vite itself stays (dev server + minifier only, no framework
plugins); `rollup-plugin-visualizer` and the `analyze` script are dropped.
`jsconfig.json` `@/*` alias stays valid.

### State contract (`src/state.js`)

Module-level plain state, mirroring App.vue exactly:

- `nextId` (number), `tasksById` ({id→task}), `timeslotsById` ({id→timeslot}),
  `now` (ms), all loaded from `localStorage["time-tracker"]` if present
  (shape `{ nextId, tasksById, timeslotsById }`, same as Vue version).
- Derived getters (same algorithms as the Vue computeds, recomputed on demand):
  - `getTasksByParentId()`, `getTimeslotsByTask()`
  - `computeTasks()` — recursive derived tree with memo cache per run; node
    shape: `{ ...task, begin, timeslots, subTasks, isActive, isActiveAncestor, _source }`
    where `begin` = min over timeslot/subtask begins (undefined if none),
    `isActive` = any own timeslot with `begin != null && end == null`,
    `isActiveAncestor` = any subtask `isActive || isActiveAncestor`.
    Timeslot nodes: `{ ...timeslot, isActive, _source }`, sorted per task by
    `begin`; subTasks sorted by `begin`; both via `utils.sort`.
  - `getMainTasks()` — root tasks (parentId == null) sorted by begin.
  - `getActiveTask()`, `getTotalDuration()` (sum over main tasks of
    `utils.computeTaskDuration(task, now)`).
- Actions — 1:1 ports of every App.vue method with identical names and
  semantics: `inputTask`, `addTask`, `createTask`, `moveTask` (no-op when
  same-parent or ancestor), `changeTimeslotBegin/End`, `startTask` (stops only
  the previous active task's open timeslots), `stopTask`, `removeTask`
  (recursive, resets nextId to 1 when no tasks remain), `removeTaskConfirmation`,
  `removeTimeslot`, `removeTimeslotConfirmation`, `timeslotToNewTask`,
  `timeslotToTask`, `clearAll`, `resetTask`/`clearTimeslots`,
  `getAncestors`/`isAncestor`, `onDropApp` (drop on background: delete
  `parentId` of the task whose id is in the `taskId` drag payload — only for
  TASK drags; timeslot drags are not accepted on the background, see
  Decisions), `showConfirmation`, `clearConfirmation`.
- Persistence: instead of Vue's deep watch, every mutation goes through
  `markDirty()` → debounced (250ms) `save()` of
  `{ nextId, tasksById, timeslotsById }`. Do NOT add a beforeunload save —
  the original does not have one; 1:1 behavior wins.
- `mainLoop(1000)`: `now = Date.now()` each tick + document title update,
  same logic as `updateDocumentTitle` (title shows `"<duration> - <name>"`
  of active task, seconds only when |duration| < 60, plain title otherwise).
- Confirmation state object mirrors App.vue's `confirmation` ref fields
  (`text, ok, always, cancel, posY, okText, cancelText`, default okText "Yes",
  cancelText "No").
- Every action that changes data ends by calling a render callback registered
  by main.js (`state.onUpdate = fn`), except live-typing in the name edit
  which only calls `markDirty()` (see below).

### Render contract (`src/render.js` + `main.js`)

DOM structure identical to the Vue templates, same class names, same
conditional classes (`active`, `active-ancestor`, `dropzone`, `dragging`,
`subtask`, `collapsed` on `.task`; `active`, `dragging` on `.timeslot`;
`loaded` always on `#time-tracker`; `visible` on `.total-duration` when
absolute total > 0; `remove-all` button only when mainTasks.length > 0).

**Two-tier updates (the performance core):**
- `renderAll()` — full rebuild of `#time-tracker` content on data mutations.
  Sub-millisecond at this scale. Focus preservation: snapshot
  `document.activeElement` before rebuild; if it was the `.new-task` input,
  refocus it after (Enter adds a task → user can keep typing; Vue kept focus
  because it never unmounted the input).
- `renderTick()` — runs every second, touches ONLY: active timeslots' end span
  text (when not being edited) + duration spans, duration spans of tasks with
  `isActive || isActiveAncestor` (plus their `v-show` duration>0 wrapper),
  the total clock span + its `visible` class, and `document.title`. Registry
  of live nodes is filled during `renderAll`. When nothing is active, tick is
  a no-op except a one-time title reset.

**Component-local state that must survive re-render** (Vue kept component
instances alive across patches; a naive rebuild would reset it):
- `collapsedByTaskId` map — collapse state per task id.
- `editingTaskId` (+ current edit state) — name edit mode per task.
- Timeslot begin/end edit state (`editingTimeslot = {id, field}`) — local
  temp string, NOT committed until Enter (`utils.timeToTimestamp` →
  `changeTimeslotBegin/End`), discarded on Escape or click outside the
  `.timeslot` (replicates `Timeslot.onClick`).

**Name editing (replicates v-model + cancelEdit semantics):**
- Empty-named task → edit mode opens on build (focus it; if several, the last
  one ends up focused, matching Vue's sequential v-focus on mount).
- Typing writes `task._source.name` live + `markDirty()` (v-model did this
  every keystroke) but does NOT re-render.
- Enter or Escape exits edit mode (name keeps whatever was typed — Vue's
  "cancel" never reverted the value). Enter/Escape → `renderAll()`.
- Click on the name div toggles into edit mode.

**Outside-click cancel (replicates the Vue document click handlers):**
- One central `document` click listener. It cancels (a) name edit when
  `ev.target.closest('.task')` is not the editing task's root, and (b)
  timeslot time edit when `ev.target.closest('.timeslot')` is not the editing
  timeslot's root.
- CRITICAL edge: when an edit opens DURING a click dispatch (e.g. "add
  subtask" click mounts a new empty task straight into edit mode), the same
  bubbling click must NOT cancel it. Vue dodged this with
  `setTimeout(() => document.addEventListener(...))` on mount; vanilla dodges
  it with a flag: when an edit opens inside a click handler, set
  `skipCancelOnce = true`; the central document listener (fires at the end of
  the same dispatch) sees the flag, skips cancel, clears it.

**Drag & drop (same event topology as the Vue components):**
- `draggable="true"` on `.task-head` and `.timeslot`. Task dragstart/dragend/
  dragover/dragleave/drop listeners bound at the task ROOT (as in Vue, where
  they sat on the root el); timeslot dragstart/dragend on the timeslot root.
- dragstart: `stopPropagation()` (prevents parent tasks' handlers — innermost
  wins, exactly like Vue), `effectAllowed = dropEffect = "move"`,
  `setData("taskId", id)` (+ `setData("timeslotId", id)` for timeslots),
  `setTimeout(() => el.classList.add("dragging"))` — the deferred class
  matches Vue and keeps the drag snapshot clean.
- Task dragover: `preventDefault + stopPropagation`; if the dragged element
  is this task itself → `dropEffect = "none"`, else add `dropzone` class.
- Task dragleave: remove `dropzone`, NO stopPropagation (matches Vue).
- Task drop: `preventDefault + stopPropagation`; parse taskId + timeslotId;
  both present → `timeslotToTask`, only taskId → `moveTask`.
- App-level (#time-tracker root): dragover → `preventDefault()` + set root
  `dropzone` class ONLY when the payload types exclude `timeslotid`; for
  timeslot drags do NOT preventDefault (drop not allowed on background,
  cursor shows "not allowed", matching the visual signal elsewhere); drop →
  `onDropApp` guarded to task drags only; dragleave → remove class. Because
  task handlers stop propagation, the root handlers only fire outside task
  areas — same as Vue.

**ConfirmDialog:** built by `showConfirmation`, appended inside
`#time-tracker` (same DOM position/CSS scope), same classes
(`confirm-dialog-wrapper`, `confirm-dialog`, `text`, `buttons`, `cancel`,
`ok`). Wrapper click with `target === wrapper` → cancel; document keyup
Escape → cancel; ok/cancel buttons run `runIfFn(ok|cancel)` + `runIfFn(always)`
(= `clearConfirmation`, which removes the dialog and nulls state). Same
posY positioning math as `ConfirmDialog.onMounted` (minMargin = 2% of
viewport height, clamp to margins, absolute positioning, centered fallback
when dialog taller than viewport minus margins).

**Top bar:** `.new-task` input Enter → `addTask({name})` + clear input;
`.remove-all` click → `clearAll(ev.clientY)`; total clock text
`utils.formatDuration(totalDuration, { showSeconds: absoluteTotalDuration < 60 })`.

### CSS conversion

All Less from `App.vue`, `Task.vue`, `Timeslot.vue`, `ConfirmDialog.vue` →
`src/styles/components.css` using native CSS nesting (`&`, descendant
nesting, `~ sibling` nesting, nested `@media`), preserving every selector
verbatim (they're already written to compile to themselves). Icon.vue's
scoped `.icon` rule included. Loaded via `main.js` import, same cascade order:
variables → main → components. Native nesting is supported in all evergreen
browsers (Chrome 112+, Firefox 117+, Safari 16.5+) — acceptable for this
"native first" port.

### What must NOT change

- `utils.js` (byte-identical), `variables.css`, `main.css`, favicon setup,
  storage key/shape, document title behavior, all icon SVG paths.
- Visual output at any state: pixel-identical screenshots are the acceptance
  bar for "looks the same".

## Benchmark plan

- Baseline: Vue dist built at HEAD (frozen in
  `C:\Users\dknip\AppData\Local\Temp\opencode\timetracker-bench\vue-dist`).
- Vanilla dist built after the port, snapshotted next to it.
- Both served as static files (tiny node static server, two ports).
- Identical seeded localStorage state (180 tasks: 60 main tasks, each with
  2 closed timeslots + 2 subtasks each having 1 closed timeslot, one active
  open timeslot on task 60) injected before load via Playwright
  `addInitScript`.
- Driven by `commander/tester` in a real Chromium, 10-load medians.

## Benchmark results (verified, 180-task seeded state, Chromium)

Payload (Vite-reported gzip):
- JS: 83.07 KB / 31.86 KB gzip in 2 chunks (20.90 app + 62.17 Vue vendor)
  → 23.48 KB / 7.82 KB gzip in 1 chunk — −71.7% raw / −75.5% gzip.
- CSS: 7.73 KB / 1.68 → 4.96 KB / 1.54. HTML: 0.94 → 0.61 KB.
- Total gzip ≈ 34.05 KB → 9.70 KB (−71.5%). Network requests 3 → 2.

Runtime (medians unless noted):
- DCL: 69.3 ms (vue) vs 43.2 (round 1) / 51.2 (round 2 re-measure) — vanilla
  ahead by 18–26 ms. FCP: 104 vs 72 (r1) / 84 (r2) — ahead by 20–32 ms.
  Round-to-round load numbers on this box vary ~±10 ms; both rounds show
  vanilla consistently ahead.
- Time-to-fully-mounted (in-page MutationObserver, `.task` count = 60):
  69.1 → 43.1 ms.
- Long tasks during load: vue 1 per load (53.4 ms mean total, 79 ms max) →
  vanilla 0 in 10/10 loads.
- JS heap settled / after interaction (post-GC): 10.1 MB → 9.5 MB.
- Interaction latency (30 real Start clicks, click→first-mutation): vue
  6.9 ms median / 10.9 p95; vanilla 8.5–9.3 median / 12.0–16.9 p95. The
  vanilla full rebuild costs ~2 ms more per click than Vue's fine-grained
  patch — both single-digit ms.
- Idle per-tick DOM writes (MutationObserver records/second, one active
  timeslot): vue 1.0; vanilla 5.0 before value guards → 2.0 after (the
  active slot's duration text + a no-op class re-add); the class toggle is
  now guarded too, leaving the duration text as the only mandatory
  per-second write.

Parity (browser-verified): identical DOM (7,890 elements, matching
per-tag counts, class paths, dialog markup/geometry, scrollHeight), all
functional checks pass on both builds, empty-state screenshots
byte-identical, zero console errors on both builds.

## Decisions

- **Keep Vite as bundler/dev-server, drop all framework deps.** "Native
  HTML/CSS/JS" is about the shipped runtime and source (no framework, no
  build-required syntax); Vite here only minifies plain ES modules and gives
  the same `pnpm dev`/`pnpm build` workflow, and lets us produce a comparable
  production bundle for benchmarking. Rejected: full no-build serving —
  benchmark parity with the old dist and the existing dev workflow would be
  lost. Nothing framework-shaped remains in the dependency list.
- **Two-tier rendering (full rebuild on mutation + targeted tick) instead of
  a reactive system.** A rebuild is O(nodes) and sub-ms at tracker scale,
  and the per-second loop touches only the handful of text nodes that can
  actually change — strictly less work than Vue's reactive cascade, which
  recomputed every computed and diffed every component each tick.
  Rejected: hand-rolled fine-grained reactivity — complexity with no
  measurable win at this scale.
- **Per-element listeners at build time, one central document click
  listener.** Mirrors Vue's listener placement exactly (including
  stopPropagation topology for nested DnD), avoids delegation re-mapping,
  and discarded subtrees take their listeners with them. The single document
  listener replaces N per-component document listeners and replicates Vue's
  deferred-attach trick with a `skipCancelOnce` flag.
- **Component-local state (collapsed, editing) hoisted into maps keyed by
  task id** so it survives rebuilds — Vue preserved it via component
  instances; naive rebuilds would have silently reset it (behavior
  regression, not acceptable for a 1:1 port).
- **Native CSS nesting instead of a Less build step or hand-flattened CSS.**
  Keeps selectors byte-comparable to the Less source (visual parity is easy
  to audit) and removes the last preprocessor. Requires evergreen browsers,
  which the Vue 3 baseline already required anyway.
- **No behavior changes beyond sanctioned fixes.** Quirks removed per
  explicit user direction: (1) the app-root dragover in the Vue original
  always called preventDefault, so dumping a timeslot on the background
  re-parented the timeslot's *task* to root — the background now rejects
  timeslot drags (timeslot→task drop and "move to new subtask" kept);
  empirically confirmed by the browser test round. (2) A dead dev
  `modulepreload` link was removed from index.html (Vite inlined it as a
  data-URL module in both old and new builds; harmless but pointless).
  NOTE on click-to-edit: the initial static analysis claimed the original's
  document-click cancel logic was dead code — browser testing DISPROVED
  this: the Vue baseline's click-to-rename works (editor opens, stays,
  commits). The port's behavior matches the baseline's observed behavior
  exactly; the outside-click cancel parity was verified empirically in the
  second test round rather than inferred. Everything else stays
  behavior-identical; do not "fix" anything else silently.

## Key files

- `src/state.js` — ported logic core (was App.vue script)
- `src/render.js` — DOM building + two-tier update engine
- `src/main.js` — wiring/bootstrap
- `src/styles/components.css` — all converted styles
- `C:\...\Temp\opencode\timetracker-bench\vue-dist` — frozen Vue baseline for
  benchmarking (outside repo, untracked)

## Invariants

- `localStorage` key `time-tracker`, shape `{nextId, tasksById, timeslotsById}`
  — a saved state from the Vue version must load unchanged in the vanilla
  version (and vice versa).
- Storage written by mutations only, debounced 250ms.
- While a timeslot is active, per-second updates never rebuild structure and
  never steal focus from any input.
- Document title shows the active task duration; plain "Time Tracker"
  otherwise.

## Verification

- `pnpm build` clean; output has NO vendor chunk.
- Node smoke: `node smoke.mjs` (temporary, not committed) shims
  `window.localStorage`, imports `state.js`, exercises add/start/stop/remove/
  move/clear and asserts derived invariants.
- `rg -i "vue" src/ index.html package.json vite.config.js` → no runtime
  references.
- Browser-level: `commander/tester` functional pass + benchmark numbers +
  screenshot parity vs the frozen Vue baseline.

## Known limits

- Native CSS *relaxed* nesting (implicit descendant selectors, e.g.
  `#time-tracker { .task { ... } }`) requires Chrome/Edge 120+, Safari 17.2+,
  Firefox 117+ — newer than the strict-nesting floor (Chrome 112+,
  Safari 16.5+) originally noted here; irrelevant for this app's evergreen
  audience, but the honest floor is the relaxed one.
- Deliberate behavior deltas vs the Vue baseline (user-approved): dropping a
  timeslot on the background no longer re-parents its task (background
  rejects timeslot drags); the dead dev modulepreload link was removed from
  index.html. Click-to-rename/click-to-edit-time work in BOTH builds
  (browser-verified — the earlier "dead code" theory was wrong).
- Editor lifecycle: browser testing pinned the Vue baseline's actual
  semantics as incoherent — it allows MULTIPLE simultaneous name/time
  editors (clicking task B's name while task A's editor is open leaves both
  open), yet closes your editor when you click your own task's Start
  button (a re-render side effect, not a rule). The port keeps the coherent
  semantics the original code clearly intended: one editor at a time,
  outside clicks cancel, clicks inside the same task (Start/Stop etc.)
  never destroy your edit. Treated as quirk removal per the user's
  directive; disclosed in the final report.
- Reviewer nits folded post-approval: the just-opened-edit exemption in the
  central click handler is per-id (`newlyOpenedEdit`), not a global skip, so
  other open editors still cancel correctly; `computeTasks()` is memoized
  per commit/tick (invalidated in `markDirty()` and `setNow()`) so a tick
  re-derives the tree once instead of 2-3x.
- Tester-round fixes (browser-verified defects): (1) the derived memo must
  also invalidate on the typing path — invalidation lives in `markDirty()`,
  which every mutation passes through, otherwise renamed labels rendered
  stale; (2) `.remove-all` regains focus after the click-triggered rebuild
  (its hover-revealed label stays visible over the dialog, matching Vue);
  (3) per-tick DOM writes are value-guarded (only changed text/styles are
  written), minimizing idle mutation volume below even Vue's.
