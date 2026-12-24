import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const chatPanel = await readFile(new URL("../src/components/ChatPanel.tsx", import.meta.url), "utf8");
const chatApi = await readFile(new URL("../src/services/chatApi.ts", import.meta.url), "utf8");
const layout = await readFile(new URL("../src/layouts/IDELayout.tsx", import.meta.url), "utf8");

test("workspace identity keys ChatPanel and is passed to its conversation APIs", () => {
  assert.match(layout, /getProjectId\(\)/);
  assert.match(layout, /<ChatPanel key=\{workspace\?\.projectId \?\? "global"\}/);
  assert.match(layout, /projectId=\{workspace\?\.projectId \?\? null\}/);
  assert.match(chatApi, /const projectQuery = \(projectId: string \| null\)/);
  assert.match(chatApi, /project_id: projectId/);
  assert.match(chatPanel, /chatApi\.create\(projectId\)/);
  assert.match(chatPanel, /chatApi\.load\(latest\.id, projectId\)/);
  assert.match(chatPanel, /chatApi\.continue\([\s\S]*?projectId, controller\.signal\)/);
});

test("stale workspace loads are ignored and in-flight chat fetches are aborted on unmount", () => {
  assert.match(chatPanel, /let active = true;[\s\S]*?if \(!active\) return;[\s\S]*?active = false/);
  assert.match(chatPanel, /requestRef\.current\?\.abort\(\)/);
});
