const defaultFs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_YIELD_EVERY = 64;

function makeGlobRegex(pattern) {
  if (pattern == null || pattern === "") return null;
  const escaped = String(pattern)
    .replace(/[.+^\x24{}()|[\\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  return new RegExp("^" + escaped + "$");
}

function createSkipReasons() {
  return {
    hidden: 0,
    excluded_directory: 0,
    secret_path: 0,
    symlink: 0,
    non_regular_file: 0,
    oversized: 0,
    binary: 0,
    unreadable_file: 0,
    unreadable_directory: 0,
    time_limit: 0,
  };
}

async function scanWorkspaceCode({
  root,
  relativeRoot = ".",
  query,
  caseSensitive = false,
  filePattern,
  maxResults = 50,
  maxFiles = 5000,
  timeLimitMs = 30000,
  maxFileSize = 1024 * 1024,
  excludedDirectories = new Set(),
  isSecretPath = () => false,
  resolveDirectory = null,
  fsPromises = defaultFs,
  yieldEvery = DEFAULT_YIELD_EVERY,
  now = () => performance.now(),
  yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve)),
}) {
  const requestedLimit = Number(maxResults);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 100)
    : 50;
  const fileLimit = Math.max(1, Math.floor(Number(maxFiles) || 5000));
  const durationLimit = Math.max(1, Number(timeLimitMs) || 30000);
  const needle = caseSensitive ? query : query.toLowerCase();
  const pattern = makeGlobRegex(filePattern);
  const rootPrefix = relativeRoot === "." || !relativeRoot
    ? ""
    : relativeRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const startedAt = now();
  const results = [];
  const skipReasons = createSkipReasons();
  const pendingDirectories = [{ fullPath: root, relativePath: rootPrefix }];
  let filesConsidered = 0;
  let filesScanned = 0;
  let filesSkipped = 0;
  let entriesSinceYield = 0;
  let matchLimitReached = false;
  let traversalCompleted = true;
  let stopReason = null;

  const incrementSkip = (reason, isFile = false) => {
    skipReasons[reason] += 1;
    if (isFile) filesSkipped += 1;
  };

  const checkTimeLimit = () => {
    if (now() - startedAt < durationLimit) return false;
    traversalCompleted = false;
    stopReason = "time_limit";
    return true;
  };

  while (pendingDirectories.length > 0) {
    if (checkTimeLimit()) break;
    const directory = pendingDirectories.pop();
    let entries;
    try {
      entries = await fsPromises.readdir(directory.fullPath, { withFileTypes: true });
    } catch {
      incrementSkip("unreadable_directory");
      traversalCompleted = false;
      stopReason ||= "directory_read_error";
      continue;
    }
    if (checkTimeLimit()) break;

    for (const entry of entries) {
      if (checkTimeLimit()) break;
      entriesSinceYield += 1;
      const relativePath = directory.relativePath
        ? directory.relativePath + "/" + entry.name
        : entry.name;

      if (entry.name.startsWith(".")) {
        incrementSkip("hidden", entry.isFile());
      } else if (excludedDirectories.has(entry.name) && entry.isDirectory()) {
        incrementSkip("excluded_directory");
      } else if (isSecretPath(relativePath)) {
        incrementSkip("secret_path", entry.isFile() || entry.isSymbolicLink());
      } else if (entry.isSymbolicLink()) {
        incrementSkip("symlink", true);
      } else if (entry.isDirectory()) {
        try {
          const fullPath = resolveDirectory
            ? await resolveDirectory(relativePath)
            : path.join(directory.fullPath, entry.name);
          pendingDirectories.push({ fullPath, relativePath });
        } catch {
          incrementSkip("unreadable_directory");
          traversalCompleted = false;
          stopReason ||= "directory_read_error";
        }
      } else if (!entry.isFile()) {
        incrementSkip("non_regular_file");
      } else {
        if (pattern && !pattern.test(entry.name)) continue;
        if (filesConsidered >= fileLimit) {
          traversalCompleted = false;
          stopReason = "file_limit";
          break;
        }
        filesConsidered += 1;

        const fullPath = path.join(directory.fullPath, entry.name);
        let stat;
        try {
          stat = await fsPromises.stat(fullPath);
        } catch {
          incrementSkip("unreadable_file", true);
          continue;
        }
        if (checkTimeLimit()) {
          incrementSkip("time_limit", true);
          break;
        }
        if (!stat.isFile()) {
          incrementSkip("non_regular_file", true);
          continue;
        }
        if (stat.size > maxFileSize) {
          incrementSkip("oversized", true);
          continue;
        }
        let text;
        try {
          text = await fsPromises.readFile(fullPath, "utf8");
        } catch {
          incrementSkip("unreadable_file", true);
          continue;
        }
        if (checkTimeLimit()) {
          incrementSkip("time_limit", true);
          break;
        }
        if (text.includes("\u0000")) {
          incrementSkip("binary", true);
          continue;
        }
        filesScanned += 1;

        const lines = text.split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          if ((caseSensitive ? line : line.toLowerCase()).includes(needle)) {
            results.push({ path: relativePath, line: index + 1, text: line.slice(0, 500) });
            if (results.length >= limit) {
              matchLimitReached = true;
              traversalCompleted = false;
              stopReason = "match_limit";
              break;
            }
          }
        }
        if (stopReason === "match_limit") break;
      }

      if (entriesSinceYield >= yieldEvery) {
        entriesSinceYield = 0;
        await yieldToEventLoop();
      }
    }
    if (stopReason && stopReason !== "directory_read_error") break;
  }

  return {
    matches: results,
    truncated: matchLimitReached,
    match_limit_reached: matchLimitReached,
    traversal_completed: traversalCompleted && pendingDirectories.length === 0,
    files_scanned: filesScanned,
    files_considered: filesConsidered,
    files_skipped: filesSkipped,
    skip_reasons: skipReasons,
    stop_reason: stopReason,
  };
}

module.exports = { scanWorkspaceCode };
