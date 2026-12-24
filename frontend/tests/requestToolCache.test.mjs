import test from "node:test";
import assert from "node:assert/strict";
import { RequestToolCache } from "../src/services/requestToolCache.ts";

test("parallel identical calls share execution regardless of argument order", async () => {
  const cache = new RequestToolCache();
  let executions = 0;
  const run = async () => { executions++; return { value: 1 }; };
  const results = await Promise.all([
    cache.execute("read_file", { path: "a", start_line: 1 }, run),
    cache.execute("read_file", { start_line: 1, path: "a" }, run),
  ]);
  assert.equal(executions, 1);
  assert.deepEqual(results[0], results[1]);
});

test("failed calls can be retried", async () => {
  const cache = new RequestToolCache();
  let executions = 0;
  const run = async () => ++executions === 1 ? { error: "failed" } : { value: 1 };
  await cache.execute("read_file", { path: "a" }, run);
  assert.deepEqual(await cache.execute("read_file", { path: "a" }, run), { value: 1 });
  assert.equal(executions, 2);
  await assert.rejects(cache.execute("list_files", {}, async () => { throw Error("failed"); }));
  assert.deepEqual(await cache.execute("list_files", {}, async () => "ok"), "ok");
});

test("write tools are not cached or deduplicated", async () => {
  const cache = new RequestToolCache();
  let creations = 0;
  const create = async () => ({ created: ++creations === 1 });
  assert.deepEqual(await cache.execute("create_file", { path: "new.txt", content: "x" }, create), { created: true });
  assert.deepEqual(await cache.execute("create_file", { path: "new.txt", content: "x" }, create), { created: false });
  assert.equal(creations, 2);
});

test("repeated search in a later round reuses evidence and preserves each call ID", async () => {
  const cache = new RequestToolCache();
  const args = { query: "load_config", path: "backend", file_pattern: "*.py" };
  let executions = 0;
  const run = async () => { executions++; return { matches: [{ path: "backend/config.py", line: 4 }] }; };
  const first = await cache.execute("search_code", args, run).then((content) => ({ tool_call_id: "round-1", content }));
  const second = await cache.execute("search_code", args, run).then((content) => ({ tool_call_id: "round-2", content }));
  assert.equal(executions, 1);
  assert.equal(first.tool_call_id, "round-1");
  assert.equal(second.tool_call_id, "round-2");
  assert.deepEqual(first.content, second.content);
});
