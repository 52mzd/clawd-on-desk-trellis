"use strict";

const { canOfferLocalFolder, focusUnavailableReasonKey } = globalThis.ClawdSessionFocusUnavailable;
const { taggedFallbackTag } = globalThis.ClawdSessionHudTaggedFallback;

const HUD_MAX_EXPANDED_ROWS = 3;
const HUD_MAX_EXPANDED_ROWS_LABELS = 5;
const HUD_TITLE_MAX_UNITS = 15;
const RECENT_DONE_UNREAD_MS = 60 * 1000;
const SESSION_ACTION_FEEDBACK_MS = 4000;

let snapshot = { sessions: [], orderedIds: [], hudTotalNonIdle: 0, hudLastTitle: null, hudShowStateLabels: true, hudShowElapsed: true, hudShowContextUsage: true, hudShowQuota: true, hudPinned: false, accountQuota: [] };
let i18nPayload = { lang: "en", translations: {} };

const unreadSessions = new Set();
const prevBadges = new Map();
const pendingFolderSessions = new Set();
let sessionActionFeedback = null;
let sessionActionFeedbackTimer = null;

const hudEl = document.getElementById("hud");

function isHudSession(session) {
  return !!session && !session.headless && session.state !== "sleeping"
    && !session.hiddenFromHud && !session.hudHiddenByPreference;
}

// Native title tooltips never appear in the HUD host (non-activating
// transparent window suppresses macOS help tags), and floating hover cards
// are cramped. 09-27 hud-trellis-icon-entry: the trellis chip is purely
// informational (label + title tooltip); the panel below the session rows
// (project-scoped task list) opens from the dedicated icon button beside
// the pin — see createTrellisToggleButton.
const trellisPanel = {
  open: false,
  sessionId: null,
  cwd: null,
  loading: false,
  result: null,
  pollTimer: null,
  fetchSeq: 0,
};

// 09-28 trellis-freshness-time: the panel used to freeze on its cold-open
// snapshot — tasks that archived or changed phase while the panel stayed
// open never showed up. A slow poll keeps the list honest without a push
// channel; the seq guard drops results from a superseded fetch (the panel
// closed and reopened, or a newer tick won the race).
const TRELLIS_PANEL_POLL_MS = 30 * 1000;

function fetchTrellisPanelResult() {
  if (trellisPanel.loading || !trellisPanel.cwd) return;
  if (!window.sessionHudAPI || typeof window.sessionHudAPI.getTrellisPanel !== "function") {
    if (!trellisPanel.result) trellisPanel.result = { status: "error" };
    return;
  }
  trellisPanel.loading = true;
  const seq = ++trellisPanel.fetchSeq;
  window.sessionHudAPI.getTrellisPanel({ cwd: trellisPanel.cwd }).then((result) => {
    // A close or a superseding fetch won the race — drop the stale one.
    if (!trellisPanel.open || seq !== trellisPanel.fetchSeq) return;
    trellisPanel.loading = false;
    trellisPanel.result = result && typeof result === "object" ? result : { status: "error" };
    // No known .trellis root anywhere answers "missing" — there is no
    // project content to show, leave nothing behind.
    if (trellisPanel.result.status === "missing") {
      closeTrellisPanel();
    }
    render();
  }).catch(() => {
    if (!trellisPanel.open || seq !== trellisPanel.fetchSeq) return;
    trellisPanel.loading = false;
    // A failed poll keeps the last good list; only a cold open surfaces the error.
    if (!trellisPanel.result) {
      trellisPanel.result = { status: "error" };
      render();
    }
  });
}

function startTrellisPanelPolling() {
  if (trellisPanel.pollTimer) return;
  trellisPanel.pollTimer = setInterval(() => {
    if (!trellisPanel.open) return;
    fetchTrellisPanelResult();
  }, TRELLIS_PANEL_POLL_MS);
}

function stopTrellisPanelPolling() {
  if (trellisPanel.pollTimer) {
    clearInterval(trellisPanel.pollTimer);
    trellisPanel.pollTimer = null;
  }
}

function closeTrellisPanel() {
  stopTrellisPanelPolling();
  trellisPanel.open = false;
  trellisPanel.sessionId = null;
  trellisPanel.cwd = null;
  trellisPanel.loading = false;
  trellisPanel.result = null;
}

function toggleTrellisPanel(session) {
  if (trellisPanel.open && trellisPanel.sessionId === session.id) {
    closeTrellisPanel();
    render();
    return;
  }
  trellisPanel.open = true;
  trellisPanel.sessionId = session.id;
  const nextCwd = typeof session.cwd === "string" ? session.cwd : null;
  if (!nextCwd) {
    closeTrellisPanel();
    render();
    return;
  }
  trellisPanel.cwd = nextCwd;
  // 09-28 trellis-freshness-time: cold open fetches; the poll then keeps an
  // open panel tracking disk state without reopening. The payload covers
  // every known project (hud-multi-project-audit), so one fetch serves all anchors.
  if (!trellisPanel.result) {
    fetchTrellisPanelResult();
  }
  startTrellisPanelPolling();
  render();
}

// 09-27 hud-trellis-icon-entry: anchors the trellis icon button's toggle to
// the most recent cwd-bearing session — the panel's ONLY entry now.
function lastBoundExpandedSession() {
  const sessions = orderedHudSessions(snapshot);
  const { expanded } = splitHudLayout(sessions);
  // orderedIds is newest-first (sessionUpdatedAtComparator sorts desc), so
  // the FIRST cwd-bearing session in `expanded` is the most recently active
  // one. Binding is NOT required here — the panel fetch decides via the
  // "missing" answer whether the cwd has a .trellis at all.
  return expanded.find((session) =>
    session && typeof session.cwd === "string" && session.cwd
  ) || null;
}

function trellisPanelTaskRow(entry, archived, cwd) {
  const row = document.createElement("div");
  row.className = "trellis-panel-row";
  const dot = document.createElement("span");
  const phase = !archived && entry.phase ? String(entry.phase) : "done";
  dot.className = `trellis-dot trellis-dot-${phase}`;
  row.appendChild(dot);
  const label = document.createElement("span");
  label.className = "trellis-panel-row-title";
  label.textContent = entry.title || entry.taskPath;
  label.title = entry.title || entry.taskPath;
  row.appendChild(label);
  const side = document.createElement("span");
  side.className = "trellis-panel-row-side";
  if (archived) {
    side.textContent = typeof entry.completedAt === "string" ? entry.completedAt.slice(5, 10) : "";
  } else if (entry.progress && Number.isFinite(Number(entry.progress.total)) && Number(entry.progress.total) > 0) {
    side.textContent = `${Math.max(0, Math.trunc(Number(entry.progress.done) || 0))}/${Math.trunc(Number(entry.progress.total))}`;
  }
  row.appendChild(side);
  if (typeof entry.taskPath === "string" && entry.taskPath) {
    row.addEventListener("click", () => {
      if (window.sessionHudAPI && typeof window.sessionHudAPI.openTrellisTask === "function") {
        // cwd is the OWNING project section's (09-28 hud-multi-project-audit):
        // rows from another project's section must not jump through the
        // anchor session's cwd.
        window.sessionHudAPI.openTrellisTask({ taskPath: entry.taskPath, cwd });
      }
    });
  }
  return row;
}

function createTrellisPanel(session, sessions) {
  const panel = document.createElement("div");
  panel.className = "trellis-task-panel";
  // 09-29 hud-panel-active-only (R6): one summary row per session with a
  // live trellis task (owner first) — task name, phase-color dot, running
  // skill/command on the right. Replaces R5's owner-three-lines + grey
  // guide rows, which read as one undifferentiated text pile; the full
  // three lines (task/hint/command) survive in the row tooltip.
  const headerRows = [];
  const ownerInfo = trellisChipInfo(session);
  if (ownerInfo) headerRows.push(ownerInfo);
  const panelSessions = Array.isArray(sessions) ? sessions : [];
  for (const other of panelSessions) {
    if (!other || typeof other !== "object" || other.id === session.id) continue;
    const otherInfo = trellisChipInfo(other);
    if (otherInfo) headerRows.push(otherInfo);
  }
  for (const rowInfo of headerRows) {
    const row = document.createElement("div");
    row.className = "trellis-panel-summary";
    row.title = rowInfo.title;
    const dot = document.createElement("span");
    dot.className = `trellis-dot ${rowInfo.dot}`;
    row.appendChild(dot);
    const name = document.createElement("span");
    name.className = "trellis-panel-summary-title";
    name.textContent = rowInfo.taskName;
    row.appendChild(name);
    const side = document.createElement("span");
    side.className = "trellis-panel-summary-side";
    side.textContent = rowInfo.activity;
    row.appendChild(side);
    panel.appendChild(row);
  }
  const list = document.createElement("div");
  list.className = "trellis-panel-list";
  if (trellisPanel.loading) {
    const hint = document.createElement("div");
    hint.className = "trellis-detail-guide";
    hint.textContent = t("sessionHudTrellisPanelLoading");
    list.appendChild(hint);
  } else if (!trellisPanel.result || trellisPanel.result.status !== "ok") {
    const hint = document.createElement("div");
    hint.className = "trellis-detail-guide";
    hint.textContent = t("sessionHudTrellisPanelEmpty");
    list.appendChild(hint);
  } else {
    // 09-28 hud-multi-project-audit: one section per project (the anchor
    // session's project first), each with its own active/done groups and
    // its own cwd for row jumps.
    const projects = Array.isArray(trellisPanel.result.projects) ? trellisPanel.result.projects : [];
    for (const project of projects) {
      if (!project || typeof project !== "object") continue;
      const active = Array.isArray(project.active) ? project.active : [];
      const archived = Array.isArray(project.archived) ? project.archived : [];
      if (!active.length && !archived.length) continue;
      const projectHead = document.createElement("div");
      projectHead.className = "trellis-panel-project";
      projectHead.textContent = project.name || project.cwd || "";
      projectHead.title = project.cwd || "";
      list.appendChild(projectHead);
      if (active.length) {
        const head = document.createElement("div");
        head.className = "trellis-panel-head";
        head.textContent = t("sessionHudTrellisPanelActive");
        list.appendChild(head);
        for (const entry of active) list.appendChild(trellisPanelTaskRow(entry, false, project.cwd));
      }
      if (archived.length) {
        const head = document.createElement("div");
        head.className = "trellis-panel-head";
        head.textContent = t("sessionHudTrellisPanelDone");
        list.appendChild(head);
        for (const entry of archived) list.appendChild(trellisPanelTaskRow(entry, true, project.cwd));
      }
    }
    if (!list.childElementCount) {
      const hint = document.createElement("div");
      hint.className = "trellis-detail-guide";
      hint.textContent = t("sessionHudTrellisPanelEmpty");
      list.appendChild(hint);
    }
  }
  panel.appendChild(list);
  const all = document.createElement("div");
  all.className = "trellis-panel-all";
  all.textContent = t("sessionHudTrellisPanelAll");
  all.addEventListener("click", () => {
    if (window.sessionHudAPI && typeof window.sessionHudAPI.openTrellisTask === "function") {
      window.sessionHudAPI.openTrellisTask({ taskPath: "", cwd: trellisPanel.cwd });
    }
  });
  panel.appendChild(all);
  return panel;
}

function reportTrellisDetailHeight() {
  const measure = () => {
    const rows = document.querySelectorAll(".trellis-detail, .trellis-task-panel");
    let total = 0;
    for (const row of rows) total += row.offsetHeight + 4; // 2px margin top + bottom
    if (window.sessionHudAPI && typeof window.sessionHudAPI.setTrellisDetailHeight === "function") {
      window.sessionHudAPI.setTrellisDetailHeight(Math.round(total));
    }
  };
  // Layout must settle before measuring; fall back to sync when rAF is
  // unavailable (test harness has no frame loop).
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(measure);
  } else {
    measure();
  }
}

function t(key) {
  const dict = i18nPayload && i18nPayload.translations ? i18nPayload.translations : {};
  return dict[key] || key;
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 5) return t("sessionJustNow");
  if (sec < 60) return t("sessionHudElapsedSec").replace("{n}", sec);
  const min = Math.floor(sec / 60);
  if (min < 5) {
    const secRem = sec % 60;
    return t("sessionHudElapsedMinSec")
      .replace("{m}", min)
      .replace("{s}", secRem);
  }
  if (min < 60) return t("sessionMinAgo").replace("{n}", min);
  const hr = Math.floor(min / 60);
  return t("sessionHrAgo").replace("{n}", hr);
}

function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1000000) {
    const formatted = (n / 1000000).toFixed(n >= 10000000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}m`;
  }
  if (n >= 1000) {
    const formatted = (n / 1000).toFixed(n >= 10000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

function titleFor(session) {
  return session.displayTitle || session.sessionTitle || session.id || "";
}

function titleUnits(value) {
  let units = 0;
  for (const ch of String(value || "")) {
    if (/\s/.test(ch)) units += 0.5;
    else units += ch.charCodeAt(0) > 0x7F ? 2 : 1;
  }
  return units;
}

function shortenHudTitle(value) {
  const full = String(value || "").replace(/\s+/g, " ").trim();
  if (!full || titleUnits(full) <= HUD_TITLE_MAX_UNITS) return full;

  let units = 0;
  let out = "";
  for (const ch of full) {
    const nextUnits = /\s/.test(ch) ? 0.5 : (ch.charCodeAt(0) > 0x7F ? 2 : 1);
    if (units + nextUnits > HUD_TITLE_MAX_UNITS) break;
    out += ch;
    units += nextUnits;
  }

  let trimmed = out.trimEnd();
  const next = full[trimmed.length] || "";
  if (/[A-Za-z0-9]/.test(trimmed.slice(-1)) && /[A-Za-z0-9]/.test(next)) {
    const wordTrimmed = trimmed.replace(/\s+\S*$/, "").trimEnd();
    if (wordTrimmed && titleUnits(wordTrimmed) >= HUD_TITLE_MAX_UNITS * 0.55) {
      trimmed = wordTrimmed;
    }
  }
  return `${trimmed}\u2026`;
}

function orderedHudSessions(currentSnapshot) {
  const sessions = Array.isArray(currentSnapshot.sessions) ? currentSnapshot.sessions : [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const ids = Array.isArray(currentSnapshot.orderedIds)
    ? currentSnapshot.orderedIds
    : sessions.map((session) => session.id);
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  const orderedIds = new Set(ordered.map((session) => session.id));
  const missing = sessions.filter((session) => !orderedIds.has(session.id));
  return ordered.concat(missing).filter(isHudSession);
}

const STATE_CHIP_MAP = {
  thinking: { key: "sessionThinking", cls: "chip-thinking" },
  working: { key: "sessionWorking", cls: "chip-working" },
  executing: { key: "sessionExecuting", cls: "chip-working" },
  juggling: { key: "sessionJuggling", cls: "chip-juggling" },
};

const EVENT_CHIP_MAP = {
  PreCompact: { key: "sessionSweeping", cls: "chip-sweeping" },
  PreCompress: { key: "sessionSweeping", cls: "chip-sweeping" },
  PermissionRequest: { key: "sessionNotification", cls: "chip-notification" },
  Elicitation: { key: "sessionNotification", cls: "chip-notification" },
  Notification: { key: "sessionNotification", cls: "chip-notification" },
  WorktreeCreate: { key: "sessionWorktree", cls: "chip-worktree" },
};

function makeChipInfo(entry) {
  return entry ? { label: t(entry.key), cls: entry.cls } : null;
}

function hasActiveSubagents(session) {
  return Number.isSafeInteger(session && session.activeSubagentCount) && session.activeSubagentCount > 0;
}

function showUnreadCompletion(session) {
  return !hasActiveSubagents(session) && !session.pendingAttention && session.badge === "done" && unreadSessions.has(session.id);
}

function stateChipInfo(session) {
  if (snapshot.hudShowStateLabels === false) {
    return session && session.startupRecovered
      ? { label: t("sessionRecovered"), cls: "chip-recovered" }
      : null;
  }
  if (session.badge === "interrupted") return { label: t("sessionBadgeInterrupted"), cls: "chip-interrupted" };
  if (session.pendingAttention) return makeChipInfo(EVENT_CHIP_MAP.PermissionRequest);
  const rawEvent = session && session.lastEvent && session.lastEvent.rawEvent;
  const eventChip = makeChipInfo(EVENT_CHIP_MAP[rawEvent]);
  if (eventChip && (hasActiveSubagents(session) || (session.badge !== "done" && session.badge !== "interrupted"))) return eventChip;
  if (hasActiveSubagents(session)) return makeChipInfo(STATE_CHIP_MAP[session.effectiveState] || STATE_CHIP_MAP.juggling);

  if (session.badge === "running") {
    const stateChip = makeChipInfo(STATE_CHIP_MAP[session.state]);
    if (stateChip) {
      return session.startupRecovered
        ? { label: `${t("sessionRecovered")} · ${stateChip.label}`, cls: `${stateChip.cls} chip-recovered` }
        : stateChip;
    }
    if (session.startupRecovered) return { label: t("sessionRecovered"), cls: "chip-recovered" };
    return { label: t("sessionBadgeRunning"), cls: "chip-working" };
  }
  if (session.badge === "interrupted") {
    return { label: t("sessionBadgeInterrupted"), cls: "chip-interrupted" };
  }
  return null;
}

function usageChipInfo(session) {
  if (snapshot.hudShowContextUsage === false) return null;
  const usage = session && session.contextUsage;
  if (!usage) return null;
  const usedKnown = Number.isFinite(Number(usage.used));
  const percentKnown = Number.isFinite(Number(usage.percent));
  if (!usedKnown && !percentKnown) return null;
  if (percentKnown) {
    const percent = Math.max(0, Math.min(100, Math.round(Number(usage.percent))));
    const hasLimit = Number.isFinite(Number(usage.limit));
    let title;
    if (usedKnown && hasLimit) {
      title = t("sessionHudContextUsageTooltip")
        .replace("{used}", formatTokenCount(usage.used))
        .replace("{limit}", formatTokenCount(usage.limit))
        .replace("{percent}", percent);
    } else if (usedKnown) {
      title = t("sessionHudContextUsageTooltipUnknownLimit").replace("{used}", formatTokenCount(usage.used));
    } else {
      // Token counts unavailable (e.g. Qoder tokenCountsAvailable:false):
      // show only the percentage, never a misleading "0 tokens" tooltip.
      title = `${percent}%`;
    }
    return {
      label: `${percent}%`,
      cls: percent >= 90 ? "usage-hot" : (percent >= 75 ? "usage-warm" : "usage-neutral"),
      title,
    };
  }
  const usedLabel = formatTokenCount(usage.used);
  return {
    label: usedLabel,
    cls: "usage-neutral",
    title: t("sessionHudContextUsageTooltipUnknownLimit").replace("{used}", usedLabel),
  };
}

// Trellis phase badge (phase 3): rendered only when the session snapshot
// carries a trellis binding. The badge is NOT a separate click target —
// clicks bubble to the row's handler, so jumping reuses the row's existing
// focus path without a new channel.
const TRELLIS_PHASE_CHIP = {
  plan: { key: "sessionHudTrellisPhasePlan", cls: "trellis-plan", hintKey: "trellisHintPlan" },
  execute: { key: "sessionHudTrellisPhaseExecute", cls: "trellis-execute", hintKey: "trellisHintExecute" },
  check: { key: "sessionHudTrellisPhaseCheck", cls: "trellis-check", hintKey: "trellisHintCheck" },
  finish: { key: "sessionHudTrellisPhaseFinish", cls: "trellis-finish", hintKey: "trellisHintFinish" },
  done: { key: "sessionHudTrellisPhaseDone", cls: "trellis-done" },
};

function trellisChipInfo(session) {
  const info = session && session.trellis;
  if (!info || typeof info !== "object") return null;
  const phase = TRELLIS_PHASE_CHIP[info.phase];
  if (!phase) return null;
  let label = t(phase.key);
  let progressText = "";
  const done = Number(info.progress && info.progress.done);
  const total = Number(info.progress && info.progress.total);
  if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
    progressText = `${Math.max(0, Math.trunc(done))}/${Math.trunc(total)}`;
    label += ` ${progressText}`;
  }
  const parallel = Number(info.parallelCount);
  if (Number.isFinite(parallel) && parallel > 1) {
    progressText += ` \u00d7${Math.trunc(parallel)}`;
    label += ` \u00d7${Math.trunc(parallel)}`;
  }
  let hint = "";
  if (phase.hintKey) {
    hint = t(phase.hintKey)
      .replace("{done}", String(Math.max(0, Math.trunc(Number(info.progress && info.progress.done) || 0))))
      .replace("{total}", String(Math.max(0, Math.trunc(Number(info.progress && info.progress.total) || 0))));
  }
  // Process-level hint (09-27 hud-process-awareness): the latest trellis
  // command from the session transcript, optionally with the workflow
  // Next-Action step. 09-28 hud-multi-project-audit: current Claude Code
  // transcripts carry no command marker at all (measured: 0 real command
  // lines on this repo's own sessions), so the row also renders from the
  // workflow-state signals alone — "Status — Next-Action" reads as the
  // same what-is-running hint because Next-Action names the live skill.
  // All signals absent → the title stays byte-identical to before.
  let title = t("sessionHudTrellisTooltip")
    .replace("{title}", info.title || info.taskPath || "")
    .replace("{phase}", t(phase.key)) + (hint ? "\n" + hint : "");
  if (info.command || info.workflowStatus || info.workflowNextAction) {
    let commandLine;
    if (info.command) {
      commandLine = t("sessionHudTrellisCommand").replace("{command}", info.command);
      if (info.workflowNextAction) commandLine += ` — ${info.workflowNextAction}`;
    } else {
      // ws-only: passthrough text, no semantic reading of the block
      // (same non-interpretation contract as before, hence no i18n key).
      commandLine = `${info.workflowStatus || ""} — ${info.workflowNextAction || ""}`.trim();
      if (commandLine === "—") commandLine = info.workflowNextAction || info.workflowStatus;
    }
    title += "\n" + commandLine;
  }
  return {
    label,
    cls: phase.cls,
    title,
    // 09-29 hud-panel-active-only (R6): the panel header renders one row
    // per session — bare task name, phase-color dot, and the running skill
    // / command on the right (step count as fallback). The phase word and
    // hint/command lines live in the row tooltip (title above).
    taskName: info.title || info.taskPath || "",
    dot: `trellis-dot-${info.phase}`,
    activity: (info.command || info.workflowNextAction || progressText).trim(),
  };
}

const BELL_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg>`;
const FOCUS_UNAVAILABLE_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l16 16"/><path d="M9.5 5h5"/><path d="M7 9h10"/><path d="M5 14h9"/><path d="M12 19h5"/></svg>`;
const FOLDER_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h6l2 2h10v9H3z"/><path d="M3 7V5h6l2 2"/></svg>`;
const PIN_SVG_FILLED = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;
const PIN_SVG_OUTLINE = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;
// Three-node tree/branch lines — the trellis workflow glyph, same stroke
// family as PIN_SVG_OUTLINE so the two HUD corner buttons read as a pair.
const TRELLIS_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="2.4"/><circle cx="5.5" cy="18.5" r="2.4"/><circle cx="18.5" cy="18.5" r="2.4"/><path d="M12 7.5V11"/><path d="M12 11l-5 5"/><path d="M12 11l5 5"/></svg>`;

function updateUnread(sessions) {
  const now = Date.now();
  const currentIds = new Set(sessions.map((s) => s.id));
  for (const id of unreadSessions) {
    if (!currentIds.has(id)) unreadSessions.delete(id);
  }
  for (const session of sessions) {
    const prev = prevBadges.get(session.id);
    const curr = session.badge;
    if (curr !== "done") {
      unreadSessions.delete(session.id);
    } else if (prev !== undefined && prev !== "done") {
      unreadSessions.add(session.id);
    } else if (prev === undefined) {
      const updatedAt = Number(session.updatedAt);
      if (Number.isFinite(updatedAt) && now - updatedAt <= RECENT_DONE_UNREAD_MS) {
        unreadSessions.add(session.id);
      }
    }
    prevBadges.set(session.id, curr);
  }
  for (const id of prevBadges.keys()) {
    if (!currentIds.has(id)) prevBadges.delete(id);
  }
}

function splitHudLayout(sessions) {
  const maxRows = snapshot.hudShowStateLabels === false
    ? HUD_MAX_EXPANDED_ROWS
    : HUD_MAX_EXPANDED_ROWS_LABELS;
  const expanded = sessions.slice(0, maxRows);
  const folded = sessions.slice(maxRows);
  return { expanded, folded };
}

function focusUnavailableTooltip(session) {
  return t(focusUnavailableReasonKey(session));
}

function showSessionFeedback(sessionId, message) {
  if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
  sessionActionFeedback = {
    sessionId,
    message,
    expiresAt: Date.now() + SESSION_ACTION_FEEDBACK_MS,
  };
  render();
  sessionActionFeedbackTimer = setTimeout(() => {
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
    render();
  }, SESSION_ACTION_FEEDBACK_MS);
}

function sessionFeedbackText(sessionId, now) {
  if (!sessionActionFeedback || sessionActionFeedback.sessionId !== sessionId) return "";
  return sessionActionFeedback.expiresAt > now ? sessionActionFeedback.message : "";
}

function openFolderFailureText(result) {
  if (result && result.status === "error" && result.message) {
    return t("sessionOpenFolderFailed").replace("{reason}", result.message);
  }
  return t("sessionOpenFolderUnavailable");
}

function createRowForSession(session, now) {
  const row = document.createElement("div");
  row.className = "row";
  const canFocus = session.canFocus === true;
  const feedbackText = sessionFeedbackText(session.id, now);
  if (!canFocus) {
    row.classList.add("row-unfocusable");
    row.title = focusUnavailableTooltip(session);
  }

  const left = document.createElement("div");
  left.className = "left";

  const dot = document.createElement("span");
  dot.className = `dot dot-${hasActiveSubagents(session) && session.badge !== "interrupted" ? "running" : (session.badge || "idle")}`;
  left.appendChild(dot);

  if (session.iconUrl) {
    const img = document.createElement("img");
    img.className = "agent-icon";
    img.alt = "";
    img.src = session.iconUrl;
    left.appendChild(img);
  }

  // Source marker for non-local sessions (compact emoji indicator)
  if (session.sourceType && session.sourceType !== "local") {
    const sourceMarker = document.createElement("span");
    sourceMarker.className = `hud-source hud-source-${session.sourceType}`;
    sourceMarker.title = session.sourceDisplayLabel || session.sourceLabel || "";
    sourceMarker.textContent = session.sourceType === "wsl" ? "🐧" : "🔗";
    left.appendChild(sourceMarker);
  }

  const title = document.createElement("span");
  const sessionTitle = titleFor(session);
  const fullTitle = session.codexProfileLabel
    ? `${session.codexProfileLabel} · ${sessionTitle}`
    : sessionTitle;
  const shortTitle = shortenHudTitle(fullTitle);
  title.className = feedbackText ? "title session-inline-feedback" : "title";
  const fallbackTag = !feedbackText && taggedFallbackTag(session);
  if (fallbackTag) {
    // Reserve the entire separator/tag, yielding project text and elapsed time
    // first when the compact HUD cannot fit every secondary field.
    title.classList.add("title-tagged-fallback");
    left.classList.add("left-tagged-fallback");
    row.classList.add("row-tagged-fallback");
    const suffix = ` · ${fallbackTag}`;
    const label = document.createElement("span");
    label.className = "title-fallback-label";
    label.textContent = fullTitle.slice(0, -suffix.length);
    const tag = document.createElement("span");
    tag.className = "title-fallback-tag";
    tag.textContent = suffix;
    title.appendChild(label);
    title.appendChild(tag);
    title.title = fullTitle;
  } else {
    title.textContent = feedbackText || shortTitle;
  }
  if (feedbackText) {
    title.title = feedbackText;
    title.setAttribute("aria-live", "polite");
  } else if (shortTitle && shortTitle !== fullTitle) {
    title.title = fullTitle;
  }
  left.appendChild(title);

  const showElapsed = snapshot.hudShowElapsed !== false;
  const right = document.createElement("span");
  right.className = "right";
  let hasRightContent = false;

  if (!feedbackText && showUnreadCompletion(session)) {
    const bell = document.createElement("span");
    bell.className = "completion-bell unread-bell";
    bell.innerHTML = BELL_SVG;
    right.appendChild(bell);
    hasRightContent = true;

  }

  const trellisInfo = feedbackText ? null : trellisChipInfo(session);
  if (trellisInfo) {
    const chip = document.createElement("span");
    chip.className = `trellis-chip ${trellisInfo.cls}`;
    chip.textContent = trellisInfo.label;
    // Native title tooltips never show in the HUD host (non-activating
    // transparent window suppresses system help tags on macOS), so the
    // phase/progress/command context rides this title. The chip is
    // informational only (09-27 hud-trellis-icon-entry): clicks bubble to
    // the row's official focus handler; the panel opens from the trellis
    // icon button beside the pin.
    chip.title = trellisInfo.title;
    right.appendChild(chip);
    hasRightContent = true;
  }

  if (!canFocus) {
    if (!feedbackText) {
      const marker = document.createElement("span");
      marker.className = "focus-unavailable";
      marker.innerHTML = FOCUS_UNAVAILABLE_SVG;
      marker.title = focusUnavailableTooltip(session);
      marker.setAttribute("aria-label", focusUnavailableTooltip(session));
      right.appendChild(marker);
      hasRightContent = true;
    }

    if (canOfferLocalFolder(session)) {
      const openFolder = document.createElement("button");
      openFolder.type = "button";
      openFolder.className = "open-folder-button";
      openFolder.innerHTML = FOLDER_SVG;
      openFolder.title = t("dashboardOpenFolder");
      openFolder.setAttribute("aria-label", t("dashboardOpenFolder"));
      openFolder.disabled = pendingFolderSessions.has(session.id);
      openFolder.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (pendingFolderSessions.has(session.id)) return;
        pendingFolderSessions.add(session.id);
        openFolder.disabled = true;
        render();
        let feedbackMessage = "";
        try {
          const result = await window.sessionHudAPI.openSessionFolder(session.id);
          if (!result || result.status !== "ok") {
            feedbackMessage = openFolderFailureText(result);
          }
        } catch (err) {
          feedbackMessage = t("sessionOpenFolderFailed")
            .replace("{reason}", err && err.message ? err.message : String(err));
          console.warn("open session folder threw:", err);
        }
        pendingFolderSessions.delete(session.id);
        if (feedbackMessage) showSessionFeedback(session.id, feedbackMessage);
        else render();
      });
      right.appendChild(openFolder);
      hasRightContent = true;
    }
  }

  if (!feedbackText && session.claudeProfileLabel) {
    const profileChip = document.createElement("span");
    profileChip.className = "profile-chip";
    profileChip.textContent = session.claudeProfileLabel;
    profileChip.title = session.claudeConfigDir
      ? `${t("sessionClaudeProfile")}: ${session.claudeConfigDir}`
      : t("sessionClaudeProfile");
    right.appendChild(profileChip);
    hasRightContent = true;
  }

  const chipInfo = feedbackText ? null : stateChipInfo(session);
  if (chipInfo) {
    const chip = document.createElement("span");
    chip.className = `state-chip ${chipInfo.cls}`;
    chip.textContent = chipInfo.label;
    right.appendChild(chip);
    hasRightContent = true;
  }

  const usageInfo = feedbackText ? null : usageChipInfo(session);
  if (usageInfo && usageInfo.label) {
    const chip = document.createElement("span");
    chip.className = `usage-chip ${usageInfo.cls}`;
    chip.textContent = usageInfo.label;
    chip.title = usageInfo.title;
    right.appendChild(chip);
    hasRightContent = true;
  }

  if (showElapsed && !feedbackText) {
    const updatedAt = Number(session.updatedAt) || now;
    const elapsed = document.createElement("span");
    elapsed.className = "elapsed";
    elapsed.dataset.updatedAt = String(updatedAt);
    elapsed.textContent = formatElapsed(now - updatedAt);
    right.appendChild(elapsed);
    hasRightContent = true;
  }

  row.appendChild(left);
  if (hasRightContent) {
    if (fallbackTag) {
      // The elapsed column contributes zero to the grid's intrinsic floor;
      // mandatory chips retain their complete width while time can ellipsize.
      right.classList.add("right-tagged-fallback");
      right.style.gridTemplateColumns = Array.from(right.children, (child) =>
        child.className === "elapsed" ? "minmax(0, 1fr)" : "max-content").join(" ");
    }
    row.appendChild(right);
  }

  if (!feedbackText && session.planProgress) {
    const plan = session.planProgress;
    const progressText = t("codexPlanProgress")
      .replace("{completed}", plan.completed)
      .replace("{total}", plan.total)
      .replace("{percent}", plan.percent);
    // An absolute 2px overlay uses no horizontal flex space, including at
    // 160% HUD scale. The full steps/percentage stay available on hover.
    const track = document.createElement("div");
    track.className = "plan-progress-track";
    track.setAttribute("aria-label", progressText);
    const fill = document.createElement("div");
    fill.className = "plan-progress-fill";
    fill.style.width = String(Math.max(0, Math.min(100, plan.percent))) + "%";
    track.appendChild(fill);
    row.appendChild(track);
    row.title = row.title ? row.title + " · " + progressText : progressText;
  }

  // 09-27 hud-trellis-icon-entry: back to the fork-official single-click
  // semantics — dismiss the unread bell, jump to the terminal (or explain
  // why not), and ack the completion fire-and-forget. The trellis panel
  // moved to its own icon button; the jump keeps an open panel alive
  // (09-28 hud-jump-keeps-panel) — the HUD anchor is unchanged and the
  // panel's owner row stays expanded, so the panel is still there when
  // the user comes back from the terminal.
  row.addEventListener("click", () => {
    unreadSessions.delete(session.id);
    if (canFocus) {
      render();
      window.sessionHudAPI.focusSession(session.id);
    } else {
      showSessionFeedback(session.id, focusUnavailableTooltip(session));
    }
    if (window.sessionHudAPI && typeof window.sessionHudAPI.ackCompletion === "function") {
      Promise.resolve(window.sessionHudAPI.ackCompletion(session.id)).catch((err) => {
        console.warn("ack completion threw:", err);
      });
    }
  });

  return row;
}

function createFoldedRow(count) {
  const row = document.createElement("div");
  row.className = "row row-folded";

  const left = document.createElement("div");
  left.className = "left";

  const dot = document.createElement("span");
  dot.className = "dot dot-idle";
  left.appendChild(dot);

  const title = document.createElement("span");
  title.className = "title";
  title.textContent = t("sessionHudOtherActive").replace("{n}", count);
  left.appendChild(title);

  row.appendChild(left);

  row.addEventListener("click", () => {
    window.sessionHudAPI.openDashboard();
  });

  return row;
}

function createPinButton(pinned) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = pinned ? "pin-btn pinned" : "pin-btn";
  btn.innerHTML = pinned ? PIN_SVG_FILLED : PIN_SVG_OUTLINE;
  const tipKey = pinned ? "sessionHudUnpinTooltip" : "sessionHudPinTooltip";
  btn.title = t(tipKey);
  btn.setAttribute("aria-label", t(tipKey));
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    window.sessionHudAPI.setPinned(!pinned);
  });
  return btn;
}

// 09-27 hud-trellis-icon-entry: the trellis panel's ONLY entry — a permanent
// icon button beside the pin. Row clicks are back to the fork-official jump
// semantics, so the project task panel lives behind this button.
function createTrellisToggleButton() {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = trellisPanel.open ? "trellis-btn active" : "trellis-btn";
  btn.innerHTML = TRELLIS_SVG;
  btn.title = t("sessionHudTrellisToggleTooltip");
  btn.setAttribute("aria-label", t("sessionHudTrellisToggleTooltip"));
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    // No cwd-bearing session → nothing to anchor a panel to, no-op.
    const anchor = lastBoundExpandedSession();
    if (anchor) toggleTrellisPanel(anchor);
  });
  return btn;
}

function render() {
  const sessions = orderedHudSessions(snapshot);
  const currentIds = new Set(sessions.map((session) => session.id));
  for (const sessionId of pendingFolderSessions) {
    if (!currentIds.has(sessionId)) pendingFolderSessions.delete(sessionId);
  }
  if (sessionActionFeedback && !currentIds.has(sessionActionFeedback.sessionId)) {
    if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
  }
  updateUnread(sessions);
  hudEl.replaceChildren();
  hudEl.classList.add("has-pin");
  // The HUD shows sessions only; account quota now lives in the pet-attached
  // quota ring window (quota-ring.html).
  if (!sessions.length) return;

  const now = Date.now();
  const { expanded, folded } = splitHudLayout(sessions);

  for (const session of expanded) {
    hudEl.appendChild(createRowForSession(session, now));
  }
  // The panel lives BELOW all session rows (project-scoped, opened from the
  // trellis icon button beside the pin). Its owner just has to still be an
  // expanded row — an active-task binding is NOT required (the task may
  // have been archived while the panel was open; the list keeps serving
  // from disk).
  if (trellisPanel.open) {
    const owner = expanded.find((session) => session.id === trellisPanel.sessionId);
    if (owner) {
      hudEl.appendChild(createTrellisPanel(owner, sessions));
    } else {
      closeTrellisPanel();
    }
  }
  reportTrellisDetailHeight();
  if (folded.length > 0) {
    hudEl.appendChild(createFoldedRow(folded.length));
  }

  hudEl.appendChild(createPinButton(snapshot.hudPinned === true));
  hudEl.appendChild(createTrellisToggleButton());
}

function updateElapsedLabels() {
  const now = Date.now();
  for (const elapsed of document.querySelectorAll(".elapsed[data-updated-at]")) {
    const updatedAt = Number(elapsed.dataset.updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    elapsed.textContent = formatElapsed(now - updatedAt);
  }
}

async function init() {
  window.sessionHudAPI.onLangChange((payload) => {
    i18nPayload = payload || i18nPayload;
    render();
  });
  window.sessionHudAPI.onSessionSnapshot((nextSnapshot) => {
    snapshot = nextSnapshot || snapshot;
    render();
  });

  i18nPayload = await window.sessionHudAPI.getI18n() || i18nPayload;
  render();
  setInterval(updateElapsedLabels, 1000);
}

init().catch((err) => {
  hudEl.textContent = err && err.message ? err.message : String(err);
});
