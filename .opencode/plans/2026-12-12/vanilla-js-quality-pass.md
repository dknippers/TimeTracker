# Vanilla JS quality/performance/correctness pass

## Task

The TimeTracker was recently ported from Vue 3 to framework-free vanilla JS (commit 304fce7). Do a thorough quality/performance/correctness pass over the port: refactor suboptimal code, fix latent defects, improve robustness — while keeping all functionality, UI behaviour and persisted data format intact.

## Findings (pre-refactor audit)

Correctness/robustness:
- `onRootDrop` (render.js) never calls `preventDefault()`, so a browser default action can run after a background drop.
- Debounced localStorage save (250 ms) is never flushed on page unload — a task name typed right before closing the tab is lost. Vue original had the same gap.
- `saveToStorage` (utils.js) has no try/catch; `setItem` can throw (quota/security) while the read path is guarded.
- `getAncestors` (state.js) carries a dead `cache` parameter (never passed) and a dead `if (parent != null)` branch; it recurses with no cycle guard against corrupted storage data.
- `removeTaskInternal` (state.js) rebuilds two full indexes (`getTasksByParentId`, `getTimeslotsByTask`) just to delete one task's children and slots.

Quality:
- utils.js still uses `var` in three places and a legacy `arguments`-slicing `runIfFn` whose extra parameters are never used by any call site.
- `getFromStorage` catch path returns `undefined` implicitly instead of `null`.
- `positionDialog` mixes `dialogRect.height` and `dialog.clientHeight` (borders excluded) in the same computation.
- renderAll's four "forget dead ids" cleanup loops are repetitive inline blocks.
- `createIcon` builds a fresh SVG via `createElementNS` per use; every full rebuild recreates all icons from scratch.
- `icons.js` sets `role="img"` alongside `aria-hidden="true"` — redundant/contradictory.

Deliberately NOT changed (behaviour preserved):
- Full-DOM rebuild on commit + per-second targeted `renderTick` — rebuilds only happen on user actions; the hot path is already value-guarded. A finer-grained renderer would be a rewrite, not a refactor.
- `end || now` quirk in duration math, `timeToTimestamp` accepting hours > 23 (rolls into next day), no trim on task names, `setTimeout` tick loop (durations derive from real timestamps, so drift is cosmetic).
- CSS files and persisted state shape.

## Decisions

- **Full-DOM rebuild on commit + guarded per-second `renderTick` kept** — rebuilds only fire on user actions (start/stop/edit/drag), and the tick path already writes only changed text/styles. A finer-grained renderer would be a rewrite, not a refactor; rejected.
- **`getAncestors` rewritten iteratively with a `visited`-Set cycle guard** — the old version's `cache` parameter was never passed (dead memoization) and a corrupted parentId cycle would have blown the stack. New version preserves exact semantics: `[]` when the immediate parent is missing, partial chain when a deeper ancestor is missing.
- **`removeTaskInternal` deletes directly instead of building `getTasksByParentId()` + `getTimeslotsByTask()` indexes per recursion level** — same result, no full index (and full timeslot copy) rebuilds per level. Note: still O(tasks × depth) on pathological chains (reviewer nit, accepted — identical asymptotics to the old code, lower constants; a single-pass descendant sweep is the next step only if it ever matters).
- **`saveToStorage` failure logged, not surfaced** (reviewer minor, accepted) — `console.error` only. Strictly better than the previous unhandled throw on every commit; a user-visible quota warning (toast) is a possible follow-up. Rejected auto-retry/banner as new UI surface beyond this pass's scope.
- **`runIfFn` reduced to zero args** — verified all 6 call sites pass only the function; the `thisArg`/`arguments`-slicing generality was dead.
- **Icon templates cached per name, `cloneNode(true)` per use; `role="img"` dropped** — all 7 consumers are append-only (no listeners, no identity checks, no mutation), verified safe. Unknown names not negative-cached (reviewer nit, accepted — 8 icon names, irrelevant). Note: the `role="img"` removal is a third, **inert** DOM-observable delta beyond the two hardening ones below — the element carries `aria-hidden="true"`, which excludes it from the accessibility tree entirely, so the role was dead markup with no AT or behavioral effect.
- **`pagehide` flush added** — closes a real data-loss gap (debounced 250 ms save lost on tab close). `pagehide` over `beforeunload`/`unload` because it is the only one reliably fired on modern mobile/tab-discard paths.
- **`preventDefault()` added to `onRootDrop`** — pure hardening; task/timeslot drop handlers already did this, the background drop was the odd one out.
- **Dialog positioning uses `dialogRect.height` consistently** — `.confirm-dialog` currently has no border, so this is pixel-identical today; it makes the math robust to future borders.
- **`clearConfirmation` reassigns a fresh all-null object** — both render call sites fetch via `getConfirmation()` fresh; no stale references exist. `showConfirmation` already used reassignment, so the pattern is pre-existing.
- **Deliberately unchanged**: `end || now` duration quirk, `timeToTimestamp` accepting hours > 23 (rolls into next day — arguably a feature for shifts past midnight), no trim on task names, `setTimeout` tick loop (durations derive from real timestamps, so drift is cosmetic), CSS files, persisted state shape, `dist/` contents (build output only).

## Review & verification record

- `node --check` on all 5 changed files: pass. `pnpm build`: pass (vite 8.0.10, 10 modules).
- Reviewer gate (fresh session over the full diff): **approve** — 1 minor (logged-not-surfaced `setItem` failure, justified above), 2 nits (both justified above); all four risk areas (`getAncestors` semantics, `removeTaskInternal` recursion, icon clone consumers, confirmation reassignment) traced and verified safe.
- Browser pass (Playwright, dev server, fresh profile): **all 16 checks green** — blank state, add-via-Enter with auto-start + auto-focused name editor, name commit with ticking end/duration/title, task switch on new add, subtask nesting with active-ancestor + aggregate ticking, rename, begin-time edit with consistent duration updates, Escape-canceled time edit, collapse/expand, subtask drag→reparent, subtask drag→background unparent, timeslot drag→reassign, confirm dialog (cancel + ok + cascade removal incl. subtask descendants), remove-all, persistence across reload (incl. an immediate reload before the 250 ms debounce elapses, proving the `pagehide` flush), zero console errors/warnings/pageerrors/failed requests across the whole run, all icons rendered correctly (SVG `path` data present, clock icon beside total). Screenshots: `C:\Users\dknip\AppData\Local\Temp\opencode\tt-verify\shots\`. Two observations matching the codebase (not regressions): the running timeslot's end time is `HH:mm` so it only changes per minute (the duration field is the per-second evidence), and `.total-duration` is `visibility: hidden` rather than absent in blank state.

## Task breakdown (disjoint file ownership)

1. utils.js — modernize (`var`, `runIfFn`, explicit null, guard `setItem`).
2. state.js — iterative `getAncestors` with cycle guard, direct-deletion `removeTaskInternal`, clean `clearConfirmation`.
3. render.js — `preventDefault` on root drop, rect-consistent dialog positioning, factored local-state pruning.
4. icons.js + main.js — cached icon templates via `cloneNode`, drop redundant `role`, `pagehide` save flush.

## Verification

- `node --check` each changed file (ESM parse check).
- `pnpm build` after integration.
- Reviewer gate + Playwright tester pass over the dev server (add/start/stop/rename/subtask/edit timeslot/collapse/drag/remove/clear-all/persistence).
