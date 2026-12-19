// Event hooks: pane.agent_status_changed + pane.agent_detected + pane.exited
//
// Semantics: any completed turn (working -> idle/done) or blocked prompt is a
// notification, regardless of whether the user was watching that tab (herdr
// reports "idle" instead of "done" once a pane has been seen — we must not
// drop those). Entries are removed only by explicit user action (Enter/d/D in
// the popup) or when the pane exits. Initial idle (agent startup, no prior
// working) is not a notification.
//
// pane.focused maintains the LRU order of the "recently agents" tab: every
// time the user focuses an agent pane, its recent entry's `at` becomes now
// (last-visit time) and it is recorded as the current agent pane, which the
// strip excludes from the list (you are already there).
//
// pane.agent_detected feeds the same list: it fires whenever a pane gains an
// agent label (new agent pane, or a different agent taking over the pane) and
// when the label is released (agent left). We upsert state.recent
// {pane_id, agent, at}; a re-detection of the same agent (e.g. after a herdr
// server restart) keeps the entry's time, a label change resets it.
// pane.exited drops the entry.
//
// Recorded entries are enriched best-effort: one `session.snapshot` RPC right
// after the state write fills agent type, cwd, pane title, tab and workspace
// labels; the agent session jsonl (path from agent_session) is scanned for
// its name. Every piece is optional — anything unavailable is simply skipped.
"use strict";
const fs = require("fs");
const { mutateState, rpc, readSessionName, shortSession } = require("./lib");

// How much of a session jsonl to scan for title records. pi/omp append the
// name near the head of the file (session start / rename), so a 1 MiB prefix
// is plenty and keeps the hook fast even for huge sessions.
const SESSION_NAME_READ_BYTES = 1024 * 1024;

function main() {
  const envelope = JSON.parse(process.env.HERDR_PLUGIN_EVENT_JSON || "{}");
  // herdr passes the subscription-stream shape: event is the underscore
  // form ("pane_agent_status_changed") and data embeds a redundant type field.
  const eventName = envelope.event || (envelope.data && envelope.data.type) || "";
  const data = envelope.data || {};

  if (eventName === "pane_focused" || eventName === "pane.focused") {
    const paneId = data.pane_id;
    if (!paneId) return;
    // The invocation context tells us whether the newly focused pane is an
    // agent pane (focused_pane_agent); plain shell panes skip straight out.
    const context = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON || "{}");
    if (!context.focused_pane_agent) return;
    const now = new Date().toISOString();
    mutateState((state) => {
      const entry = (state.recent || []).find((r) => r.pane_id === paneId);
      if (!entry) return; // not a tracked agent pane (detection race) — skip
      entry.at = now;
      state.last_agent_focus = paneId;
      state.seq += 1;
    });
    return;
  }
  if (eventName === "pane_agent_exited" || eventName === "pane.exited") {
    const paneId = data.pane_id;
    if (!paneId) return;
    mutateState((state) => {
      state.seq += 1;
      state.working = (state.working || []).filter((p) => p !== paneId);
      state.notifications = state.notifications.filter((n) => n.pane_id !== paneId);
      state.recent = (state.recent || []).filter((r) => r.pane_id !== paneId);
      if (state.last_agent_focus === paneId) state.last_agent_focus = null;
    });
    return;
  }
  if (eventName === "pane_agent_detected" || eventName === "pane.agent_detected") {
    const paneId = data.pane_id;
    if (!paneId) return;
    const now = new Date().toISOString();
    if (data.released) {
      // agent left the pane — it is no longer an agent pane
      mutateState((state) => {
        state.seq += 1;
        state.recent = (state.recent || []).filter((r) => r.pane_id !== paneId);
      });
      return;
    }
    const agent = data.agent || null;
    mutateState((state) => {
      state.seq += 1;
      state.recent = state.recent || [];
      const existing = state.recent.find((r) => r.pane_id === paneId);
      if (existing) {
        // same agent re-detected (server restart) keeps its original open
        // time; a different agent taking over the pane counts as newly opened
        if (agent && existing.agent !== agent) {
          existing.agent = agent;
          existing.at = now;
        }
        if (data.workspace_id) existing.workspace_id = data.workspace_id;
      } else {
        state.recent.push({
          pane_id: paneId,
          agent,
          workspace_id: data.workspace_id || null,
          at: now,
        });
      }
      if (state.recent.length > 100) {
        state.recent.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
        state.recent.length = 100;
      }
    });
    return;
  }
  if (eventName !== "pane_agent_status_changed" && eventName !== "pane.agent_status_changed") return;

  const paneId = data.pane_id;
  const status = data.agent_status;
  if (!paneId || !status) return;
  // The event payload itself carries the agent label (richer than the hook context).
  const context = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON || "{}");
  const agent = data.agent || context.agent || context.agent_name || null;
  const workspaceId = data.workspace_id || context.workspace_id || null;

  let recorded = false;
  const saved = mutateState((state) => {
    state.seq += 1;
    state.working = state.working || [];
    if (status === "working") {
      if (!state.working.includes(paneId)) state.working.push(paneId);
      return;
    }
    if (status === "blocked") {
      state.working = state.working.filter((p) => p !== paneId);
      upsertNotification(state, { paneId, agent, status, workspaceId });
      recorded = true;
      return;
    }
    // idle / done / unknown — terminal states.
    // `done` is itself a completion signal (herdr reports Idle+unseen as done),
    // so it records regardless of the working set — a missed `working` event
    // (server restart, state reset mid-run, hook race) must not drop it.
    // `idle` records only when a working turn was tracked.
    const completedTurn = state.working.includes(paneId);
    state.working = state.working.filter((p) => p !== paneId);
    if (status === "done") {
      upsertNotification(state, { paneId, agent, status: "done", workspaceId });
      recorded = true;
      return;
    }
    if (!completedTurn) return; // initial idle / unknown noise — not a notification
    if (status === "unknown") return; // agent died mid-turn; pane.exited handles cleanup
    // Map idle to done for display: a completed turn that herdr reports as
    // idle (because the pane was already seen) is still a completion.
    upsertNotification(state, { paneId, agent, status: "done", workspaceId });
    recorded = true;
  });

  if (recorded) enrichEntry(paneId, saved.seq).catch(() => {});
}

function upsertNotification(state, { paneId, agent, status, workspaceId }) {
  const now = new Date();
  const entry = {
    pane_id: paneId,
    agent,
    status,
    workspace_id: workspaceId,
    at: now.toISOString(),
    seq: state.seq,
  };
  state.notifications = state.notifications.filter((n) => n.pane_id !== paneId);
  state.notifications.push(entry);
}

// Best-effort enrichment: one snapshot RPC, then a locked merge. Fields the
// snapshot cannot provide (pane already gone, no agent_session yet) are
// simply left unset — the strip skips missing pieces.
async function enrichEntry(paneId, seq) {
  const response = await rpc("session.snapshot", {}, 4000);
  // rpc resolves the full response envelope ({id, result}); the snapshot
  // method nests its payload once more: result.snapshot.{agents,workspaces,…}.
  const snap = (response && response.result && response.result.snapshot) || {};
  const agents = snap.agents;
  const agent = agents.find((a) => a.pane_id === paneId);
  const workspaces = Array.isArray(snap.workspaces) ? snap.workspaces : [];
  const panes = snap.panes || [];
  const pane = panes.find((p) => p.pane_id === paneId);
  const tabs = Array.isArray(snap.tabs) ? snap.tabs : [];
  const wsLabel = (id) => {
    const ws = workspaces.find((w) => w.workspace_id === id);
    return ws ? ws.label : null;
  };
  const tabLabel = (wsId, tabId) => {
    const tab = tabs.find((t) => t.tab_id === tabId && (t.workspace_id === wsId || !t.workspace_id));
    return tab ? tab.label : null;
  };

  // Session name lives in the agent's own session journal (jsonl title
  // records), not in the herdr snapshot — read it outside the state lock.
  let sessionName = null;
  let sessionId = null;
  const session = agent && agent.agent_session;
  if (session && typeof session.value === "string" && session.value) {
    if (/\.jsonl?$/i.test(session.value) && session.value.includes("/")) {
      sessionName = readSessionName(session.value);
      sessionId = shortSession(session.value);
    } else {
      sessionId = shortSession(session.value);
    }
  }

  const updated = mutateState((state) => {
    const entry = (state.notifications || []).find((n) => n.pane_id === paneId);
    if (entry?.seq !== seq) return;
    state.seq += 1;
    if (agent) {
      entry.agent = agent.agent || entry.agent;
      entry.pane_title = agent.terminal_title || null;
      entry.cwd = agent.cwd || agent.foreground_cwd || null;
      entry.workspace = wsLabel(agent.workspace_id) || null;
      entry.tab = tabLabel(agent.workspace_id, agent.tab_id) || null;
    } else {
      // Pane no longer reports agent info; fall back to pane list for titles.
      if (pane) {
        entry.pane_title = pane.terminal_title || pane.title || null;
        entry.cwd = pane.cwd || null;
      }
      entry.workspace = wsLabel(entry.workspace_id) || null;
    }
    if (sessionName) entry.session_name = sessionName;
    if (sessionId) entry.session = sessionId;
  });
  if (updated.notifications.at(-1)?.seq !== seq) return;
  const id = agent?.workspace_id || pane?.workspace_id;
  const target = workspaces.find(w => w.workspace_id === id);
  if (!target || target === workspaces[0]) return;

  // 和 Herdr 侧栏一致，只有主目录和 linked worktree 同时存在时才成组。
  const key = target.worktree?.repo_key;
  const group = key ? workspaces.filter(w => w.worktree?.repo_key === key) : [];
  if (group.some(w => w.worktree.is_linked_worktree) &&
      group.some(w => !w.worktree.is_linked_worktree)) {
    if (group[0] === workspaces[0]) return;
    await rpc("workspace.move_block", {
      workspace_ids: group.map(w => w.workspace_id),
      before_workspace_id: workspaces[0].workspace_id,
    });
  } else {
    await rpc("workspace.move", { workspace_id: id, insert_index: 0 });
  }
}

main();
