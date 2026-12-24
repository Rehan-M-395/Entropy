/** Resolve and validate search_code roots through the workspace-scoped path resolver. */
async function resolveSearchCodeDirectory(workspace, relativePath, resolveWorkspacePath, statPath) {
  const root = await resolveWorkspacePath(workspace, relativePath, { allowRoot: true });
  const stat = await statPath(root);
  if (!stat.isDirectory()) {
    const target = stat.isFile() ? "a file" : "not a directory";
    throw new Error(
      `search_code path "${relativePath}" resolves to ${target}. Use read_file to inspect a specific file, or search_code with its parent directory.`,
    );
  }
  return root;
}

module.exports = { resolveSearchCodeDirectory };
