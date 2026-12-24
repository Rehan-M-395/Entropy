const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { WorkspaceProposalStore, createWorkspaceFile, editWorkspaceFile } = require("../electron/workspaceWriteTools.cjs");

const assertRelativePath = (relativePath) => {
  if (typeof relativePath !== "string" || !relativePath || path.isAbsolute(relativePath)
    || path.win32.isAbsolute(relativePath) || relativePath.split(/[\\/]+/).some((part) => part === ".." || part === "")) {
    throw new Error("Path must stay inside the open workspace");
  }
  return path.join(...relativePath.split(/[\\/]+/));
};
const isSecretPath = (relativePath) => relativePath.split(/[\\/]+/).some((part) =>
  /(^\.env(?:\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|id_rsa|id_ed25519|credentials|secrets?\.)/i.test(part));
const options = { assertRelativePath, isSecretPath, fsPromises: fs };

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-write-tools-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("create_file creates parent directories and returns created file information", async (t) => {
  const root = await workspace(t);
  const result = await createWorkspaceFile(root, "src/nested/new.ts", "export const ready = true;\n", options);

  assert.equal(await fs.readFile(path.join(root, "src/nested/new.ts"), "utf8"), "export const ready = true;\n");
  assert.equal(result.created, true);
  assert.equal(result.path, "src/nested/new.ts");
  assert.equal(result.size_bytes, Buffer.byteLength("export const ready = true;\n"));
  assert.equal(result.line_count, 2);
  assert.equal(typeof result.modified_at, "string");
});

test("create_file never overwrites an existing file", async (t) => {
  const root = await workspace(t);
  const target = path.join(root, "existing.txt");
  await fs.writeFile(target, "original");

  await assert.rejects(createWorkspaceFile(root, "existing.txt", "replacement", options), /File already exists/);
  assert.equal(await fs.readFile(target, "utf8"), "original");
});

test("edit_file replaces complete content and returns updated file information", async (t) => {
  const root = await workspace(t);
  const target = path.join(root, "src", "module.ts");
  await fs.mkdir(path.dirname(target));
  await fs.writeFile(target, "old content");

  const result = await editWorkspaceFile(root, "src/module.ts", "new content\nsecond line", options);
  assert.equal(await fs.readFile(target, "utf8"), "new content\nsecond line");
  assert.equal(result.updated, true);
  assert.equal(result.path, "src/module.ts");
  assert.equal(result.size_bytes, Buffer.byteLength("new content\nsecond line"));
  assert.equal(result.line_count, 2);
  assert.equal(typeof result.modified_at, "string");
});

test("edit_file reports a missing target without creating it", async (t) => {
  const root = await workspace(t);
  await assert.rejects(editWorkspaceFile(root, "missing/file.txt", "content", options), /File does not exist/);
  await assert.rejects(editWorkspaceFile(root, "missing.txt", "content", options), /File does not exist/);
  await assert.rejects(fs.stat(path.join(root, "missing.txt")), { code: "ENOENT" });
});

test("write tools reject absolute and traversal paths", async (t) => {
  const root = await workspace(t);
  await assert.rejects(createWorkspaceFile(root, "../outside.txt", "content", options), /Path must stay inside/);
  await assert.rejects(editWorkspaceFile(root, path.join(root, "absolute.txt"), "content", options), /Path must stay inside/);
  await assert.rejects(createWorkspaceFile(root, "C:\\outside.txt", "content", options), /Path must stay inside/);
  await assert.rejects(fs.stat(path.join(path.dirname(root), "outside.txt")), { code: "ENOENT" });
});

test("write tools reject symlinked parents that escape the workspace", async (t) => {
  const root = await workspace(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-write-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const link = path.join(root, "linked");
  await fs.symlink(outside, link, "dir");

  await assert.rejects(createWorkspaceFile(root, "linked/new.txt", "secret", options), /Symbolic links are not allowed/);
  await assert.rejects(editWorkspaceFile(root, "linked/old.txt", "secret", options), /Symbolic links are not allowed/);
  await assert.rejects(fs.stat(path.join(outside, "new.txt")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(outside, "old.txt")), { code: "ENOENT" });
});

test("edit_file rejects a symlink target and leaves the linked file unchanged", async (t) => {
  const root = await workspace(t);
  const outside = path.join(root, "safe-target.txt");
  await fs.writeFile(outside, "unchanged");
  await fs.symlink(outside, path.join(root, "linked-file.txt"));

  await assert.rejects(editWorkspaceFile(root, "linked-file.txt", "changed", options), /Symbolic links are not allowed/);
  assert.equal(await fs.readFile(outside, "utf8"), "unchanged");
});

test("write tools keep secret paths excluded", async (t) => {
  const root = await workspace(t);
  await assert.rejects(createWorkspaceFile(root, ".env.local", "TOKEN=x", options), /excluded because it may contain credentials/);
  await fs.writeFile(path.join(root, "credentials.json"), "original");
  await assert.rejects(editWorkspaceFile(root, "credentials.json", "changed", options), /excluded because it may contain credentials/);
  assert.equal(await fs.readFile(path.join(root, "credentials.json"), "utf8"), "original");
});

test("create_file generates a pending proposal without writing to disk", async (t) => {
  const root = await workspace(t);
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeCreate(root, "nested/new.txt", "proposed", options);
  assert.equal(proposal.status, "pending");
  assert.equal(proposal.change_type, "created");
  assert.equal(proposal.proposed_content, "proposed");
  await assert.rejects(fs.stat(path.join(root, "nested/new.txt")), { code: "ENOENT" });
});

test("edit_file captures original content and does not alter the file while pending", async (t) => {
  const root = await workspace(t);
  const target = path.join(root, "module.txt");
  await fs.writeFile(target, "original");
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeEdit(root, "module.txt", "proposed", options);
  assert.equal(proposal.status, "pending");
  assert.equal(proposal.old_content, "original");
  assert.equal(proposal.proposed_content, "proposed");
  assert.equal(await fs.readFile(target, "utf8"), "original");
});

test("proposal generation rejects existing create targets and missing edit targets", async (t) => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, "existing.txt"), "original");
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  await assert.rejects(store.proposeCreate(root, "existing.txt", "new", options), /File already exists/);
  await assert.rejects(store.proposeEdit(root, "missing.txt", "new", options), /File does not exist/);
});

test("accepted create proposals write once and reject duplicate acceptance", async (t) => {
  const root = await workspace(t);
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeCreate(root, "nested/new.txt", "accepted", options);
  const accepted = await store.accept(proposal.proposal_id, root, options);
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.applied, true);
  assert.equal(await fs.readFile(path.join(root, "nested/new.txt"), "utf8"), "accepted");
  await assert.rejects(store.accept(proposal.proposal_id, root, options), /already accepted/);
});

test("accepted edit proposals atomically replace the file and report accepted", async (t) => {
  const root = await workspace(t);
  const target = path.join(root, "module.txt");
  await fs.writeFile(target, "original");
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeEdit(root, "module.txt", "updated", options);
  const accepted = await store.accept(proposal.proposal_id, root, options);
  assert.equal(accepted.status, "accepted");
  assert.equal(await fs.readFile(target, "utf8"), "updated");
});

test("rejecting a proposal prevents later application", async (t) => {
  const root = await workspace(t);
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeCreate(root, "rejected.txt", "no", options);
  assert.equal((await store.reject(proposal.proposal_id, root)).status, "rejected");
  await assert.rejects(store.accept(proposal.proposal_id, root, options), /already rejected/);
  await assert.rejects(fs.stat(path.join(root, "rejected.txt")), { code: "ENOENT" });
});

test("stale edit proposals become conflicts without overwriting newer disk content", async (t) => {
  const root = await workspace(t);
  const target = path.join(root, "module.txt");
  await fs.writeFile(target, "original");
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeEdit(root, "module.txt", "AI version", options);
  await fs.writeFile(target, "manual update");
  await assert.rejects(store.accept(proposal.proposal_id, root, options), /file changed/i);
  assert.equal(store.get(proposal.proposal_id, root).status, "conflict");
  assert.equal(await fs.readFile(target, "utf8"), "manual update");
});

test("proposals are workspace-scoped and duplicate pending paths are rejected", async (t) => {
  const root = await workspace(t);
  const other = await workspace(t);
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeCreate(root, "new.txt", "content", options);
  assert.throws(() => store.get(proposal.proposal_id, other), /different workspace/);
  await assert.rejects(store.accept(proposal.proposal_id, other, options), /different workspace|not found in this workspace/);
  await assert.rejects(store.proposeCreate(root, "new.txt", "duplicate", options), /pending proposal already exists/);
});

test("pending proposals and lifecycle status survive store reloads", async (t) => {
  const root = await workspace(t);
  const proposalFile = path.join(root, ".entropy-proposals.json");
  const first = new WorkspaceProposalStore({ fsPromises: fs, storageFile: proposalFile });
  const proposal = await first.proposeCreate(root, "persisted.txt", "pending content", options);
  const second = new WorkspaceProposalStore({ fsPromises: fs, storageFile: proposalFile });
  await second.load();
  assert.equal(second.get(proposal.proposal_id, root).status, "pending");
  await second.reject(proposal.proposal_id, root);
  const third = new WorkspaceProposalStore({ fsPromises: fs, storageFile: proposalFile });
  await third.load();
  assert.equal(third.get(proposal.proposal_id, root).status, "rejected");
});

test("files created after proposal generation become conflicts", async (t) => {
  const root = await workspace(t);
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeCreate(root, "new.txt", "AI content", options);
  await fs.writeFile(path.join(root, "new.txt"), "manual content");
  await assert.rejects(store.accept(proposal.proposal_id, root, options), /file now exists/i);
  assert.equal(store.get(proposal.proposal_id, root).status, "conflict");
  assert.equal(await fs.readFile(path.join(root, "new.txt"), "utf8"), "manual content");
});

test("parent symlink introduced after proposal generation cannot redirect approval outside the workspace", async (t) => {
  const root = await workspace(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "entropy-proposal-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeCreate(root, "linked/new.txt", "private", options);
  await fs.symlink(outside, path.join(root, "linked"), "dir");
  await assert.rejects(store.accept(proposal.proposal_id, root, options), /Symbolic links are not allowed/);
  await assert.rejects(fs.stat(path.join(outside, "new.txt")), { code: "ENOENT" });
});

test("multiple independent proposals can be accepted separately", async (t) => {
  const root = await workspace(t);
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const first = await store.proposeCreate(root, "one.txt", "one", options);
  const second = await store.proposeCreate(root, "two.txt", "two", options);
  await store.accept(first.proposal_id, root, options);
  assert.equal(store.get(first.proposal_id, root).status, "accepted");
  assert.equal(store.get(second.proposal_id, root).status, "pending");
  assert.equal(await fs.readFile(path.join(root, "one.txt"), "utf8"), "one");
  await assert.rejects(fs.stat(path.join(root, "two.txt")), { code: "ENOENT" });
});

test("concurrent duplicate acceptance applies a proposal only once", async (t) => {
  const root = await workspace(t);
  const store = new WorkspaceProposalStore({ fsPromises: fs });
  const proposal = await store.proposeCreate(root, "once.txt", "one write", options);
  const results = await Promise.allSettled([
    store.accept(proposal.proposal_id, root, options),
    store.accept(proposal.proposal_id, root, options),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(await fs.readFile(path.join(root, "once.txt"), "utf8"), "one write");
});
