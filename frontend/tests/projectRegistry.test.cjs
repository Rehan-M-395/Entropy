const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { ProjectRegistry } = require("../electron/projectRegistry.cjs");

test("project IDs persist across registry reload and workspace rename", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-projects-"));
  try {
    const registryPath = path.join(root, "user-data", "workspace-projects.json");
    const workspace = path.join(root, "one", "same-name");
    const moved = path.join(root, "moved", "same-name");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(path.dirname(moved), { recursive: true });
    let nextId = 0;
    const registry = new ProjectRegistry({ idFactory: () => `project-${++nextId}` });
    await registry.load(registryPath);
    const original = await registry.getProjectId(workspace);
    await fs.rename(workspace, moved);
    assert.equal(await registry.getProjectId(moved), original);

    const second = path.join(root, "two", "same-name");
    await fs.mkdir(second, { recursive: true });
    const secondId = await registry.getProjectId(second);
    assert.notEqual(secondId, original);

    const reopenedRegistry = new ProjectRegistry();
    await reopenedRegistry.load(registryPath);
    assert.equal(await reopenedRegistry.getProjectId(moved), original);
    assert.equal(await reopenedRegistry.getProjectId(second), secondId);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
