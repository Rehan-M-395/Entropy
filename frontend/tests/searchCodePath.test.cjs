const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { resolveSearchCodeDirectory } = require("../electron/searchCodePath.cjs");

test("search_code accepts a workspace directory", async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-search-path-"));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, "src");
  await fs.mkdir(source);
  const resolved = await resolveSearchCodeDirectory(
    workspace,
    "src",
    async (root, relative) => path.resolve(root, relative),
    (target) => fs.stat(target),
  );
  assert.equal(resolved, source);
});

test("search_code rejects a file path with a read_file correction", async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-search-path-"));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const sourceFile = path.join(workspace, "src.py");
  await fs.writeFile(sourceFile, "print('hello')");
  await assert.rejects(
    resolveSearchCodeDirectory(
      workspace,
      "src.py",
      async (root, relative) => path.resolve(root, relative),
      (target) => fs.stat(target),
    ),
    /search_code path "src.py" resolves to a file. Use read_file/,
  );
});

test("search_code leaves workspace path security to the scoped resolver", async () => {
  const denied = new Error("Path is outside the workspace");
  await assert.rejects(
    resolveSearchCodeDirectory(
      "/workspace",
      "../outside",
      async () => { throw denied; },
      async () => { throw new Error("stat must not run"); },
    ),
    (error) => error === denied,
  );
});
