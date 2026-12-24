const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { AITerminalManager, safeAutoCommand, redact } = require("../electron/aiTerminalManager.cjs");

async function setup(options = {}) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-ai-terminal-"));
  const workspace = path.join(parent, "workspace");
  await fs.mkdir(workspace);
  let counter = 0;
  const manager = new AITerminalManager({ idFactory: () => `id-${++counter}`, ...options });
  return { parent, workspace, manager, cleanup: () => fs.rm(parent, { recursive: true, force: true }) };
}

const waitFor = async (predicate, timeout = 3000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
  throw new Error("Timed out waiting for process");
};

test("command proposal waits for approval and returns a process id, output, and exit code", async () => {
  const env = await setup();
  try {
    const proposal = await env.manager.propose(env.workspace, { command: "printf 'actual output'; exit 7" }, "ask");
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.process_id, undefined);
    const accepted = await env.manager.accept(proposal.proposal_id, env.workspace);
    assert.ok(["running", "completed"].includes(accepted.status));
    assert.ok(accepted.process_id);
    await waitFor(() => env.manager.processes.get(accepted.process_id).status === "completed");
    const output = env.manager.getOutput(accepted.process_id, env.workspace);
    assert.equal(output.stdout, "");
    const completed = env.manager.view(env.manager.proposals.get(proposal.proposal_id));
    assert.equal(completed.exit_code, 7);
    assert.equal(completed.stdout, "actual output");
  } finally { await env.cleanup(); }
});

test("rejecting a proposal never starts the command", async () => {
  const env = await setup();
  try {
    const proposal = await env.manager.propose(env.workspace, { command: "touch should-not-exist" }, "ask");
    const rejected = await env.manager.reject(proposal.proposal_id, env.workspace);
    assert.equal(rejected.status, "rejected");
    await assert.rejects(fs.access(path.join(env.workspace, "should-not-exist")));
  } finally { await env.cleanup(); }
});

test("workspace traversal, absolute paths and symlink working directories are rejected", async () => {
  const env = await setup();
  try {
    await assert.rejects(env.manager.propose(env.workspace, { command: "pwd", working_directory: "../" }, "ask"), /relative to the active workspace/);
    await assert.rejects(env.manager.propose(env.workspace, { command: "pwd", working_directory: env.parent }, "ask"), /relative to the active workspace/);
    await fs.symlink(env.parent, path.join(env.workspace, "escape"));
    await assert.rejects(env.manager.propose(env.workspace, { command: "pwd", working_directory: "escape" }, "ask"), /Symbolic links/);
  } finally { await env.cleanup(); }
});

test("auto approval starts only exact safe checks", async () => {
  const env = await setup();
  try {
    assert.equal(safeAutoCommand("pwd"), true);
    assert.equal(safeAutoCommand("git status --short"), false);
    assert.equal(safeAutoCommand("git status --short; touch x"), false);
    assert.ok(["running", "completed"].includes((await env.manager.propose(env.workspace, { command: "pwd" }, "auto")).status));
    const unsafe = await env.manager.propose(env.workspace, { command: "npm install" }, "auto");
    assert.equal(unsafe.status, "pending");
    assert.equal(unsafe.process_id, undefined);
  } finally { env.manager.shutdown(); await env.cleanup(); }
});

test("interactive input is written to an owned running process and output retrieval is incremental", async () => {
  const env = await setup();
  try {
    const proposal = await env.manager.propose(env.workspace, { command: "read value; printf 'got:%s' \"$value\"" }, "ask");
    const accepted = await env.manager.accept(proposal.proposal_id, env.workspace);
    await env.manager.input(accepted.process_id, env.workspace, "hello\n");
    await waitFor(() => env.manager.processes.get(accepted.process_id).status === "completed");
    const first = env.manager.getOutput(accepted.process_id, env.workspace);
    assert.equal(first.stdout, "got:hello");
    assert.equal(env.manager.getOutput(accepted.process_id, env.workspace).stdout, "");
    assert.throws(() => env.manager.getOutput(accepted.process_id, env.parent), /active workspace/);
  } finally { await env.cleanup(); }
});

test("process stop, timeout and captured output limit are enforced", async () => {
  const env = await setup({ outputLimit: 32 });
  try {
    const large = await env.manager.propose(env.workspace, { command: "printf '1234567890123456789012345678901234567890'" }, "ask");
    const started = await env.manager.accept(large.proposal_id, env.workspace);
    await waitFor(() => env.manager.processes.get(started.process_id).status === "completed");
    const capped = env.manager.view(env.manager.proposals.get(large.proposal_id));
    assert.equal(capped.stdout.length, 32);
    assert.equal(env.manager.proposals.get(large.proposal_id).stdout_truncated, true);

    const long = await env.manager.propose(env.workspace, { command: "sleep 4", timeout: 1000 }, "ask");
    const longStarted = await env.manager.accept(long.proposal_id, env.workspace);
    assert.equal((await env.manager.stop(longStarted.process_id, env.workspace)).stopped, true);
    await waitFor(() => env.manager.processes.get(longStarted.process_id).status !== "running");

    const timed = await env.manager.propose(env.workspace, { command: "sleep 4", timeout: 1000 }, "ask");
    const timedStarted = await env.manager.accept(timed.proposal_id, env.workspace);
    await waitFor(() => env.manager.processes.get(timedStarted.process_id).status === "timeout", 3000);
  } finally { env.manager.shutdown(); await env.cleanup(); }
});

test("multiple processes are independently tracked and shutdown stops running work", async () => {
  const env = await setup();
  try {
    const first = await env.manager.propose(env.workspace, { command: "sleep 5" }, "ask");
    const second = await env.manager.propose(env.workspace, { command: "sleep 5" }, "ask");
    const startedFirst = await env.manager.accept(first.proposal_id, env.workspace);
    const startedSecond = await env.manager.accept(second.proposal_id, env.workspace);
    assert.notEqual(startedFirst.process_id, startedSecond.process_id);
    assert.equal(env.manager.processes.size, 2);
    env.manager.shutdown();
    await waitFor(() => env.manager.processes.get(startedFirst.process_id).status !== "running"
      && env.manager.processes.get(startedSecond.process_id).status !== "running");
  } finally { env.manager.shutdown(); await env.cleanup(); }
});

test("secrets are redacted from captured output", () => {
  assert.equal(redact("API_KEY=private123"), "API_KEY=[REDACTED]");
});
