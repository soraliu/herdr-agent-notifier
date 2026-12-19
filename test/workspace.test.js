const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);

async function fixture(t, workspaces = ["a", "b", "c"].map(workspace_id => ({ workspace_id }))) {
  const dir = fs.mkdtempSync("/tmp/notifier-");
  const calls = [];
  let holdSnapshot;
  const snapshot = { workspaces, agents: [], panes: [{ pane_id: "p", workspace_id: "c" }] };
  const server = net.createServer(socket => {
    let input = "";
    socket.on("data", chunk => {
      input += chunk;
      if (!input.includes("\n")) return;
      const { id, method, params } = JSON.parse(input);
      if (method !== "session.snapshot") calls.push({ method, params });
      const response = JSON.stringify({ id, result: { snapshot } }) + "\n";
      const reply = () => socket.end(response);
      if (method === "session.snapshot" && holdSnapshot) {
        holdSnapshot(reply);
        holdSnapshot = null;
      } else reply();
    });
  });
  server.listen(dir + "/sock");
  await require("node:events").once(server, "listening");
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function send(agent_status) {
    const data = { pane_id: "p", workspace_id: "c", agent_status };
    await run(process.execPath, [require.resolve("../hooks/on-agent-status")], {
      env: {
        HERDR_PLUGIN_STATE_DIR: dir,
        HERDR_SOCKET_PATH: dir + "/sock",
        HERDR_PLUGIN_EVENT_JSON: JSON.stringify({ event: "pane_agent_status_changed", data }),
      },
    });
    return JSON.parse(fs.readFileSync(dir + "/notifications.json")).notifications;
  }
  return { send, calls, snapshot, pause: () => new Promise(resolve => { holdSnapshot = resolve; }) };
}

test("完成时保留通知和 pane 标题，不移动 workspace 或切焦点", async t => {
  const { send, calls, snapshot } = await fixture(t);
  snapshot.panes[0].terminal_title = "test pane";
  const [entry] = await send("done");
  assert.equal(entry.status, "done");
  assert.equal(entry.pane_title, "test pane");
  assert.deepEqual(calls, []);
});

test("受阻时保留通知，不移动 worktree 分组", async t => {
  const { send, calls } = await fixture(t, [
    { workspace_id: "a" },
    { workspace_id: "b", worktree: { repo_key: "repo", is_linked_worktree: false } },
    { workspace_id: "d" },
    { workspace_id: "c", worktree: { repo_key: "repo", is_linked_worktree: true } },
    { workspace_id: "e", worktree: { repo_key: "repo", is_linked_worktree: true } },
  ]);
  assert.equal((await send("blocked"))[0].status, "blocked");
  assert.deepEqual(calls, []);
});

test("启动 idle 不移动，working 后的 idle 算完成", async t => {
  const { send, calls, snapshot } = await fixture(t);
  snapshot.agents.push({ pane_id: "p", workspace_id: "c", agent: "codex" });
  for (const status of ["idle", "working"]) assert.deepEqual(await send(status), []);
  assert.deepEqual(calls, []);
  assert.equal((await send("idle"))[0].status, "done");
  assert.deepEqual(calls, []);
});

test("已经排在首位或 pane 消失时保留通知，不移动", async t => {
  const { send, calls, snapshot } = await fixture(t);
  snapshot.workspaces.reverse();
  assert.equal((await send("blocked"))[0].status, "blocked");
  snapshot.workspaces.reverse();
  snapshot.panes = [];
  assert.equal((await send("done"))[0].status, "done");
  assert.deepEqual(calls, []);
});

test("较早的快照晚返回时不覆盖新通知", { timeout: 5000 }, async t => {
  const { send, calls, snapshot, pause } = await fixture(t);
  snapshot.panes[0].terminal_title = "old";
  const pending = pause();
  const first = send("blocked");
  const resume = await pending;
  snapshot.panes[0].terminal_title = "new";
  await send("done");
  resume();
  const [entry] = await first;
  assert.equal(entry.status, "done");
  assert.equal(entry.pane_title, "new");
  assert.deepEqual(calls, []);
});
