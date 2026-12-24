const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { scanWorkspaceCode } = require("../electron/searchCodeScanner.cjs");
const { resolveSearchCodeDirectory } = require("../electron/searchCodePath.cjs");

const excludedDirectories = new Set([".git", "node_modules", "dist", "build", "target", ".venv", "venv", "__pycache__", ".next", "coverage"]);
const isSecretPath = (relative) => relative.split(/[\\/]+/).some((part) => /(^\.env(?:\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|id_rsa|id_ed25519|credentials|secrets?\.)/i.test(part));

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-search-code-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function scan(root, options = {}) {
  return scanWorkspaceCode({
    root,
    relativeRoot: ".",
    query: "needle",
    excludedDirectories,
    isSecretPath,
    ...options,
  });
}

test("finds a match beyond the previous 300-entry traversal cap", async (t) => {
  const root = await workspace(t);
  let yields = 0;
  for (let index = 0; index < 301; index += 1) {
    const name = "file-" + String(index).padStart(3, "0") + ".txt";
    await fs.writeFile(path.join(root, name), index === 300 ? "needle here" : "no match");
  }

  const result = await scan(root, {
    maxFiles: 400,
    timeLimitMs: 10000,
    yieldToEventLoop: async () => { yields += 1; },
  });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].path, "file-300.txt");
  assert.equal(result.matches[0].line, 1);
  assert.equal(result.matches[0].text, "needle here");
  assert.equal(result.files_scanned, 301);
  assert.equal(result.traversal_completed, true);
  assert.ok(yields >= 4);
});

test("searches beyond the former depth-32 limit", async (t) => {
  const root = await workspace(t);
  let nested = root;
  let relative = "";
  for (let depth = 0; depth < 40; depth += 1) {
    nested = path.join(nested, "d" + depth);
    relative = relative ? relative + "/d" + depth : "d" + depth;
    await fs.mkdir(nested);
  }
  await fs.writeFile(path.join(nested, "deep.txt"), "needle at depth 40");

  const result = await scan(root, { maxFiles: 10, timeLimitMs: 10000 });
  assert.equal(result.matches[0].path, relative + "/deep.txt");
  assert.equal(result.traversal_completed, true);
});

test("reports when the configured file limit stops traversal", async (t) => {
  const root = await workspace(t);
  for (let index = 0; index < 5; index += 1) {
    await fs.writeFile(path.join(root, String(index) + ".txt"), "no match");
  }

  const result = await scan(root, { maxFiles: 3, timeLimitMs: 10000 });
  assert.equal(result.files_scanned, 3);
  assert.equal(result.files_considered, 3);
  assert.equal(result.traversal_completed, false);
  assert.equal(result.stop_reason, "file_limit");
  assert.equal(result.match_limit_reached, false);
});

test("reports when the configured time limit stops traversal", async (t) => {
  const root = await workspace(t);
  for (let index = 0; index < 5; index += 1) {
    await fs.writeFile(path.join(root, String(index) + ".txt"), "no match");
  }
  let clock = 0;
  const result = await scan(root, {
    maxFiles: 20,
    timeLimitMs: 3,
    yieldEvery: 1,
    now: () => clock,
    yieldToEventLoop: async () => { clock += 2; },
  });
  assert.equal(result.traversal_completed, false);
  assert.equal(result.stop_reason, "time_limit");
  assert.equal(result.skip_reasons.time_limit, 0);
  assert.ok(result.files_scanned < 5);
});

test("reports match limit separately from traversal completion", async (t) => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, "matches.txt"), "needle one\nneedle two\nneedle three");
  await fs.writeFile(path.join(root, "other.txt"), "needle four");

  const result = await scan(root, { maxResults: 2, timeLimitMs: 10000 });
  assert.equal(result.matches.length, 2);
  assert.equal(result.match_limit_reached, true);
  assert.equal(result.traversal_completed, false);
  assert.equal(result.stop_reason, "match_limit");
  assert.equal(result.truncated, true);
  assert.deepEqual(Object.keys(result.matches[0]).sort(), ["line", "path", "text"]);
});

test("caps max_results at 100", async (t) => {
  const root = await workspace(t);
  const content = Array.from({ length: 120 }, (_, index) => "needle line " + index).join("\n");
  await fs.writeFile(path.join(root, "many.txt"), content);

  const result = await scan(root, { maxResults: 500, timeLimitMs: 10000 });
  assert.equal(result.matches.length, 100);
  assert.equal(result.match_limit_reached, true);
  assert.equal(result.traversal_completed, false);
});

test("skips binary and oversized files and reports their reasons", async (t) => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, "binary.dat"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0]));
  await fs.writeFile(path.join(root, "large.txt"), Buffer.alloc(1024 * 1024 + 1, "a"));
  await fs.writeFile(path.join(root, "normal.txt"), "no match");

  const result = await scan(root, { maxFiles: 10, timeLimitMs: 10000 });
  assert.equal(result.traversal_completed, true);
  assert.equal(result.matches.length, 0);
  assert.equal(result.files_skipped, 2);
  assert.equal(result.skip_reasons.binary, 1);
  assert.equal(result.skip_reasons.oversized, 1);
  assert.equal(result.files_scanned, 1);
});

test("keeps secret, hidden, excluded, and symlink entries out of search", async (t) => {
  const root = await workspace(t);
  const outside = await workspace(t);
  await fs.writeFile(path.join(root, "visible.txt"), "no match");
  await fs.writeFile(path.join(root, ".hidden.txt"), "needle");
  await fs.writeFile(path.join(root, ".env"), "needle");
  await fs.mkdir(path.join(root, "node_modules"));
  await fs.writeFile(path.join(root, "node_modules", "hidden.txt"), "needle");
  await fs.writeFile(path.join(outside, "outside.txt"), "needle");
  await fs.symlink(path.join(outside, "outside.txt"), path.join(root, "linked.txt"));

  const result = await scan(root, { maxFiles: 10, timeLimitMs: 10000 });
  assert.equal(result.matches.length, 0);
  assert.equal(result.traversal_completed, true);
  assert.equal(result.skip_reasons.hidden, 2);
  assert.equal(result.skip_reasons.excluded_directory, 1);
  assert.equal(result.skip_reasons.symlink, 1);
});

test("rejects paths outside the workspace before scanner filesystem access", async () => {
  const outsidePathError = new Error("Path is outside the workspace");
  let statCalled = false;
  await assert.rejects(
    resolveSearchCodeDirectory(
      "/workspace",
      "../outside",
      async () => { throw outsidePathError; },
      async () => { statCalled = true; throw new Error("stat should not run"); },
    ),
    (error) => error === outsidePathError,
  );
  assert.equal(statCalled, false);
});
