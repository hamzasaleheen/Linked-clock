'use strict';

/*
 * Linked Clock
 *
 * Stopwatches hold a lifetime total (totalMs) that only goes back to zero when
 * the user resets it. Timers count down, and every millisecond a timer runs is
 * added to each stopwatch it is linked to. Links are many-to-many.
 *
 * A timer is a sequence of rounds: work, rest, work, rest, ..., work (no rest
 * after the last round). A plain timer is one round with no rest. Work time is
 * credited to the timer's work stopwatches; rest time only goes to its
 * (optional) rest stopwatches.
 *
 * Timers store wall-clock timestamps rather than counting ticks, so time keeps
 * accruing correctly while the app is closed or the tab is in the background.
 * `settle()` moves any not-yet-credited run time onto the linked stopwatches;
 * it is called on every tick and before any change to a timer.
 */

const STORAGE_KEY = 'linked-clock-v1';
const PRESET_MINUTES = [5, 10, 15, 20, 25, 30, 45, 60];
const MAX_SOUND_BYTES = 15 * 1024 * 1024;
const DEFAULT_RINGTONE = 'builtin:beeps';
const APP_VERSION = '2026.12.26';

// ---------------------------------------------------------------------------
// State & persistence

let state = loadState();

function emptyState() {
  // log: per-day locked-in work time, keyed 'YYYY-MM-DD' (local time).
  // commitments: per-day committed study time in ms, same keys.
  // sessions: finished timer runs with an optional focus rating (1-3) and place.
  // distractions: per-day count of "Got distracted" taps.
  return { stopwatches: [], timers: [], log: {}, commitments: {}, promptedDay: '', sessions: [], distractions: {} };
}

function normalize(raw) {
  const s = emptyState();
  if (!raw || typeof raw !== 'object') return s;
  s.stopwatches = (Array.isArray(raw.stopwatches) ? raw.stopwatches : [])
    .filter((w) => w && typeof w.id === 'string')
    .map((w) => ({
      id: w.id,
      name: String(w.name ?? 'Stopwatch'),
      totalMs: Math.max(0, Number(w.totalMs) || 0),
      createdAt: Number(w.createdAt) || Date.now(),
    }));
  const ids = new Set(s.stopwatches.map((w) => w.id));
  const linkList = (v) => (Array.isArray(v) ? v : []).filter((id) => ids.has(id));
  s.timers = (Array.isArray(raw.timers) ? raw.timers : [])
    .filter((t) => t && typeof t.id === 'string')
    .map((t) => ({
      id: t.id,
      name: String(t.name ?? 'Timer'),
      // `durationMs` / `creditedMs` are from before interval timers existed.
      workMs: Math.max(1000, Number(t.workMs ?? t.durationMs) || 0),
      restMs: Math.max(0, Number(t.restMs) || 0),
      reps: Math.min(99, Math.max(1, Math.floor(Number(t.reps) || 1))),
      stopwatchIds: linkList(t.stopwatchIds),
      restStopwatchIds: linkList(t.restStopwatchIds),
      ringtone: typeof t.ringtone === 'string' ? t.ringtone : DEFAULT_RINGTONE,
      status: ['idle', 'running', 'paused', 'done'].includes(t.status) ? t.status : 'idle',
      elapsedMs: Math.max(0, Number(t.elapsedMs) || 0),
      runStartedAt: t.runStartedAt == null ? null : Number(t.runStartedAt),
      creditedWorkMs: Math.max(0, Number(t.creditedWorkMs ?? t.creditedMs) || 0),
      creditedRestMs: Math.max(0, Number(t.creditedRestMs) || 0),
      createdAt: Number(t.createdAt) || Date.now(),
    }));
  for (const t of s.timers) {
    if (t.status === 'running' && !Number.isFinite(t.runStartedAt)) t.status = 'paused';
  }
  const isDay = (k) => /^\d{4}-\d{2}-\d{2}$/.test(k);
  for (const [k, d] of Object.entries(raw.log && typeof raw.log === 'object' ? raw.log : {})) {
    const workMs = Math.max(0, Number(d?.workMs) || 0);
    if (!isDay(k) || !workMs) continue;
    s.log[k] = { workMs, firstStart: Number(d.firstStart) || null, lastEnd: Number(d.lastEnd) || null };
  }
  for (const [k, v] of Object.entries(raw.commitments && typeof raw.commitments === 'object' ? raw.commitments : {})) {
    const ms = Math.max(0, Number(v) || 0);
    if (isDay(k) && ms) s.commitments[k] = ms;
  }
  s.promptedDay = typeof raw.promptedDay === 'string' ? raw.promptedDay : '';
  s.sessions = (Array.isArray(raw.sessions) ? raw.sessions : [])
    .filter((x) => x && typeof x.id === 'string' && Number(x.end))
    .map((x) => ({
      id: x.id,
      timerName: String(x.timerName ?? 'Timer').slice(0, 60),
      end: Number(x.end),
      workMs: Math.max(0, Number(x.workMs) || 0),
      focus: [1, 2, 3].includes(Number(x.focus)) ? Number(x.focus) : null,
      place: String(x.place ?? '').trim().slice(0, 40),
    }));
  for (const [k, v] of Object.entries(raw.distractions && typeof raw.distractions === 'object' ? raw.distractions : {})) {
    const n = Math.max(0, Math.floor(Number(v) || 0));
    if (isDay(k) && n) s.distractions[k] = n;
  }
  return s;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalize(JSON.parse(raw));
  } catch (err) {
    console.warn('Could not load saved data', err);
  }
  return emptyState();
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('Could not save data', err);
  }
}

const uid = () =>
  (crypto.randomUUID && crypto.randomUUID()) ||
  Date.now().toString(36) + Math.random().toString(36).slice(2);

const findStopwatch = (id) => state.stopwatches.find((w) => w.id === id);

// ---------------------------------------------------------------------------
// Timer engine

const totalLength = (t) => t.reps * t.workMs + (t.reps - 1) * t.restMs;

function timerElapsed(t, now = Date.now()) {
  let e = t.elapsedMs;
  if (t.status === 'running') e += Math.max(0, now - t.runStartedAt);
  return Math.min(e, totalLength(t));
}

/** How much of the first `e` ms of the sequence was work (the rest was rest). */
function workWithin(t, e) {
  const cycle = t.workMs + t.restMs;
  const full = Math.floor(e / cycle);
  return full * t.workMs + Math.min(e - full * cycle, t.workMs);
}

/** Where in the sequence the timer is after `e` ms. */
function phaseAt(t, e) {
  if (e >= totalLength(t)) return { kind: 'done', round: t.reps, segment: t.reps * 2 - 1, remaining: 0, length: t.workMs };
  const cycle = t.workMs + t.restMs;
  const idx = Math.floor(e / cycle);
  const within = e - idx * cycle;
  return within < t.workMs
    ? { kind: 'work', round: idx + 1, segment: idx * 2, remaining: t.workMs - within, length: t.workMs }
    : { kind: 'rest', round: idx + 1, segment: idx * 2 + 1, remaining: cycle - within, length: t.restMs };
}

function credit(ids, ms) {
  for (const id of ids) {
    const w = findStopwatch(id);
    if (w) w.totalMs += ms;
  }
}

// ---------------------------------------------------------------------------
// Lock-in history: when work time happened, split into calendar days

const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const keyToDate = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const nextMidnight = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); };

/** Record that work happened between wall-clock times a and b. */
function logWork(a, b) {
  while (a < b) {
    const end = Math.min(b, nextMidnight(a));
    const k = dayKey(a);
    const d = (state.log[k] ||= { workMs: 0, firstStart: null, lastEnd: null });
    d.workMs += end - a;
    d.firstStart = d.firstStart == null ? a : Math.min(d.firstStart, a);
    d.lastEnd = d.lastEnd == null ? end : Math.max(d.lastEnd, end);
    a = end;
  }
}

/** Calls fn(a, b) for each work stretch of the sequence between elapsed e0 and e1. */
function forEachWorkRange(t, e0, e1, fn) {
  const cycle = t.workMs + t.restMs;
  for (let c = Math.floor(e0 / cycle); c * cycle < e1; c++) {
    const a = Math.max(e0, c * cycle);
    const b = Math.min(e1, c * cycle + t.workMs);
    if (b > a) fn(a, b);
  }
}

/** Credit uncredited run time to linked stopwatches. Returns true if the timer just finished. */
function settle(t, now = Date.now()) {
  const elapsed = timerElapsed(t, now);
  // Log the work done since the last settle. Within the current run, elapsed
  // time maps linearly onto the wall clock, even if the app was closed.
  const settled = t.creditedWorkMs + t.creditedRestMs;
  if (t.status === 'running' && elapsed > settled) {
    const base = t.runStartedAt - t.elapsedMs;
    forEachWorkRange(t, Math.max(settled, t.elapsedMs), elapsed, (a, b) => logWork(base + a, base + b));
  }
  const work = workWithin(t, elapsed);
  const rest = elapsed - work;
  if (work > t.creditedWorkMs) {
    credit(t.stopwatchIds, work - t.creditedWorkMs);
    t.creditedWorkMs = work;
  }
  if (rest > t.creditedRestMs) {
    credit(t.restStopwatchIds, rest - t.creditedRestMs);
    t.creditedRestMs = rest;
  }
  if (t.status === 'running' && elapsed >= totalLength(t)) {
    t.status = 'done';
    t.elapsedMs = totalLength(t);
    t.runStartedAt = null;
    return true;
  }
  return false;
}

function resetRun(t) {
  t.status = 'idle';
  t.elapsedMs = 0;
  t.creditedWorkMs = 0;
  t.creditedRestMs = 0;
  t.runStartedAt = null;
}

function startTimer(t) {
  settle(t);
  if (t.status === 'done') resetRun(t);
  if (t.status === 'running') return;
  t.status = 'running';
  t.runStartedAt = Date.now();
}

function pauseTimer(t) {
  if (t.status !== 'running') return;
  const now = Date.now();
  if (settle(t, now)) return; // it finished at the same moment
  t.elapsedMs = timerElapsed(t, now);
  t.runStartedAt = null;
  t.status = 'paused';
}

function resetTimer(t) {
  settle(t); // time already run stays on the stopwatches
  resetRun(t);
}

// ---------------------------------------------------------------------------
// Formatting

function fmtClock(ms, { alwaysHours = false } = {}) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 || alwaysHours ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtDuration(ms) {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || !parts.length) parts.push(`${s}s`);
  return parts.join(' ');
}

// Remaining time rounds up so a timer shows 00:01 until it truly hits zero.
const fmtRemaining = (ms) => fmtClock(Math.ceil(ms / 1000) * 1000);

const isInterval = (t) => t.reps > 1 || t.restMs > 0;

function describeTimer(t) {
  if (!isInterval(t)) return `${fmtDuration(t.workMs)} timer`;
  const parts = [`${fmtDuration(t.workMs)} work`];
  if (t.restMs && t.reps > 1) parts.push(`${fmtDuration(t.restMs)} rest`);
  parts.push(`${t.reps} round${t.reps === 1 ? '' : 's'}`);
  return `${parts.join(' · ')} — ${fmtDuration(totalLength(t))} total`;
}

// ---------------------------------------------------------------------------
// DOM helpers

const $ = (sel, root = document) => root.querySelector(sel);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

// ---------------------------------------------------------------------------
// Rendering

const timerList = $('#timer-list');
const stopwatchList = $('#stopwatch-list');

function render() {
  renderTimers();
  renderBuiltins();
  renderStopwatches();
  renderDashboard();
  updateLive();
  renderFocusMode();
}

function renderTimers() {
  timerList.replaceChildren(
    ...state.timers.map((t) => {
      const work = t.stopwatchIds.map(findStopwatch).filter(Boolean);
      const rest = t.restStopwatchIds.map(findStopwatch).filter(Boolean);
      const primary =
        t.status === 'running'
          ? el('button', { class: 'btn', onclick: () => act(t, pauseTimer), text: 'Pause' })
          : el('button', {
              class: 'btn go',
              onclick: () => act(t, startTimer),
              text: t.status === 'paused' ? 'Resume' : t.status === 'done' ? 'Restart' : 'Start',
            });
      return el(
        'article',
        { class: `card timer ${t.status}`, 'data-timer': t.id },
        el('div', { class: 'card-top' },
          el('h3', { class: 'card-name', text: t.name }),
          el('span', { class: `status-dot ${t.status}`, 'data-status': '' })
        ),
        el('div', { class: 'big-time', 'data-remaining': '' }),
        isInterval(t) ? el('p', { class: 'phase', 'data-phase': '' }) : null,
        el('p', { class: 'sub', text: describeTimer(t) }),
        el('div', { class: 'progress' }, el('span', { 'data-progress': '' })),
        el('div', { class: 'chips' },
          // Every timer's work time feeds the built-in lock-in totals.
          el('span', { class: 'chip', text: '→ Lock-in totals' }),
          work.map((w) => el('span', { class: 'chip', text: `→ ${w.name}` })),
          rest.map((w) => el('span', { class: 'chip rest', text: `rest → ${w.name}` }))
        ),
        el('div', { class: 'actions' },
          primary,
          el('button', {
            class: 'btn',
            onclick: () => act(t, resetTimer),
            disabled: t.status === 'idle',
            text: 'Reset',
          }),
          el('button', { class: 'btn', onclick: () => openTimerDialog(t), text: 'Edit' }),
          el('button', { class: 'btn danger', onclick: () => deleteTimer(t), text: 'Delete' })
        )
      );
    })
  );
  $('#timer-empty').hidden = state.timers.length > 0;
}

function renderStopwatches() {
  stopwatchList.replaceChildren(
    ...state.stopwatches.map((w) => {
      const chips = [];
      for (const t of state.timers) {
        if (t.stopwatchIds.includes(w.id)) chips.push(el('span', { class: 'chip', text: `← ${t.name}` }));
        if (t.restStopwatchIds.includes(w.id)) chips.push(el('span', { class: 'chip rest', text: `← ${t.name} (rest)` }));
      }
      return el(
        'article',
        { class: 'card stopwatch', 'data-stopwatch': w.id },
        el('div', { class: 'card-top' },
          el('h3', { class: 'card-name', text: w.name }),
          el('span', { class: 'status-dot', 'data-status': '' })
        ),
        el('div', { class: 'big-time', 'data-total': '' }),
        el('p', { class: 'sub', 'data-total-words': '' }),
        el('div', { class: 'chips' },
          chips.length ? chips : el('span', { class: 'chip', text: 'No timers linked yet' })
        ),
        el('div', { class: 'actions' },
          el('button', { class: 'btn', onclick: () => openStopwatchDialog(w), text: 'Edit' }),
          el('button', { class: 'btn', onclick: () => resetStopwatch(w), text: 'Reset' }),
          el('button', { class: 'btn danger', onclick: () => deleteStopwatch(w), text: 'Delete' })
        )
      );
    })
  );
  $('#stopwatch-empty').hidden = state.stopwatches.length > 0;
}

// Built-in lock-in totals. They read straight from the day log, so they count
// all work time once and start over automatically when the period ends.
const BUILTINS = [
  { kind: 'day', name: 'Daily lock in', resets: () => 'Resets at midnight' },
  { kind: 'week', name: 'Weekly lock in', resets: () => 'Resets Sunday at midnight' },
  { kind: 'month', name: 'Monthly lock in', resets: (now) => `Resets at the end of ${new Date(now).toLocaleDateString(undefined, { month: 'long' })}` },
];

function renderBuiltins() {
  $('#builtin-list').replaceChildren(
    ...BUILTINS.map((b) =>
      el('article', { class: 'card stopwatch builtin', 'data-builtin': b.kind },
        el('div', { class: 'card-top' },
          el('h3', { class: 'card-name', text: b.name }),
          el('span', { class: 'status-dot', 'data-status': '' })
        ),
        el('div', { class: 'big-time', 'data-total': '' }),
        el('p', { class: 'sub' }, el('span', { class: 'auto-badge', text: 'auto' }), el('span', { 'data-resets': '' }))
      )
    )
  );
}

/** Is any timer in a work stretch right now? */
const anyWorking = (now) =>
  state.timers.some((t) => t.status === 'running' && phaseAt(t, timerElapsed(t, now)).kind === 'work');

/** Is stopwatch `w` gaining time right now? */
function isCounting(w, now) {
  return state.timers.some((t) => {
    if (t.status !== 'running') return false;
    const kind = phaseAt(t, timerElapsed(t, now)).kind;
    return (kind === 'work' && t.stopwatchIds.includes(w.id)) || (kind === 'rest' && t.restStopwatchIds.includes(w.id));
  });
}

/** Update only the ticking numbers so buttons keep focus between ticks. */
function updateLive(now = Date.now()) {
  for (const t of state.timers) {
    const card = timerList.querySelector(`[data-timer="${CSS.escape(t.id)}"]`);
    if (!card) continue;
    const p = phaseAt(t, timerElapsed(t, now));
    const phaseKind = t.status === 'idle' ? 'work' : p.kind;
    card.classList.toggle('work', phaseKind === 'work');
    card.classList.toggle('rest', phaseKind === 'rest');
    $('[data-remaining]', card).textContent =
      t.status === 'idle' ? fmtClock(t.workMs) : fmtRemaining(p.remaining);
    $('[data-progress]', card).style.width =
      t.status === 'done' ? '100%' : `${((p.length - (t.status === 'idle' ? p.length : p.remaining)) / p.length) * 100}%`;
    const phaseEl = $('[data-phase]', card);
    if (phaseEl) {
      phaseEl.textContent =
        t.status === 'done'
          ? `All ${t.reps} round${t.reps === 1 ? '' : 's'} complete`
          : `${phaseKind === 'rest' ? 'Rest' : 'Work'} · round ${t.status === 'idle' ? 1 : p.round} of ${t.reps}`;
    }
    const dot = $('[data-status]', card);
    const resting = t.status === 'running' && p.kind === 'rest';
    dot.className = `status-dot ${resting ? 'resting' : t.status}`;
    dot.textContent = resting
      ? 'Resting'
      : { idle: 'Ready', running: 'Running', paused: 'Paused', done: 'Done' }[t.status];
  }
  for (const w of state.stopwatches) {
    const card = stopwatchList.querySelector(`[data-stopwatch="${CSS.escape(w.id)}"]`);
    if (!card) continue;
    const running = isCounting(w, now);
    $('[data-total]', card).textContent = fmtClock(w.totalMs, { alwaysHours: true });
    $('[data-total-words]', card).textContent = describeTotal(w.totalMs);
    const dot = $('[data-status]', card);
    dot.className = `status-dot${running ? ' running' : ''}`;
    dot.textContent = running ? 'Counting' : 'Idle';
  }
  const working = anyWorking(now);
  for (const b of BUILTINS) {
    const card = $(`[data-builtin="${b.kind}"]`);
    if (!card) continue;
    $('[data-total]', card).textContent = fmtClock(periodTotal(b.kind, now), { alwaysHours: true });
    $('[data-resets]', card).textContent = b.resets(now);
    const dot = $('[data-status]', card);
    dot.className = `status-dot${working ? ' running' : ''}`;
    dot.textContent = working ? 'Counting' : 'Idle';
  }
  updateToday(now);
  updateFocusMode(now);
}

function describeTotal(ms) {
  const hours = ms / 3_600_000;
  if (hours >= 24) return `${(hours / 24).toFixed(1)} days total`;
  if (hours >= 1) return `${hours.toFixed(1)} hours total`;
  return `${Math.floor(ms / 60000)} minutes total`;
}

// ---------------------------------------------------------------------------
// Periods & stats

const weekKey = (k) => { const d = keyToDate(k); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return dayKey(d.getTime()); };
const monthKey = (k) => k.slice(0, 7);
const dayWork = (k) => state.log[k]?.workMs || 0;

function periodTotal(kind, now = Date.now()) {
  const today = dayKey(now);
  if (kind === 'day') return dayWork(today);
  const match = kind === 'week' ? ((k) => weekKey(k) === weekKey(today)) : ((k) => monthKey(k) === monthKey(today));
  let sum = 0;
  for (const [k, d] of Object.entries(state.log)) if (match(k)) sum += d.workMs;
  return sum;
}

/** Group the day log into weeks or months: [{ key, total, days }] sorted oldest first. */
function groupLog(keyFn) {
  const groups = new Map();
  for (const [k, d] of Object.entries(state.log)) {
    const g = keyFn(k);
    const cur = groups.get(g) || { key: g, total: 0, days: 0 };
    cur.total += d.workMs;
    cur.days += d.workMs > 0 ? 1 : 0;
    groups.set(g, cur);
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Mean / median / max / min over items with value > 0. */
function stats(items) {
  const xs = items.filter((i) => i.value > 0);
  if (!xs.length) return null;
  const sorted = [...xs].sort((a, b) => a.value - b.value);
  const mid = sorted.length / 2;
  const median = sorted.length % 2 ? sorted[Math.floor(mid)].value : (sorted[mid - 1].value + sorted[mid].value) / 2;
  return {
    n: xs.length,
    total: xs.reduce((s, i) => s + i.value, 0),
    mean: xs.reduce((s, i) => s + i.value, 0) / xs.length,
    median,
    max: sorted[sorted.length - 1],
    min: sorted[0],
  };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fmtHM = (ms) => {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${pad2(m % 60)}m`;
};
const fmtTimeOfDay = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtMinuteOfDay = (min) => fmtTimeOfDay(new Date(2000, 0, 1, 0, Math.round(min)).getTime());
const fmtDay = (k, opts = { weekday: 'short', month: 'short', day: 'numeric' }) => keyToDate(k).toLocaleDateString(undefined, opts);
const fmtDayLong = (k) => fmtDay(k, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const fmtWeek = (k) => {
  const end = keyToDate(k); end.setDate(end.getDate() + 6);
  return `${fmtDay(k, { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
};
const fmtMonth = (k) => keyToDate(`${k}-01`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
const minuteOfDay = (ms) => { const d = new Date(ms); return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60; };

function addDays(k, n) { const d = keyToDate(k); d.setDate(d.getDate() + n); return dayKey(d.getTime()); }

// A session that runs past midnight is split, so the day before "ends" and the
// day after "starts" at exactly midnight. Those aren't real start/finish times.
const startCarriedOver = (k) => state.log[k]?.firstStart === keyToDate(k).getTime() && state.log[addDays(k, -1)]?.lastEnd === state.log[k].firstStart;
const endCarriedOver = (k) => state.log[k]?.lastEnd === keyToDate(addDays(k, 1)).getTime() && state.log[addDays(k, 1)]?.firstStart === state.log[k].lastEnd;

// For averages and earliest/latest, times before 4 AM count as late the night before.
const NIGHT_MINUTES = 240;
const rhythmMinutes = (m) => (m < NIGHT_MINUTES ? m + 1440 : m);

/** Commitment outcome for a day: 'met', 'missed', 'pending' (today, not yet met) or null (none set). */
function commitmentResult(k, today) {
  const c = state.commitments[k];
  if (!c) return null;
  if (dayWork(k) >= c) return 'met';
  return k === today ? 'pending' : 'missed';
}

/** Days in a row (ending today, or yesterday if today isn't done yet) where test(day) holds. */
function currentStreak(today, test, todayCounts) {
  let k = todayCounts(today) ? today : addDays(today, -1);
  let n = 0;
  while (test(k)) { n++; k = addDays(k, -1); }
  return n;
}

function longestStreak(keys, test) {
  if (!keys.length) return 0;
  const sorted = [...keys].sort();
  let best = 0, run = 0, prev = null;
  for (const k of sorted) {
    if (!test(k)) { run = 0; prev = k; continue; }
    run = prev && addDays(prev, 1) === k && run ? run + 1 : 1;
    best = Math.max(best, run);
    prev = k;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Dashboard rendering

const tile = (label, value, note) =>
  el('div', { class: 'tile' },
    el('div', { class: 'tile-label', text: label }),
    el('div', { class: 'tile-value', text: value }),
    note ? el('div', { class: 'tile-note', text: note }) : null
  );

function statTiles(s, unit, fmtLabel) {
  if (!s) return [el('p', { class: 'empty-note', text: 'No locked-in time yet — run a timer and it shows up here.' })];
  return [
    tile(`Average per ${unit}`, fmtHM(s.mean), `across ${s.n} ${unit}${s.n === 1 ? '' : 's'} studied`),
    tile('Median', fmtHM(s.median)),
    tile('Best', fmtHM(s.max.value), fmtLabel(s.max.key)),
    tile('Lowest', fmtHM(s.min.value), fmtLabel(s.min.key)),
    tile('Total', fmtHM(s.total)),
  ];
}

function table(head, rows) {
  if (!rows.length) return [];
  return [
    el('thead', {}, el('tr', {}, head.map((h) => el('th', { text: h })))),
    el('tbody', {}, rows.map((r) => el('tr', {}, r.map((c) => (c instanceof Node ? el('td', {}, c) : el('td', { text: c })))))),
  ];
}

/**
 * Single-series bar chart with an optional marker per bar (the commitment).
 * items: [{ label, value, marker?, current?, tip }]
 */
function barChart(items, { markerLabel } = {}) {
  if (!items.some((i) => i.value > 0 || i.marker)) return [];
  const top = Math.max(...items.map((i) => Math.max(i.value, i.marker || 0)));
  const stepH = [0.5, 1, 2, 3, 4, 6, 8, 12, 24, 48, 96, 168, 336].find((h) => top / 3_600_000 / h <= 4) || 672;
  const max = Math.max(stepH * 3_600_000, Math.ceil(top / (stepH * 3_600_000)) * stepH * 3_600_000);
  const ticks = [];
  for (let v = stepH * 3_600_000; v <= max + 1; v += stepH * 3_600_000) ticks.push(v);
  const pct = (v) => `${(v / max) * 100}%`;
  // About six labels, counted back from the newest bar so the last one is always shown.
  const labelEvery = Math.ceil(items.length / 6);
  const plot = el('div', { class: 'chart-plot' },
    ticks.map((v) => el('div', { class: 'chart-grid', style: `bottom:${pct(v)}` })),
    items.map((i) =>
      el('div', {
        class: `chart-col${i.current ? ' current' : ''}`,
        tabindex: '0',
        'data-tip': i.tip,
        'aria-label': i.tip.replace(/\n/g, ', '),
      },
        el('div', { class: 'chart-bar', style: `height:${pct(i.value)}` }),
        i.marker ? el('div', { class: 'chart-mark', style: `bottom:${pct(i.marker)}` }) : null
      )
    )
  );
  const hasCurrent = items.some((i) => i.current && i.value > 0);
  return [
    el('div', { class: 'chart' },
      el('div', { class: 'chart-y' }, ticks.map((v) => el('span', { style: `bottom:${pct(v)};transform:translateY(50%)`, text: fmtHM(v).replace(' 00m', '') }))),
      plot,
      el('div', { class: 'chart-x' }, items.map((i, idx) => el('span', { text: (items.length - 1 - idx) % labelEvery === 0 ? i.label : '' })))
    ),
    el('div', { class: 'chart-legend' },
      el('span', {}, el('i', { class: 'sw-bar' }), 'Locked in'),
      hasCurrent ? el('span', {}, el('i', { class: 'sw-cur' }), 'In progress') : null,
      markerLabel && items.some((i) => i.marker) ? el('span', {}, el('i', { class: 'sw-mark' }), markerLabel) : null
    ),
  ];
}

// One shared tooltip for every chart (hover, keyboard focus, or tap).
const chartTip = $('#chart-tip');
function showTip(col) {
  const [first, ...rest] = col.dataset.tip.split('\n');
  chartTip.replaceChildren(el('strong', { text: first }), ...rest.map((line) => el('div', { text: line })));
  chartTip.hidden = false;
  const r = col.getBoundingClientRect();
  const w = chartTip.offsetWidth, h = chartTip.offsetHeight;
  chartTip.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2))}px`;
  chartTip.style.top = `${Math.max(8, r.top - h - 8)}px`;
}
const hideTip = () => { chartTip.hidden = true; };
document.addEventListener('pointerover', (e) => { const c = e.target.closest?.('[data-tip]'); if (c) showTip(c); });
document.addEventListener('pointerout', (e) => { if (e.target.closest?.('[data-tip]')) hideTip(); });
document.addEventListener('focusin', (e) => { if (e.target.dataset?.tip) showTip(e.target); });
document.addEventListener('focusout', (e) => { if (e.target.dataset?.tip) hideTip(); });
window.addEventListener('scroll', hideTip, { passive: true });

function renderDashboard(now = Date.now()) {
  lastDashboard = now;
  hideTip();
  const today = dayKey(now);
  // Keep each table's scroll position across re-renders.
  const scroll = {};
  for (const w of document.querySelectorAll('[data-scroll]')) scroll[w.dataset.scroll] = w.scrollTop;

  // --- Days
  const dayKeys = Object.keys(state.log).filter((k) => dayWork(k) > 0).sort();
  $('#day-stats').replaceChildren(
    ...statTiles(stats(dayKeys.map((k) => ({ key: k, value: dayWork(k) }))), 'day', fmtDayLong),
    ...(dayKeys.length
      ? [tile('Days studied', `${dayKeys.length}`, `of ${Math.round((keyToDate(today) - keyToDate(dayKeys[0])) / 86_400_000) + 1} days since ${fmtDay(dayKeys[0])}`)]
      : [])
  );
  const last30 = Array.from({ length: 30 }, (_, i) => addDays(today, i - 29));
  $('#day-chart').replaceChildren(...barChart(last30.map((k) => {
    const c = state.commitments[k];
    const lines = [fmtDayLong(k), `Locked in: ${fmtHM(dayWork(k))}`];
    if (c) lines.push(`Commitment: ${fmtHM(c)} — ${{ met: 'met', missed: 'missed', pending: 'in progress' }[commitmentResult(k, today)]}`);
    return { label: fmtDay(k, { month: 'numeric', day: 'numeric' }), value: dayWork(k), marker: c, current: k === today, tip: lines.join('\n') };
  }), { markerLabel: 'Commitment' }));
  const tableDays = [...new Set([...dayKeys, ...Object.keys(state.commitments)])].sort().reverse();
  $('#day-table').replaceChildren(...table(
    ['Date', 'Locked in', 'Started', 'Ended', 'Commitment', 'Met?'],
    tableDays.map((k) => {
      const d = state.log[k];
      const working = k === today && anyWorking(now);
      return [
        fmtDayLong(k),
        fmtHM(dayWork(k)),
        d?.firstStart ? fmtTimeOfDay(d.firstStart) + (startCarriedOver(k) ? ' (cont.)' : '') : '—',
        working ? 'still going' : d?.lastEnd ? fmtTimeOfDay(d.lastEnd) + (endCarriedOver(k) ? ' (cont.)' : '') : '—',
        state.commitments[k] ? fmtHM(state.commitments[k]) : '—',
        resultCell(commitmentResult(k, today)),
      ];
    })
  ));

  // --- Weeks
  const weeks = groupLog(weekKey);
  const curWeek = weekKey(today);
  $('#week-stats').replaceChildren(...statTiles(stats(weeks.map((w) => ({ key: w.key, value: w.total }))), 'week', (k) => `Week of ${fmtWeek(k)}`));
  const last12w = Array.from({ length: 12 }, (_, i) => addDays(curWeek, (i - 11) * 7));
  $('#week-chart').replaceChildren(...barChart(last12w.map((k) => {
    const w = weeks.find((x) => x.key === k);
    return { label: fmtDay(k, { month: 'numeric', day: 'numeric' }), value: w?.total || 0, current: k === curWeek, tip: `Week of ${fmtWeek(k)}\nLocked in: ${fmtHM(w?.total || 0)}\nDays studied: ${w?.days || 0}` };
  })));
  $('#week-table').replaceChildren(...table(
    ['Week', 'Locked in', 'Days studied', 'Avg per study day'],
    [...weeks].reverse().filter((w) => w.total > 0).map((w) => [fmtWeek(w.key) + (w.key === curWeek ? ' (this week)' : ''), fmtHM(w.total), `${w.days}`, fmtHM(w.total / Math.max(1, w.days))])
  ));

  // --- Months
  const months = groupLog(monthKey);
  const curMonth = monthKey(today);
  $('#month-stats').replaceChildren(...statTiles(stats(months.map((m) => ({ key: m.key, value: m.total }))), 'month', fmtMonth));
  const last12m = Array.from({ length: 12 }, (_, i) => { const d = keyToDate(today); return dayKey(new Date(d.getFullYear(), d.getMonth() - 11 + i, 1).getTime()).slice(0, 7); });
  $('#month-chart').replaceChildren(...barChart(last12m.map((k) => {
    const m = months.find((x) => x.key === k);
    return { label: keyToDate(`${k}-01`).toLocaleDateString(undefined, { month: 'short' }), value: m?.total || 0, current: k === curMonth, tip: `${fmtMonth(k)}\nLocked in: ${fmtHM(m?.total || 0)}\nDays studied: ${m?.days || 0}` };
  })));
  $('#month-table').replaceChildren(...table(
    ['Month', 'Locked in', 'Days studied', 'Avg per study day'],
    [...months].reverse().filter((m) => m.total > 0).map((m) => [fmtMonth(m.key) + (m.key === curMonth ? ' (this month)' : ''), fmtHM(m.total), `${m.days}`, fmtHM(m.total / Math.max(1, m.days))])
  ));

  // --- Commitments
  const committed = Object.keys(state.commitments).sort();
  const decided = committed.filter((k) => commitmentResult(k, today) !== 'pending');
  const met = committed.filter((k) => commitmentResult(k, today) === 'met');
  const isMet = (k) => commitmentResult(k, today) === 'met';
  $('#commit-stats').replaceChildren(
    ...(committed.length
      ? [
          tile('Days met', `${met.length} of ${decided.length}`, decided.length ? `${Math.round((met.length / decided.length) * 100)}% of committed days` : 'today still in progress'),
          tile('Current streak', plural(currentStreak(today, isMet, isMet), 'day'), 'meeting your commitment'),
          tile('Longest streak', plural(longestStreak(committed, isMet), 'day')),
          tile('Average commitment', fmtHM(committed.reduce((s, k) => s + state.commitments[k], 0) / committed.length)),
        ]
      : [el('p', { class: 'empty-note', text: 'No commitments yet. Set one for today in the Today section above.' })])
  );
  $('#commit-table').replaceChildren(...table(
    ['Date', 'Committed', 'Locked in', 'Result'],
    [...committed].reverse().map((k) => [fmtDayLong(k), fmtHM(state.commitments[k]), fmtHM(dayWork(k)), resultCell(commitmentResult(k, today))])
  ));

  // --- Streaks & rhythm
  const studied = (k) => dayWork(k) > 0;
  const startKeys = dayKeys.filter((k) => state.log[k].firstStart && !startCarriedOver(k));
  const endKeys = dayKeys.filter((k) => state.log[k].lastEnd && !endCarriedOver(k) && !(k === today && anyWorking(now)));
  const startMin = (k) => rhythmMinutes(minuteOfDay(state.log[k].firstStart));
  // Minutes since that day's midnight, so ending at midnight is 24:00, not 0:00.
  const endMin = (k) => rhythmMinutes((state.log[k].lastEnd - keyToDate(k).getTime()) / 60000);
  const pick = (keys, f, better) => keys.reduce((a, b) => (a == null || better(f(b), f(a)) ? b : a), null);
  const earliestStart = pick(startKeys, startMin, (x, y) => x < y);
  const latestEnd = pick(endKeys, endMin, (x, y) => x > y);
  const avg = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const cur = currentStreak(today, studied, studied);
  $('#habit-stats').replaceChildren(
    ...(dayKeys.length
      ? [
          tile('Current streak', plural(cur, 'day'), 'with any locked-in time'),
          tile('Longest streak', plural(longestStreak(dayKeys, studied), 'day')),
          startKeys.length ? tile('Average start', fmtMinuteOfDay(avg(startKeys.map(startMin)))) : null,
          endKeys.length ? tile('Average finish', fmtMinuteOfDay(avg(endKeys.map(endMin)))) : null,
          earliestStart ? tile('Earliest start', fmtTimeOfDay(state.log[earliestStart].firstStart), fmtDayLong(earliestStart)) : null,
          latestEnd ? tile('Latest finish', fmtTimeOfDay(state.log[latestEnd].lastEnd), fmtDayLong(latestEnd)) : null,
        ]
      : [el('p', { class: 'empty-note', text: 'Streaks and start/finish times appear once you have locked-in time.' })])
  );

  renderHeatmap(today);
  renderFocusStats();

  for (const w of document.querySelectorAll('[data-scroll]')) w.scrollTop = scroll[w.dataset.scroll] || 0;
  updateToday(now);
}

// --- Calendar heatmap: last 26 weeks, one square per day, Monday at the top.
const HM_LEVELS = [0, 1, 2, 3]; // hours: >0 → l1, ≥1 → l2, ≥2 → l3, ≥3 → l4
function heatLevel(ms) {
  if (ms <= 0) return 0;
  const h = ms / 3_600_000;
  return h >= 3 ? 4 : h >= 2 ? 3 : h >= 1 ? 2 : 1;
}

function renderHeatmap(today) {
  // As many weeks as fit (up to a year); 26 when the tab is hidden and has no width.
  const width = $('#heatmap').clientWidth;
  const weeks = width ? Math.max(12, Math.min(53, Math.floor((width - 34) / 17))) : 26;
  const first = addDays(weekKey(today), -(weeks - 1) * 7);
  const cells = [];
  const months = [];
  let lastMonth = '';
  let lastLabelAt = -9;
  for (let w = 0; w < weeks; w++) {
    const monday = addDays(first, w * 7);
    const m = monthKey(monday);
    // Label a month at its first week, if there's room since the previous label.
    const label = m !== lastMonth && w - lastLabelAt >= 3;
    months.push(el('span', { text: label ? keyToDate(monday).toLocaleDateString(undefined, { month: 'short' }) : '' }));
    if (label) lastLabelAt = w;
    lastMonth = m;
    for (let d = 0; d < 7; d++) {
      const k = addDays(monday, d);
      if (k > today) { cells.push(el('div', { class: 'hm-cell future' })); continue; }
      const work = dayWork(k);
      const result = commitmentResult(k, today);
      const lines = [fmtDayLong(k), work ? `Locked in: ${fmtHM(work)}` : 'No study time'];
      if (state.commitments[k]) lines.push(`Commitment: ${fmtHM(state.commitments[k])} — ${{ met: 'met', missed: 'missed', pending: 'in progress' }[result]}`);
      cells.push(el('div', {
        class: `hm-cell l${heatLevel(work)}${result === 'met' ? ' met' : ''}${k === today ? ' today' : ''}`,
        tabindex: '0',
        'data-tip': lines.join('\n'),
        'aria-label': lines.join(', '),
      }));
    }
  }
  const dayNames = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'];
  const wrap = $('#heatmap');
  wrap.replaceChildren(
    el('div', { class: 'heatmap' },
      el('div', { class: 'hm-months' }, months),
      el('div', { class: 'hm-body' },
        el('div', { class: 'hm-days' }, dayNames.map((n) => el('span', { text: n }))),
        el('div', { class: 'hm-grid' }, cells)
      )
    ),
    el('div', { class: 'hm-legend' },
      el('span', { class: 'scale' }, 'Less',
        ...[0, 1, 2, 3, 4].map((l) => el('i', { class: `hm-cell l${l}`, title: ['None', 'Under 1h', '1–2h', '2–3h', '3h+'][l] })),
        'More'),
      el('span', { class: 'scale' }, el('i', { class: 'hm-cell l2 met' }), 'Met commitment'),
      el('span', { text: 'Squares: none · under 1h · 1–2h · 2–3h · 3h+' })
    )
  );
}

// --- Focus ratings and places
const FOCUS_LABELS = { 1: '😫 Distracted', 2: '😐 Okay', 3: '🔥 Locked in' };
const avgFocus = (list) => {
  const rated = list.filter((x) => x.focus);
  return rated.length ? rated.reduce((a, x) => a + x.focus, 0) / rated.length : null;
};
const fmtFocus = (v) => (v == null ? '—' : `${v.toFixed(1)} / 3 ${v >= 2.5 ? '🔥' : v >= 1.75 ? '😐' : '😫'}`);

function placeStats() {
  const map = new Map();
  for (const x of state.sessions) {
    if (!x.place) continue;
    const key = x.place.toLowerCase();
    const cur = map.get(key) || { name: x.place, list: [] };
    cur.list.push(x);
    map.set(key, cur);
  }
  return [...map.values()].map((p) => ({
    name: p.name,
    sessions: p.list.length,
    work: p.list.reduce((a, x) => a + x.workMs, 0),
    focus: avgFocus(p.list),
  }));
}

function renderFocusStats() {
  const sessions = state.sessions;
  const places = placeStats().sort((a, b) => b.work - a.work);
  const rated = sessions.filter((x) => x.focus);
  const weekStart = weekKey(dayKey(Date.now()));
  const weekDistractions = Object.entries(state.distractions).filter(([k]) => k >= weekStart).reduce((a, [, n]) => a + n, 0);
  const bestPlace = places.filter((p) => p.focus != null && p.sessions >= 2).sort((a, b) => b.focus - a.focus)[0];
  $('#focus-stats').replaceChildren(
    ...(sessions.length
      ? [
          tile('Average focus', fmtFocus(avgFocus(sessions)), `${rated.length} of ${sessions.length} sessions rated`),
          tile('Locked-in sessions', `${sessions.filter((x) => x.focus === 3).length}`, 'rated 🔥'),
          places[0] ? tile('Most-used place', places[0].name, `${fmtHM(places[0].work)} over ${plural(places[0].sessions, 'session')}`) : null,
          bestPlace ? tile('Best place to focus', bestPlace.name, `average ${bestPlace.focus.toFixed(1)} / 3`) : null,
          tile('Distractions this week', `${weekDistractions}`, 'tapped in focus mode'),
        ]
      : [el('p', { class: 'empty-note', text: 'When a timer finishes you\'ll be asked how focused you were and where you studied. Your answers show up here.' })])
  );
  $('#place-table').replaceChildren(...table(
    ['Place', 'Sessions', 'Work time', 'Avg focus'],
    places.map((p) => [p.name, `${p.sessions}`, fmtHM(p.work), fmtFocus(p.focus)])
  ));
  $('#session-table').replaceChildren(...table(
    ['Finished', 'Timer', 'Work', 'Focus', 'Place'],
    [...sessions].sort((a, b) => b.end - a.end).slice(0, 200).map((x) => [
      `${fmtDay(dayKey(x.end))}, ${fmtTimeOfDay(x.end)}`,
      x.timerName,
      fmtHM(x.workMs),
      x.focus ? FOCUS_LABELS[x.focus] : '—',
      x.place || '—',
    ])
  ));
}

function resultCell(r) {
  if (!r) return '—';
  return el('span', { class: `met-${r === 'met' ? 'yes' : r === 'missed' ? 'no' : 'pending'}`, text: { met: '✓ Met', missed: '✗ Missed', pending: '… In progress' }[r] });
}

/** The "Today" block updates every tick. */
function updateToday(now = Date.now()) {
  const today = dayKey(now);
  const d = state.log[today];
  const work = dayWork(today);
  const working = anyWorking(now);
  const c = state.commitments[today];
  const tilesEl = $('#today-tiles');
  const values = [
    ['Locked in today', fmtClock(work, { alwaysHours: true })],
    ['Started', d?.firstStart ? fmtTimeOfDay(d.firstStart) : '—'],
    ['Ended', working ? 'Still going' : d?.lastEnd ? fmtTimeOfDay(d.lastEnd) : '—'],
    ['Commitment', c ? fmtHM(c) : 'Not set'],
    ['Distractions', `${state.distractions[today] || 0}`],
  ];
  if (tilesEl.children.length !== values.length) tilesEl.replaceChildren(...values.map(([l, v]) => tile(l, v)));
  values.forEach(([, v], i) => { tilesEl.children[i].querySelector('.tile-value').textContent = v; });

  const bar = $('#commit-bar');
  const key = `${today}|${c || 0}|${work >= (c || Infinity)}`;
  if (bar.dataset.key !== key) {
    bar.dataset.key = key;
    bar.replaceChildren(
      c ? el('div', { class: 'progress' }, el('span', { 'data-commit-progress': '' })) : null,
      el('div', { class: 'commit-row' },
        el('span', { 'data-commit-text': '' }),
        el('button', { class: 'btn', text: c ? 'Change commitment' : 'Set today\'s commitment', onclick: () => openCommitDialog() })
      )
    );
  }
  bar.classList.toggle('met', !!c && work >= c);
  const prog = $('[data-commit-progress]', bar);
  if (prog) prog.style.width = `${Math.min(100, (work / c) * 100)}%`;
  updateRing(work, c);
  $('[data-commit-text]', bar).textContent = !c
    ? 'No commitment for today yet.'
    : work >= c
      ? `Commitment met! ${fmtHM(work)} of ${fmtHM(c)}.`
      : `${fmtHM(c - work)} to go (${Math.floor((work / c) * 100)}% of ${fmtHM(c)}).`;
}

/** Ring around the big clock: fills toward today's commitment. */
let ringKey = '';
function updateRing(work, c) {
  const wrap = $('.ring-wrap');
  const pctDone = c ? Math.min(100, (work / c) * 100) : 0;
  $('#ring-fill').style.strokeDasharray = `${pctDone} 100`;
  wrap.classList.toggle('met', !!c && work >= c);
  wrap.classList.toggle('none', !c);
  const left = c - work;
  const state_ = !c ? 'none' : work >= c ? 'met' : left <= 30 * 60000 ? 'close' : 'open';
  const note = $('#ring-note');
  const text = state_ === 'met' ? `Commitment met! 🎉 ${fmtHM(work)} today`
    : state_ === 'close' ? `Only ${fmtHM(Math.max(60000, left))} to go — almost there!`
    : state_ === 'open' ? `${fmtHM(left)} to go · ${Math.floor(pctDone)}% of ${fmtHM(c)}`
    : '';
  const key = state_ + text;
  if (key === ringKey) return;
  ringKey = key;
  note.className = `ring-note ${state_}`;
  if (state_ === 'none') {
    note.replaceChildren(el('button', { type: 'button', text: "Set today's commitment", onclick: () => openCommitDialog() }));
  } else {
    note.textContent = text;
  }
}

$('#clear-history').addEventListener('click', () => {
  if (!confirm('Clear all dashboard history (daily, weekly and monthly lock-in time, commitments, focus ratings and places)? Your timers and stopwatches are not affected. This can\'t be undone.')) return;
  state.timers.forEach((t) => settle(t));
  state.log = {};
  state.commitments = {};
  state.sessions = [];
  state.distractions = {};
  commit();
});

// ---------------------------------------------------------------------------
// Daily commitment

const commitDialog = $('#commit-dialog');
const commitForm = $('#commit-form');
let commitDay = '';

function openCommitDialog() {
  commitDay = dayKey(Date.now());
  const c = state.commitments[commitDay] || 2 * 3_600_000;
  commitForm.elements.ch.value = Math.floor(c / 3_600_000);
  commitForm.elements.cm.value = Math.round((c % 3_600_000) / 60000);
  $('#commit-date').textContent = keyToDate(commitDay).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  $('#commit-clear').hidden = !state.commitments[commitDay];
  if (!commitDialog.open) commitDialog.showModal();
}

$('#commit-presets').append(
  ...[1, 2, 3, 4, 5, 6, 8].map((h) =>
    el('button', { type: 'button', class: 'btn', text: `${h}h`, onclick: () => { commitForm.elements.ch.value = h; commitForm.elements.cm.value = 0; } })
  )
);

commitForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const h = Math.min(23, Math.max(0, Math.floor(Number(commitForm.elements.ch.value) || 0)));
  const m = Math.min(59, Math.max(0, Math.floor(Number(commitForm.elements.cm.value) || 0)));
  const ms = (h * 60 + m) * 60000;
  if (ms <= 0) {
    commitForm.elements.cm.setCustomValidity('Enter at least 1 minute');
    commitForm.elements.cm.reportValidity();
    commitForm.elements.cm.setCustomValidity('');
    return;
  }
  state.commitments[commitDay] = ms;
  commitDialog.close();
  commit();
});

$('#commit-clear').addEventListener('click', () => {
  delete state.commitments[commitDay];
  commitDialog.close();
  commit();
});

/** Ask for today's commitment the first time the app is opened each day. */
function maybePromptCommitment(now = Date.now()) {
  const today = dayKey(now);
  if (state.promptedDay === today) return;
  state.promptedDay = today;
  saveState();
  if (!state.commitments[today] && !document.querySelector('dialog[open]')) openCommitDialog();
}

// ---------------------------------------------------------------------------
// Clock

let lastClockSecond = -1;
function updateClock(now = Date.now()) {
  const sec = Math.floor(now / 1000);
  if (sec === lastClockSecond) return;
  lastClockSecond = sec;
  const d = new Date(now);
  // Hours:minutes big, seconds and AM/PM smaller.
  const parts = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).formatToParts(d);
  let main = '', secs = '', ampm = '';
  let seenMinute = false;
  for (const p of parts) {
    if (p.type === 'dayPeriod') ampm += p.value;
    else if (p.type === 'second') secs = p.value;
    else if (p.type === 'minute') { main += p.value; seenMinute = true; }
    else if (!seenMinute) main += p.value;
  }
  $('#clock-time').replaceChildren(
    main.trim(),
    el('span', { class: 'sec', text: `:${secs}` }),
    ampm ? el('span', { class: 'ampm', text: ampm.trim() }) : ''
  );
  $('#clock-time').dateTime = d.toISOString();
  $('#clock-date').textContent = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

// ---------------------------------------------------------------------------
// Actions

function act(t, fn) {
  lastTimerId = t.id;
  fn(t);
  if (t.status === 'running') {
    lastSegment.set(t.id, phaseAt(t, timerElapsed(t)).segment);
    preloadRingtone(t.ringtone);
    ensureAudio().then(() => { bookAlarms(t); updateKeepAlive(); });
  } else {
    bookAlarms(t); // cancels anything booked
  }
  commit();
}

function commit() {
  saveState();
  render();
  updateKeepAlive();
}

function deleteTimer(t) {
  if (!confirm(`Delete timer "${t.name}"? Time it already added to stopwatches is kept.`)) return;
  settle(t);
  cancelBooked(t.id);
  state.timers = state.timers.filter((x) => x !== t);
  commit();
}

function resetStopwatch(w) {
  if (!confirm(`Reset "${w.name}" to 0:00:00? This can't be undone.`)) return;
  // Bank any running time first so it isn't credited after the reset.
  state.timers.forEach((t) => settle(t));
  w.totalMs = 0;
  commit();
}

function deleteStopwatch(w) {
  if (!confirm(`Delete stopwatch "${w.name}" and its total of ${fmtClock(w.totalMs, { alwaysHours: true })}?`)) return;
  for (const t of state.timers) {
    settle(t);
    t.stopwatchIds = t.stopwatchIds.filter((id) => id !== w.id);
    t.restStopwatchIds = t.restStopwatchIds.filter((id) => id !== w.id);
  }
  state.stopwatches = state.stopwatches.filter((x) => x !== w);
  commit();
}

function createStopwatch(name) {
  const w = { id: uid(), name: name.trim() || 'Stopwatch', totalMs: 0, createdAt: Date.now() };
  state.stopwatches.push(w);
  return w;
}

// ---------------------------------------------------------------------------
// Timer dialog

const timerDialog = $('#timer-dialog');
const timerForm = $('#timer-form');
let editingTimer = null;
let pendingNewStopwatches = []; // created via "Add" in the dialog, saved only on Save

const LINK_BOXES = ['work-links', 'rest-links'];

function renderLinkBox(boxId, checkedIds) {
  const all = [...state.stopwatches, ...pendingNewStopwatches];
  $(`#${boxId}`).replaceChildren(
    ...(all.length
      ? all.map((w) =>
          el('label', {},
            el('input', { type: 'checkbox', value: w.id, checked: checkedIds.has(w.id) }),
            el('span', { text: w.name }),
            el('span', { class: 'total', text: fmtClock(w.totalMs, { alwaysHours: true }) })
          )
        )
      : [el('p', { class: 'none', text: 'No stopwatches yet — add one below.' })])
  );
}

function checkedValues(box) {
  return new Set([...box.querySelectorAll('input[type=checkbox]:checked')].map((i) => i.value));
}

function readHms(prefix) {
  const clamp = (v, max) => Math.min(max, Math.max(0, Math.floor(Number(v) || 0)));
  const f = timerForm.elements;
  return (clamp(f[prefix + 'h'].value, 99) * 3600 + clamp(f[prefix + 'm'].value, 59) * 60 + clamp(f[prefix + 's'].value, 59)) * 1000;
}

function writeHms(prefix, ms) {
  const total = Math.round(ms / 1000);
  const f = timerForm.elements;
  f[prefix + 'h'].value = Math.floor(total / 3600);
  f[prefix + 'm'].value = Math.floor((total % 3600) / 60);
  f[prefix + 's'].value = total % 60;
}

const readReps = () => Math.min(99, Math.max(1, Math.floor(Number(timerForm.elements.reps.value) || 1)));

function updateTimerSummary() {
  const draft = { workMs: Math.max(1000, readHms('w')), restMs: readHms('r'), reps: readReps() };
  $('#timer-summary').textContent = describeTimer(draft);
  // Rest links only matter when there is rest between rounds.
  $('#rest-links-field').hidden = !(draft.restMs > 0 && draft.reps > 1);
}

function openTimerDialog(t = null) {
  editingTimer = t;
  pendingNewStopwatches = [];
  $('#timer-dialog-title').textContent = t ? 'Edit timer' : 'New timer';
  timerForm.elements.label.value = t ? t.name : '';
  writeHms('w', t ? t.workMs : 20 * 60_000);
  writeHms('r', t ? t.restMs : 0);
  timerForm.elements.reps.value = t ? t.reps : 1;
  $('#duration-hint').hidden = !t || t.status === 'idle';
  for (const input of document.querySelectorAll('[data-quick-add]')) input.value = '';
  // A new timer links its work time to the only stopwatch, if there is just one.
  const initialWork = t ? new Set(t.stopwatchIds) : new Set(state.stopwatches.length === 1 ? [state.stopwatches[0].id] : []);
  renderLinkBox('work-links', initialWork);
  renderLinkBox('rest-links', new Set(t ? t.restStopwatchIds : []));
  renderRingtoneSelect(t ? t.ringtone : DEFAULT_RINGTONE);
  updateTimerSummary();
  timerDialog.showModal();
  if (!t) timerForm.elements.label.focus();
}

timerForm.addEventListener('input', (e) => {
  if (e.target.type === 'number') updateTimerSummary();
});

$('#presets').append(
  ...PRESET_MINUTES.map((min) =>
    el('button', {
      type: 'button',
      class: 'btn',
      text: min >= 60 ? `${min / 60}h` : `${min}m`,
      onclick: () => {
        writeHms('w', min * 60_000);
        updateTimerSummary();
      },
    })
  )
);

for (const btn of document.querySelectorAll('[data-quick-add-btn]')) {
  const boxId = btn.dataset.quickAddBtn;
  const input = $(`[data-quick-add="${boxId}"]`);
  btn.addEventListener('click', () => {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    const checked = Object.fromEntries(LINK_BOXES.map((id) => [id, checkedValues($(`#${id}`))]));
    const w = { id: uid(), name, totalMs: 0, createdAt: Date.now() };
    pendingNewStopwatches.push(w);
    checked[boxId].add(w.id);
    LINK_BOXES.forEach((id) => renderLinkBox(id, checked[id]));
    input.value = '';
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); btn.click(); }
  });
}

timerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const workMs = readHms('w');
  if (workMs < 1000) {
    const s = timerForm.elements.ws;
    s.setCustomValidity('Work time must be at least 1 second');
    s.reportValidity();
    s.setCustomValidity('');
    return;
  }
  const reps = readReps();
  const restMs = reps > 1 ? readHms('r') : 0;
  const name = timerForm.elements.label.value.trim() || 'Timer';
  const workLinks = checkedValues($('#work-links'));
  const restLinks = restMs > 0 ? checkedValues($('#rest-links')) : new Set();

  // Only keep stopwatches made in the dialog if something links to them.
  for (const w of pendingNewStopwatches) {
    if (workLinks.has(w.id) || restLinks.has(w.id)) state.stopwatches.push(w);
  }
  pendingNewStopwatches = [];
  const valid = (set) => [...set].filter((id) => findStopwatch(id));
  const ringtone = timerForm.elements.ringtone.value || DEFAULT_RINGTONE;

  if (editingTimer) {
    const t = editingTimer;
    settle(t); // credit time so far under the old links
    t.name = name;
    t.stopwatchIds = valid(workLinks);
    t.restStopwatchIds = valid(restLinks);
    t.ringtone = ringtone;
    if (workMs !== t.workMs || restMs !== t.restMs || reps !== t.reps) {
      t.workMs = workMs;
      t.restMs = restMs;
      t.reps = reps;
      resetRun(t);
    }
    bookAlarms(t); // length or ringtone may have changed
  } else {
    state.timers.push({
      id: uid(), name, workMs, restMs, reps,
      stopwatchIds: valid(workLinks), restStopwatchIds: valid(restLinks), ringtone,
      status: 'idle', elapsedMs: 0, runStartedAt: null, creditedWorkMs: 0, creditedRestMs: 0,
      createdAt: Date.now(),
    });
  }
  stopPreview();
  timerDialog.close();
  commit();
});

// ---------------------------------------------------------------------------
// Stopwatch dialog

const stopwatchDialog = $('#stopwatch-dialog');
const stopwatchForm = $('#stopwatch-form');
let editingStopwatch = null;

function openStopwatchDialog(w = null) {
  editingStopwatch = w;
  $('#stopwatch-dialog-title').textContent = w ? 'Edit stopwatch' : 'New stopwatch';
  stopwatchForm.elements.label.value = w ? w.name : '';
  const box = $('#stopwatch-links');
  const hasRest = (t) => t.restMs > 0 && t.reps > 1;
  box.replaceChildren(
    ...(state.timers.length
      ? state.timers.map((t) =>
          el('div', { class: 'row' },
            el('span', { text: t.name }),
            el('div', { class: 'pair' },
              el('label', {},
                el('input', { type: 'checkbox', 'data-kind': 'work', value: t.id, checked: !!w && t.stopwatchIds.includes(w.id) }),
                'Work'
              ),
              hasRest(t)
                ? el('label', {},
                    el('input', { type: 'checkbox', 'data-kind': 'rest', value: t.id, checked: !!w && t.restStopwatchIds.includes(w.id) }),
                    'Rest'
                  )
                : null
            )
          )
        )
      : [el('p', { class: 'none', text: 'No timers yet. You can link this stopwatch when you create a timer.' })])
  );
  stopwatchDialog.showModal();
  stopwatchForm.elements.label.focus();
}

stopwatchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = stopwatchForm.elements.label.value.trim() || 'Stopwatch';
  const w = editingStopwatch || createStopwatch(name);
  w.name = name;
  const box = $('#stopwatch-links');
  const wanted = (kind) =>
    new Set([...box.querySelectorAll(`input[data-kind="${kind}"]:checked`)].map((i) => i.value));
  const shown = (kind) => new Set([...box.querySelectorAll(`input[data-kind="${kind}"]`)].map((i) => i.value));
  const fields = { work: 'stopwatchIds', rest: 'restStopwatchIds' };
  for (const kind of ['work', 'rest']) {
    const want = wanted(kind);
    const visible = shown(kind);
    for (const t of state.timers) {
      if (!visible.has(t.id)) continue;
      const key = fields[kind];
      const has = t[key].includes(w.id);
      if (has === want.has(t.id)) continue;
      settle(t); // credit time up to now under the old links
      t[key] = has ? t[key].filter((id) => id !== w.id) : [...t[key], w.id];
    }
  }
  stopwatchDialog.close();
  commit();
});

$('#add-timer').addEventListener('click', () => openTimerDialog());
$('#add-stopwatch').addEventListener('click', () => openStopwatchDialog());

// ---------------------------------------------------------------------------
// Tabs (mobile)

function selectTab(name) {
  for (const tab of document.querySelectorAll('.tab')) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  try { localStorage.setItem(STORAGE_KEY + ':tab', name); } catch {}
}
for (const tab of document.querySelectorAll('.tab')) tab.addEventListener('click', () => selectTab(tab.dataset.tab));
try { selectTab(localStorage.getItem(STORAGE_KEY + ':tab') || 'timers'); } catch { selectTab('timers'); }

// ---------------------------------------------------------------------------
// Sound library: uploaded ringtones live in IndexedDB (too big for localStorage)

const soundDb = (() => {
  let dbPromise = null;
  const open = () =>
    (dbPromise ||= new Promise((resolve, reject) => {
      const req = indexedDB.open('linked-clock', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('sounds', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sounds', mode);
      const req = fn(tx.objectStore('sounds'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  };
  return {
    all: () => run('readonly', (s) => s.getAll()),
    put: (sound) => run('readwrite', (s) => s.put(sound)),
    remove: (id) => run('readwrite', (s) => s.delete(id)),
  };
})();

const BUILTIN_RINGTONES = [
  { id: 'builtin:beeps', name: 'Beeps' },
  { id: 'builtin:chime', name: 'Chime' },
  { id: 'builtin:digital', name: 'Digital alarm' },
  { id: 'builtin:bell', name: 'Bell' },
  { id: 'builtin:none', name: 'Silent (vibrate only)' },
];

let customSounds = []; // [{ id, name, blob }]

async function refreshSounds() {
  try {
    customSounds = (await soundDb.all()).sort((a, b) => a.createdAt - b.createdAt);
  } catch (err) {
    console.warn('Sound library unavailable', err);
    customSounds = [];
  }
}

function ringtoneName(id) {
  return (
    BUILTIN_RINGTONES.find((r) => r.id === id)?.name ||
    customSounds.find((s) => `custom:${s.id}` === id)?.name ||
    'Beeps'
  );
}

function renderRingtoneSelect(selected) {
  const select = $('#ringtone-select');
  const known = [...BUILTIN_RINGTONES.map((r) => r.id), ...customSounds.map((s) => `custom:${s.id}`)];
  const value = known.includes(selected) ? selected : DEFAULT_RINGTONE;
  select.replaceChildren(
    el('optgroup', { label: 'Built-in' }, BUILTIN_RINGTONES.map((r) => el('option', { value: r.id, text: r.name }))),
    customSounds.length
      ? el('optgroup', { label: 'Your sounds' }, customSounds.map((s) => el('option', { value: `custom:${s.id}`, text: s.name })))
      : null
  );
  select.value = value;
}

async function addSoundFile(file) {
  if (!file) return null;
  if (!file.type.startsWith('audio/') && !/\.(mp3|m4a|aac|wav|ogg|oga|flac|webm|opus)$/i.test(file.name)) {
    toast("That file doesn't look like audio");
    return null;
  }
  if (file.size > MAX_SOUND_BYTES) {
    toast(`That file is too big (max ${MAX_SOUND_BYTES / 1024 / 1024} MB)`);
    return null;
  }
  // Make sure the browser can actually play it before saving.
  try {
    ensureAudio();
    await audioCtx.decodeAudioData(await file.arrayBuffer());
  } catch {
    toast("This browser can't play that sound file");
    return null;
  }
  const sound = { id: uid(), name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) || 'Sound', blob: file, createdAt: Date.now() };
  try {
    await soundDb.put(sound);
  } catch {
    toast("Couldn't save the sound on this device");
    return null;
  }
  await refreshSounds();
  toast(`Added "${sound.name}"`);
  return sound;
}

$('#ringtone-upload').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  const sound = await addSoundFile(file);
  if (sound) renderRingtoneSelect(`custom:${sound.id}`);
});

$('#ringtone-preview').addEventListener('click', () => {
  ensureAudio();
  if (previewSource) stopPreview();
  else playRingtone($('#ringtone-select').value, { preview: true });
});

$('#ringtone-select').addEventListener('change', stopPreview);

const soundsDialog = $('#sounds-dialog');

function renderSoundList() {
  $('#sound-list').replaceChildren(
    ...(customSounds.length
      ? customSounds.map((s) => {
          const users = state.timers.filter((t) => t.ringtone === `custom:${s.id}`).length;
          return el('div', { class: 'row' },
            el('span', { text: s.name }),
            users ? el('span', { class: 'total', text: `${users} timer${users === 1 ? '' : 's'}` }) : null,
            el('div', { class: 'row-actions' },
              el('button', { type: 'button', class: 'btn', text: '▶', 'aria-label': `Play ${s.name}`, onclick: () => { ensureAudio(); playRingtone(`custom:${s.id}`, { preview: true }); } }),
              el('button', { type: 'button', class: 'btn danger', text: 'Delete', onclick: () => deleteSound(s) })
            )
          );
        })
      : [el('p', { class: 'none', text: 'No uploaded sounds yet.' })])
  );
}

async function deleteSound(s) {
  const id = `custom:${s.id}`;
  const users = state.timers.filter((t) => t.ringtone === id);
  const note = users.length ? ` ${users.length} timer${users.length === 1 ? '' : 's'} using it will switch to Beeps.` : '';
  if (!confirm(`Delete "${s.name}"?${note}`)) return;
  stopPreview();
  await soundDb.remove(s.id).catch(() => {});
  users.forEach((t) => { t.ringtone = DEFAULT_RINGTONE; bookAlarms(t); });
  decodedSounds.delete(id);
  await refreshSounds();
  commit();
  renderSoundList();
}

$('#sounds-btn').addEventListener('click', async () => {
  await refreshSounds();
  renderSoundList();
  soundsDialog.showModal();
});

$('#sound-upload').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (await addSoundFile(file)) renderSoundList();
});

for (const d of [timerDialog, stopwatchDialog, soundsDialog, commitDialog]) {
  d.querySelector('[data-close]').addEventListener('click', () => d.close());
  d.addEventListener('close', stopPreview);
}

// ---------------------------------------------------------------------------
// Audio: built-in tones are synthesized, uploads are decoded into buffers

let audioCtx = null;
const decodedSounds = new Map(); // ringtone id -> AudioBuffer
let previewSource = null;
const activeAlarms = new Set();

function ensureAudio() {
  // Browsers only allow audio after a user gesture, so unlock it on Start.
  let ready = Promise.resolve();
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') ready = audioCtx.resume().catch(() => {});
  } catch {}
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
  return ready;
}

function tone(freq, start, dur, { type = 'sine', vol = 0.35, out } = {}) {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(vol, start + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  osc.connect(gain).connect(out);
  osc.start(start);
  osc.stop(start + dur + 0.05);
}

const BUILTIN_PATTERNS = {
  beeps: (t0, out) => { for (let i = 0; i < 6; i++) tone(i % 2 ? 660 : 880, t0 + i * 0.35, 0.28, { out }); return 2.2; },
  chime: (t0, out) => { [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, t0 + i * 0.22, 1.6, { vol: 0.25, out })); return 2.4; },
  digital: (t0, out) => {
    for (let r = 0; r < 4; r++) for (let i = 0; i < 4; i++) tone(2000, t0 + r * 0.8 + i * 0.1, 0.06, { type: 'square', vol: 0.12, out });
    return 3.2;
  },
  bell: (t0, out) => {
    for (let r = 0; r < 3; r++) [1, 2.76, 5.4].forEach((m, i) => tone(440 * m, t0 + r * 1.2, 1.4 / (i + 1), { vol: 0.3 / (i + 1), out }));
    return 3.6;
  },
};

async function loadCustomBuffer(id) {
  if (decodedSounds.has(id)) return decodedSounds.get(id);
  const sound = customSounds.find((s) => `custom:${s.id}` === id);
  if (!sound || !audioCtx) return null;
  try {
    const buf = await audioCtx.decodeAudioData(await sound.blob.arrayBuffer());
    decodedSounds.set(id, buf);
    return buf;
  } catch {
    return null;
  }
}

/** Decode an uploaded ringtone ahead of time so it can play instantly later. */
function preloadRingtone(id) {
  if (id?.startsWith('custom:')) loadCustomBuffer(id);
}

/** Play a ringtone. Returns a stop() function. */
async function playRingtone(id, { preview = false } = {}) {
  if (!audioCtx) return () => {};
  const out = audioCtx.createGain();
  out.connect(audioCtx.destination);
  const stop = () => {
    try { out.gain.cancelScheduledValues(0); out.gain.setValueAtTime(0, audioCtx.currentTime); out.disconnect(); } catch {}
    activeAlarms.delete(stop);
    if (previewSource === stop) previewSource = null;
    updatePreviewButton();
  };
  let length = 0;
  if (id?.startsWith('custom:')) {
    const buf = await loadCustomBuffer(id);
    if (buf) {
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(out);
      src.start();
      length = buf.duration;
    } else {
      length = BUILTIN_PATTERNS.beeps(audioCtx.currentTime, out);
    }
  } else {
    const pattern = BUILTIN_PATTERNS[(id || DEFAULT_RINGTONE).replace('builtin:', '')];
    if (pattern) length = pattern(audioCtx.currentTime, out);
  }
  if (preview) {
    previewSource?.();
    previewSource = stop;
  } else {
    activeAlarms.add(stop);
  }
  updatePreviewButton();
  setTimeout(() => (activeAlarms.has(stop) || previewSource === stop) && stop(), (length + 0.2) * 1000);
  return stop;
}

function stopPreview() {
  previewSource?.();
}

function updatePreviewButton() {
  $('#ringtone-preview').textContent = previewSource ? '■ Stop' : '▶ Play';
}

/** Short cue when switching between work and rest (now, or at audio time `t0`). */
function phaseCue(kind, t0 = audioCtx?.currentTime, out = audioCtx?.destination) {
  if (!audioCtx) return;
  if (kind === 'rest') { tone(880, t0, 0.18, { out }); tone(660, t0 + 0.22, 0.3, { out }); }
  else { tone(660, t0, 0.18, { out }); tone(880, t0 + 0.22, 0.18, { out }); tone(1100, t0 + 0.44, 0.3, { out }); }
}

const vibrateCue = (kind) => navigator.vibrate?.(kind === 'rest' ? [200, 100, 200] : [200, 100, 200, 100, 200]);

// Sounds booked ahead on the audio clock. Browsers slow down JavaScript in
// background tabs, but audio scheduled with Web Audio still plays on time.
// timer id -> { out, cues: Set<segment index>, finish: boolean }
const booked = new Map();

function cancelBooked(id) {
  const b = booked.get(id);
  if (!b) return;
  try { b.out.disconnect(); } catch {}
  booked.delete(id);
}

/** (Re)book a running timer's phase cues and final ringtone; cancels them otherwise. */
async function bookAlarms(t) {
  cancelBooked(t.id);
  if (t.status !== 'running' || !audioCtx || audioCtx.state !== 'running') return;
  const out = audioCtx.createGain();
  out.connect(audioCtx.destination);
  const entry = { out, cues: new Set(), finish: false };
  booked.set(t.id, entry);
  const e = timerElapsed(t);
  const nowAudio = audioCtx.currentTime;
  const at = (ms) => nowAudio + (ms - e) / 1000;
  const cycle = t.workMs + t.restMs;
  for (let r = 0; r < t.reps - 1; r++) {
    const workEnd = r * cycle + t.workMs;
    const restEnd = (r + 1) * cycle;
    if (t.restMs > 0 && workEnd > e) { phaseCue('rest', at(workEnd), out); entry.cues.add(r * 2 + 1); }
    if (restEnd > e) { phaseCue('work', at(restEnd), out); entry.cues.add(r * 2 + 2); }
  }
  const when = at(totalLength(t));
  if (t.ringtone?.startsWith('custom:')) {
    const buf = await loadCustomBuffer(t.ringtone);
    if (booked.get(t.id) !== entry) return; // re-booked or cancelled meanwhile
    if (buf) {
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(out);
      src.start(Math.max(audioCtx.currentTime, when));
    } else {
      BUILTIN_PATTERNS.beeps(when, out);
    }
  } else {
    BUILTIN_PATTERNS[(t.ringtone || DEFAULT_RINGTONE).replace('builtin:', '')]?.(when, out);
  }
  entry.finish = true;
}

// Background mode: browsers (Chrome's Energy Saver in particular) can slow a
// hidden tab's JavaScript down to once a minute after only ~10 seconds, but
// they leave tabs that are playing sound alone. While a timer runs, play a
// 30 Hz tone at -60 dB: far too quiet to hear, but enough to count as audio.
const KEEPALIVE_KEY = STORAGE_KEY + ':keepalive';
let keepAliveNodes = null;
const keepAliveWanted = () => { try { return localStorage.getItem(KEEPALIVE_KEY) !== 'off'; } catch { return true; } };

function updateKeepAlive() {
  const want = keepAliveWanted() && state.timers.some((t) => t.status === 'running') && audioCtx?.state === 'running';
  if (want && !keepAliveNodes) {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.frequency.value = 30;
    gain.gain.value = 0.001;
    osc.connect(gain).connect(audioCtx.destination);
    osc.start();
    keepAliveNodes = { osc, gain };
  } else if (!want && keepAliveNodes) {
    try { keepAliveNodes.osc.stop(); keepAliveNodes.gain.disconnect(); } catch {}
    keepAliveNodes = null;
  }
}

const keepAliveToggle = $('#keepalive-toggle');
keepAliveToggle.checked = keepAliveWanted();
keepAliveToggle.addEventListener('change', () => {
  try { localStorage.setItem(KEEPALIVE_KEY, keepAliveToggle.checked ? 'on' : 'off'); } catch {}
  if (keepAliveToggle.checked) ensureAudio().then(updateKeepAlive);
  else updateKeepAlive();
});
$('#app-version').textContent = `Version ${APP_VERSION}`;

/** Re-sync bookings with the wall clock (e.g. after the tab was hidden). */
function bookAllAlarms() {
  state.timers.forEach((t) => bookAlarms(t));
}

// ---------------------------------------------------------------------------
// Alarm: sound, vibration, notification, toast

function toast(message, { ms = 8000, onClose } = {}) {
  const close = () => { node.remove(); onClose?.(); };
  const node = el('div', { class: 'toast', role: 'status' },
    el('span', { text: message }),
    el('button', { class: 'btn', text: onClose ? 'Stop' : 'OK', onclick: close })
  );
  $('#toasts').append(node);
  setTimeout(() => node.remove(), ms);
}

function announceFinished(t) {
  const names = (ids) => ids.map(findStopwatch).filter(Boolean).map((w) => w.name).join(', ');
  const work = names(t.stopwatchIds);
  const rest = names(t.restStopwatchIds);
  let msg = `"${t.name}" finished`;
  if (work) msg += ` — +${fmtDuration(t.reps * t.workMs)} on ${work}`;
  if (rest && t.restMs) msg += `; +${fmtDuration((t.reps - 1) * t.restMs)} rest on ${rest}`;
  // The ringtone was normally booked ahead on the audio clock; play it now only if not.
  const b = booked.get(t.id);
  let stop;
  if (b?.finish) {
    stop = () => cancelBooked(t.id);
    setTimeout(() => booked.get(t.id) === b && cancelBooked(t.id), 120_000);
  } else {
    cancelBooked(t.id);
    const stopPromise = playRingtone(t.ringtone);
    stop = () => stopPromise.then((s) => s());
  }
  navigator.vibrate?.([300, 150, 300, 150, 300]);
  toast(msg, { ms: 15000, onClose: stop });
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification('Timer finished', { body: msg, icon: 'icon.svg', tag: t.id }); } catch {}
  }
  timerList.querySelector(`[data-timer="${CSS.escape(t.id)}"]`)?.classList.add('ringing');
  ringHero();
  const session = { id: uid(), timerName: t.name, end: Date.now(), workMs: t.reps * t.workMs, focus: null, place: '' };
  state.sessions.push(session);
  saveState();
  queueReview(session);
}

function ringHero() {
  for (const node of [$('#hero'), $('#focus-mode')]) {
    node.classList.remove('ringing');
    void node.offsetWidth; // restart the animation
    node.classList.add('ringing');
  }
  clearTimeout(ringHero.timer);
  ringHero.timer = setTimeout(() => { $('#hero').classList.remove('ringing'); $('#focus-mode').classList.remove('ringing'); }, 10_000);
}

function flashTimerCard(t) {
  const card = timerList.querySelector(`[data-timer="${CSS.escape(t.id)}"]`);
  if (!card) return;
  card.classList.remove('phase-flash');
  void card.offsetWidth;
  card.classList.add('phase-flash');
}

// ---------------------------------------------------------------------------
// End-of-session check-in: focus rating and place

const reviewDialog = $('#review-dialog');
const reviewForm = $('#review-form');
const reviewQueue = [];
let reviewing = null;

function queueReview(session) {
  reviewQueue.push(session);
  showNextReview();
}

function showNextReview() {
  if (reviewing || !reviewQueue.length || document.querySelector('dialog[open]')) return;
  reviewing = reviewQueue.shift();
  reviewForm.reset();
  $('#review-summary').textContent = `${reviewing.timerName} · ${fmtHM(reviewing.workMs)} of work, finished at ${fmtTimeOfDay(reviewing.end)}`;
  // Suggest the places used most, most recent first on ties.
  const counts = new Map();
  for (const x of [...state.sessions].sort((a, b) => b.end - a.end)) {
    if (!x.place) continue;
    const key = x.place.toLowerCase();
    counts.set(key, { name: counts.get(key)?.name || x.place, n: (counts.get(key)?.n || 0) + 1 });
  }
  const top = [...counts.values()].sort((a, b) => b.n - a.n).slice(0, 6);
  $('#place-chips').replaceChildren(...top.map((p) =>
    el('button', { type: 'button', class: 'btn', text: p.name, onclick: () => { reviewForm.elements.place.value = p.name; } })
  ));
  if ($('#focus-mode').hidden === false) exitFocusMode();
  reviewDialog.showModal();
}

reviewForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const x = reviewing && state.sessions.find((s_) => s_.id === reviewing.id);
  if (x) {
    const f = Number(reviewForm.elements.focus.value);
    x.focus = [1, 2, 3].includes(f) ? f : null;
    x.place = reviewForm.elements.place.value.trim().slice(0, 40);
  }
  reviewDialog.close();
  commit();
});

reviewDialog.querySelector('[data-close]').addEventListener('click', () => reviewDialog.close());

reviewDialog.addEventListener('close', () => {
  reviewing = null;
  setTimeout(showNextReview, 300);
});

// Another dialog closing may free the screen for a waiting check-in.
document.addEventListener('close', (e) => { if (e.target !== reviewDialog) setTimeout(showNextReview, 300); }, true);

// ---------------------------------------------------------------------------
// Focus mode

const focusMode = $('#focus-mode');
let lastTimerId = null; // the timer Space / focus mode act on when none is running

function focusTimer() {
  return state.timers.find((t) => t.status === 'running')
    || state.timers.find((t) => t.id === lastTimerId)
    || state.timers.find((t) => t.status === 'paused')
    || state.timers[0]
    || null;
}

function openFocusMode() {
  focusMode.hidden = false;
  document.body.style.overflow = 'hidden';
  focusMode.requestFullscreen?.().catch(() => {});
  renderFocusMode();
}

function exitFocusMode() {
  focusMode.hidden = true;
  document.body.style.overflow = '';
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

$('#focus-btn').addEventListener('click', openFocusMode);
$('#focus-exit').addEventListener('click', exitFocusMode);
document.addEventListener('fullscreenchange', () => {
  // Leaving full screen (e.g. with Esc) also leaves focus mode.
  if (!document.fullscreenElement && !focusMode.hidden && focusMode.dataset.wasFull === '1') exitFocusMode();
  focusMode.dataset.wasFull = document.fullscreenElement ? '1' : '0';
});

$('#distracted-btn').addEventListener('click', () => {
  const k = dayKey(Date.now());
  state.distractions[k] = (state.distractions[k] || 0) + 1;
  saveState();
  updateFocusMode();
  updateToday();
  toast('Noted. Take a breath and get back to it 💪', { ms: 2500 });
});

let focusControlsKey = '';
function renderFocusMode() {
  if (focusMode.hidden) return;
  const t = focusTimer();
  const key = t ? `${t.id}|${t.status}` : 'none';
  if (key !== focusControlsKey) {
    focusControlsKey = key;
    const controls = $('#focus-controls');
    if (!t) {
      controls.replaceChildren(el('p', { class: 'focus-phase', text: 'Create a timer first, then come back here.' }));
    } else {
      controls.replaceChildren(...[
        t.status === 'running'
          ? el('button', { class: 'btn', text: 'Pause', onclick: () => act(t, pauseTimer) })
          : el('button', { class: 'btn go', text: t.status === 'paused' ? 'Resume' : t.status === 'done' ? 'Restart' : 'Start', onclick: () => act(t, startTimer) }),
        el('button', { class: 'btn', text: 'Reset', disabled: t.status === 'idle', onclick: () => act(t, resetTimer) }),
        state.timers.length > 1 ? el('button', { class: 'btn', text: 'Switch timer', onclick: () => {
          const i = state.timers.indexOf(t);
          lastTimerId = state.timers[(i + 1) % state.timers.length].id;
          if (t.status !== 'running') renderFocusMode();
          else toast('Pause the running timer to switch.', { ms: 2500 });
        } }) : null,
      ].filter(Boolean));
    }
  }
  updateFocusMode();
}

function updateFocusMode(now = Date.now()) {
  if (focusMode.hidden) return;
  if (!focusMode.hidden) {
    const t = focusTimer();
    if ((t ? `${t.id}|${t.status}` : 'none') !== focusControlsKey) return renderFocusMode();
    $('#focus-now').textContent = new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (t) {
      const p = phaseAt(t, timerElapsed(t, now));
      const kind = t.status === 'idle' ? 'work' : p.kind;
      focusMode.classList.toggle('work', t.status === 'running' && kind === 'work');
      focusMode.classList.toggle('rest', kind === 'rest');
      $('#focus-name').textContent = t.name;
      $('#focus-remaining').textContent = t.status === 'idle' ? fmtClock(t.workMs) : fmtRemaining(p.remaining);
      $('#focus-phase').textContent = t.status === 'done' ? 'Done — nice work!'
        : `${kind === 'rest' ? 'Rest' : 'Work'}${isInterval(t) ? ` · round ${t.status === 'idle' ? 1 : p.round} of ${t.reps}` : ''}${t.status === 'paused' ? ' · paused' : ''}`;
    } else {
      $('#focus-name').textContent = '';
      $('#focus-remaining').textContent = new Date(now).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      $('#focus-phase').textContent = '';
    }
    const today = dayKey(now);
    const work = dayWork(today);
    const c = state.commitments[today];
    $('#focus-today').textContent = c
      ? `Today ${fmtClock(work, { alwaysHours: true })} · ${work >= c ? 'commitment met 🎉' : `${fmtHM(c - work)} to go`}`
      : `Today ${fmtClock(work, { alwaysHours: true })} locked in`;
    $('#focus-bar').style.width = c ? `${Math.min(100, (work / c) * 100)}%` : '0%';
    const n = state.distractions[today] || 0;
    $('#distract-count').textContent = n ? `(${n} today)` : '';
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts: Space start/pause, R reset, F focus mode, Esc exit

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]') || document.querySelector('dialog[open]')) return;
  const t = focusTimer();
  if (e.key === ' ' || e.code === 'Space') {
    if (e.target.closest?.('button')) return; // let Space press the focused button
    e.preventDefault();
    if (t) act(t, t.status === 'running' ? pauseTimer : startTimer);
  } else if (e.key === 'r' || e.key === 'R') {
    if (t && t.status !== 'idle') act(t, resetTimer);
  } else if (e.key === 'f' || e.key === 'F') {
    focusMode.hidden ? openFocusMode() : exitFocusMode();
  } else if (e.key === 'Escape' && !focusMode.hidden) {
    exitFocusMode();
  }
});

// ---------------------------------------------------------------------------
// Background themes

const THEME_KEY = STORAGE_KEY + ':bg';
function applyTheme(name) {
  if (name && name !== 'aurora') document.documentElement.dataset.bg = name;
  else delete document.documentElement.dataset.bg;
  const meta = document.querySelectorAll('meta[name="theme-color"]');
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  meta.forEach((m) => m.setAttribute('content', bg || m.getAttribute('content')));
}
const themeSelect = $('#theme-select');
try { themeSelect.value = localStorage.getItem(THEME_KEY) || 'aurora'; } catch {}
themeSelect.addEventListener('change', () => {
  try { localStorage.setItem(THEME_KEY, themeSelect.value); } catch {}
  // Picking Night means "red all the time", so stop switching at sunrise.
  if (themeSelect.value === 'night' && autoNightToggle.checked) {
    autoNightToggle.checked = false;
    writeLS(AUTO_NIGHT_KEY, 'off');
  }
  updateAutoNight({ force: true });
});

// --- Automatic night mode: red light from sunset to sunrise.
// Sun times are computed on the device (no network) from a rough location:
// the browser's location if allowed, otherwise a guess from the time zone.

const AUTO_NIGHT_KEY = STORAGE_KEY + ':autonight';
const LOCATION_KEY = STORAGE_KEY + ':location';
const autoNightToggle = $('#auto-night-toggle');
const readLS = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const writeLS = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

function savedLocation() {
  try {
    const loc = JSON.parse(readLS(LOCATION_KEY) || 'null');
    if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) return { ...loc, exact: true };
  } catch {}
  // Guess: longitude from the standard-time UTC offset, a mid-latitude for latitude.
  const year = new Date().getFullYear();
  const stdOffset = Math.max(new Date(year, 0, 1).getTimezoneOffset(), new Date(year, 6, 1).getTimezoneOffset());
  return { lat: 40, lon: -stdOffset / 4, exact: false };
}

/**
 * Sunrise and sunset (ms) for the local calendar day of `date`, using the
 * standard solar position formulas (as in the SunCalc library).
 * Returns { sunrise, sunset } or { always: 'day' | 'night' } near the poles.
 */
function sunTimes(date, lat, lon) {
  const rad = Math.PI / 180, dayMs = 86_400_000, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009;
  const fromJulian = (j) => (j + 0.5 - J1970) * dayMs;
  const noon = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12).getTime();
  const days = noon / dayMs - 0.5 + J1970 - J2000;
  const lw = -lon * rad, phi = lat * rad, tilt = 23.4397 * rad;
  const n = Math.round(days - J0 - lw / (2 * Math.PI));
  const transit = (ht) => J0 + (ht + lw) / (2 * Math.PI) + n;
  const ds = transit(0);
  const M = rad * (357.5291 + 0.98560028 * ds);
  const L = M + rad * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M)) + rad * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(tilt) * Math.sin(L));
  const julian = (x) => J2000 + x + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L);
  const cosW = (Math.sin(-0.833 * rad) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
  if (cosW > 1) return { always: 'night' };
  if (cosW < -1) return { always: 'day' };
  const jNoon = julian(ds);
  const jSet = julian(transit(Math.acos(cosW)));
  return { sunrise: fromJulian(jNoon - (jSet - jNoon)), sunset: fromJulian(jSet) };
}

function isNightNow(now = Date.now()) {
  const { lat, lon } = savedLocation();
  const t = sunTimes(new Date(now), lat, lon);
  if (t.always) return t.always === 'night';
  return now < t.sunrise || now >= t.sunset;
}

let appliedTheme = null;
function updateAutoNight({ force = false } = {}) {
  const auto = autoNightToggle.checked;
  const night = auto && isNightNow();
  // In the daytime use the chosen background; Night as a daytime choice would
  // never switch back at sunrise, so fall back to Aurora.
  const day = auto && themeSelect.value === 'night' ? 'aurora' : themeSelect.value;
  const theme = night ? 'night' : day;
  if (theme !== appliedTheme || force) {
    const switched = appliedTheme !== null && !force && auto;
    appliedTheme = theme;
    applyTheme(theme);
    if (switched) toast(night ? 'Sunset — switched to night red light 🌙' : 'Sunrise — back to your daytime theme ☀️', { ms: 5000 });
  }
  renderAutoNightInfo();
}

function renderAutoNightInfo() {
  const info = $('#auto-night-info');
  if (!autoNightToggle.checked) { info.replaceChildren(); return; }
  const loc = savedLocation();
  const now = new Date();
  const today = sunTimes(now, loc.lat, loc.lon);
  const tomorrow = sunTimes(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1), loc.lat, loc.lon);
  let text;
  if (today.always) text = today.always === 'night' ? 'The sun stays down today — night mode all day.' : 'The sun stays up today — no night mode.';
  else if (now.getTime() < today.sunrise) text = `Night mode until sunrise at ${fmtTimeOfDay(today.sunrise)}`;
  else if (now.getTime() < today.sunset) text = `Night mode from sunset at ${fmtTimeOfDay(today.sunset)}${tomorrow.sunrise ? ` to ${fmtTimeOfDay(tomorrow.sunrise)}` : ''}`;
  else text = `Night mode until sunrise at ${tomorrow.sunrise ? fmtTimeOfDay(tomorrow.sunrise) : 'tomorrow'}`;
  info.replaceChildren(
    `${text}${loc.exact ? '' : ' (estimated from your time zone · '}`,
    loc.exact ? '' : el('button', { type: 'button', text: 'use my location', onclick: requestLocation }),
    loc.exact ? '' : ')'
  );
}

function requestLocation() {
  if (!navigator.geolocation) { toast("This browser can't share its location."); return; }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      // Two decimals (~1 km) is plenty for sun times.
      const round = (x) => Math.round(x * 100) / 100;
      writeLS(LOCATION_KEY, JSON.stringify({ lat: round(pos.coords.latitude), lon: round(pos.coords.longitude) }));
      updateAutoNight();
      toast('Location saved on this device for sunset times.', { ms: 3000 });
    },
    () => toast('Location not available — using an estimate from your time zone.', { ms: 4000 }),
    { maximumAge: 24 * 3_600_000, timeout: 15_000 }
  );
}

autoNightToggle.checked = readLS(AUTO_NIGHT_KEY) !== 'off'; // on by default
autoNightToggle.addEventListener('change', () => {
  writeLS(AUTO_NIGHT_KEY, autoNightToggle.checked ? 'on' : 'off');
  if (autoNightToggle.checked && themeSelect.value === 'night') {
    themeSelect.value = 'aurora';
    writeLS(THEME_KEY, 'aurora');
  }
  if (autoNightToggle.checked && !readLS(LOCATION_KEY)) requestLocation();
  updateAutoNight({ force: true });
});
updateAutoNight({ force: true });
// Ask for location once, the first time auto night mode is used.
if (autoNightToggle.checked && !readLS(LOCATION_KEY) && !readLS(LOCATION_KEY + ':asked')) {
  writeLS(LOCATION_KEY + ':asked', '1');
  requestLocation();
}

// ---------------------------------------------------------------------------
// Collapsible dashboard sections (remembered per device)

const COLLAPSE_KEY = STORAGE_KEY + ':collapsed';
let collapsed = new Set();
try { collapsed = new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]')); } catch {}
for (const block of document.querySelectorAll('.dash-block[data-key]')) {
  const h = block.querySelector(':scope > h3');
  const sync = () => {
    const isCollapsed = collapsed.has(block.dataset.key);
    block.classList.toggle('collapsed', isCollapsed);
    h.setAttribute('aria-expanded', String(!isCollapsed));
  };
  h.setAttribute('role', 'button');
  h.tabIndex = 0;
  const toggle = () => {
    collapsed.has(block.dataset.key) ? collapsed.delete(block.dataset.key) : collapsed.add(block.dataset.key);
    try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed])); } catch {}
    sync();
  };
  h.addEventListener('click', toggle);
  h.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  sync();
}

// ---------------------------------------------------------------------------
// Backup (uploaded sounds are not included; timers fall back to Beeps)

$('#export-btn').addEventListener('click', () => {
  state.timers.forEach((t) => settle(t));
  saveState();
  const blob = new Blob([JSON.stringify({ app: 'linked-clock', version: 2, exportedAt: new Date().toISOString(), ...state }, null, 2)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `linked-clock-backup-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = normalize(JSON.parse(await file.text()));
    if (!confirm(`Replace everything with this backup (${data.stopwatches.length} stopwatches, ${data.timers.length} timers)?`)) return;
    [...booked.keys()].forEach(cancelBooked);
    state = data;
    lastSegment.clear();
    commit();
    toast('Backup imported');
  } catch {
    toast("That file isn't a valid Linked Clock backup");
  }
});

// ---------------------------------------------------------------------------
// Main loop

/**
 * Call fn every `ms`. Uses a tiny Web Worker when possible: browsers heavily
 * throttle timers in background tabs (Chrome: once a minute after 5 minutes),
 * but not a worker's, so the countdown, tab title and alarms stay on time.
 */
function startTicker(fn, ms) {
  setInterval(fn, 1000); // backup if the worker can't start or gets paused
  try {
    const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms});`], { type: 'text/javascript' }));
    const worker = new Worker(url);
    worker.onmessage = () => fn();
  } catch {
    setInterval(fn, ms);
  }
}

let lastSave = 0;
let lastDashboard = Date.now();
let currentDay = dayKey(Date.now());
const lastSegment = new Map(); // timer id -> segment index seen on the last tick

let lastAutoNightMinute = -1;
function tick() {
  const now = Date.now();
  updateClock(now);
  const minute = Math.floor(now / 60000);
  if (minute !== lastAutoNightMinute) { lastAutoNightMinute = minute; updateAutoNight(); }
  const finished = [];
  let anyRunning = false;
  for (const t of state.timers) {
    if (t.status !== 'running') continue;
    anyRunning = true;
    const segment = phaseAt(t, timerElapsed(t, now)).segment;
    const prev = lastSegment.get(t.id);
    if (settle(t, now)) {
      finished.push(t);
      lastSegment.delete(t.id);
      continue;
    }
    if (prev != null && segment !== prev) {
      const kind = segment % 2 ? 'rest' : 'work';
      if (!booked.get(t.id)?.cues.has(segment)) phaseCue(kind);
      vibrateCue(kind);
      flashTimerCard(t);
    }
    lastSegment.set(t.id, segment);
  }
  const newDay = dayKey(now) !== currentDay;
  if (finished.length || newDay) {
    currentDay = dayKey(now);
    commit();
    finished.forEach(announceFinished);
    if (newDay) maybePromptCommitment(now);
  } else {
    updateLive(now);
    if (anyRunning && now - lastSave > 1000) {
      saveState();
      lastSave = now;
    }
    // Charts and tables only need refreshing now and then while time accrues.
    if (anyRunning && now - lastDashboard > 30_000) renderDashboard(now);
  }
  const running = state.timers.find((t) => t.status === 'running');
  if (running) {
    const p = phaseAt(running, timerElapsed(running, now));
    document.title = `${fmtRemaining(p.remaining)} · ${p.kind === 'rest' ? 'Rest · ' : ''}${running.name}`;
  } else {
    document.title = 'Linked Clock';
  }
}

// Catch up on anything that happened while the app was closed. Timers that
// ran out in the meantime are credited with their full length.
state.timers.forEach((t) => settle(t));
saveState();
render();
updateClock();
refreshSounds();
startTicker(tick, 250);
maybePromptCommitment();

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveState(); return; }
  tick();
  bookAllAlarms();
});

// After a reload, audio stays locked until the next tap or key press.
const unlockAudio = () => {
  if (!state.timers.some((t) => t.status === 'running')) return;
  if (audioCtx?.state === 'running' && keepAliveNodes && state.timers.every((t) => t.status !== 'running' || booked.has(t.id))) return;
  ensureAudio().then(() => { bookAllAlarms(); updateKeepAlive(); });
};
document.addEventListener('pointerdown', unlockAudio, true);
document.addEventListener('keydown', unlockAudio, true);
window.addEventListener('pagehide', () => { state.timers.forEach((t) => settle(t)); saveState(); });

navigator.storage?.persist?.().catch(() => {});
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
