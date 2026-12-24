const path = require("node:path");
const { randomUUID } = require("node:crypto");

class ProjectRegistry {
  constructor({ fsPromises = require("node:fs/promises"), idFactory = randomUUID } = {}) {
    this.fs = fsPromises;
    this.idFactory = idFactory;
    this.entries = [];
    this.filePath = null;
    this.queue = Promise.resolve();
    this.lookupQueue = Promise.resolve();
    this.loadFailed = false;
  }

  async load(filePath) {
    this.filePath = filePath;
    try {
      const records = JSON.parse(await this.fs.readFile(filePath, "utf8"));
      if (Array.isArray(records)) this.entries = records.filter((item) => typeof item?.id === "string" && typeof item?.path === "string");
    } catch (error) {
      if (error.code !== "ENOENT") { this.loadFailed = true; throw error; }
    }
  }

  async persist() {
    if (!this.filePath) return;
    const operation = this.queue.catch(() => {}).then(async () => {
      await this.fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${this.idFactory()}.tmp`;
      await this.fs.writeFile(temporary, JSON.stringify(this.entries, null, 2), { mode: 0o600 });
      await this.fs.rename(temporary, this.filePath);
    });
    this.queue = operation;
    return operation;
  }

  async getProjectId(workspacePath) {
    const operation = this.lookupQueue.catch(() => {}).then(() => this.lookupProjectId(workspacePath));
    this.lookupQueue = operation;
    return operation;
  }

  async lookupProjectId(workspacePath) {
    if (this.loadFailed) throw new Error("Project identity storage could not be read; refusing to create a replacement identity");
    const workspace = await this.fs.realpath(workspacePath);
    const stat = await this.fs.stat(workspace);
    if (!stat.isDirectory()) throw new Error("Project path is not a directory");
    const identity = Number(stat.ino) ? `${stat.dev}:${stat.ino}` : null;
    let entry = identity ? this.entries.find((item) => item.identity === identity) : null;
    if (!entry) entry = this.entries.find((item) => item.path === workspace && (!item.identity || !identity));
    if (entry) {
      if (entry.path !== workspace || entry.identity !== identity) {
        entry.path = workspace;
        entry.identity = identity;
        await this.persist();
      }
      return entry.id;
    }
    const projectId = this.idFactory();
    this.entries.push({ id: projectId, path: workspace, identity });
    await this.persist();
    return projectId;
  }
}

module.exports = { ProjectRegistry };
