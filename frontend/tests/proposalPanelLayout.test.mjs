import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const chatPanel = await readFile(new URL("../src/components/ChatPanel.tsx", import.meta.url), "utf8");
const reviewPanel = await readFile(new URL("../src/components/WorkspaceChangeReview.tsx", import.meta.url), "utf8");
const commandPanel = await readFile(new URL("../src/components/CommandReviewPanel.tsx", import.meta.url), "utf8");
const styles = await readFile(new URL("../src/App.css", import.meta.url), "utf8");
const main = await readFile(new URL("../electron/main.cjs", import.meta.url), "utf8");

test("proposal review is a fixed chat-layout sibling below history and above the composer", () => {
  assert.match(chatPanel, /<div className="chat-messages"[\s\S]*?<\/div>\s*<WorkspaceChangeReview/);
  assert.match(chatPanel, /<WorkspaceChangeReview[\s\S]*?<form className="chat-composer"/);
  assert.match(styles, /\.chat-pane\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column/);
  assert.match(styles, /\.chat-messages\s*\{[^}]*flex:\s*1;[^}]*overflow-y:\s*auto/);
  assert.match(styles, /\.workspace-review\s*\{[^}]*max-height:\s*38%;[^}]*overflow-y:\s*auto/);
});

test("proposal generation does not trigger conversation autoscroll", () => {
  assert.match(chatPanel, /scrollTo\(\{ top: scrollRef\.current\.scrollHeight, behavior: "smooth" \}\); \}, \[messages, loading\]\)/);
  assert.doesNotMatch(chatPanel, /\}, \[messages, loading, proposals\]\)/);
  assert.match(chatPanel, /focus\(\{ preventScroll: true \}\)/);
});

test("pending proposals render individually and completed proposals remain in history", () => {
  assert.match(reviewPanel, /const pending = proposals\.filter\(\(proposal\) => proposal\.status === "pending"\)/);
  assert.match(reviewPanel, /const completed = proposals\.filter\(\(proposal\) => proposal\.status !== "pending"\)/);
  assert.match(reviewPanel, /pending\.map\(\(proposal\)/);
  assert.match(reviewPanel, /Show[\s\S]*completed changes/);
  assert.match(reviewPanel, /onAccept\(proposal\)/);
  assert.match(reviewPanel, /onReject\(proposal\)/);
  assert.match(reviewPanel, /onClick=\{onAcceptAll\}/);
});

test("pending count comes from pending proposal state and all approval modes remain wired", () => {
  assert.match(chatPanel, /const pendingProposalCount = proposals\.filter\(\(proposal\) => proposal\.status === "pending"\)\.length/);
  assert.match(chatPanel, /pendingProposalCount === 1 \? "change" : "changes"/);
  assert.match(chatPanel, /approvalMode === "ask"/);
  assert.match(chatPanel, /approvalMode === "review"/);
  assert.match(main, /currentSettings\.aiChangeApproval === "auto"/);
});

test("AI command review stays below conversation history and before the composer with separate approval settings", () => {
  assert.match(chatPanel, /<WorkspaceChangeReview[\s\S]*?<CommandReviewPanel[\s\S]*?<form className="chat-composer"/);
  assert.match(chatPanel, /locked=\{loading && commandApprovalMode === "review"\}/);
  assert.match(commandPanel, /proposal\.status === "pending"/);
  assert.match(commandPanel, /Accept and run/);
  assert.match(commandPanel, /proposal\.status === "running"/);
  assert.match(commandPanel, /onStop\(proposal\)/);
  assert.match(commandPanel, /Hide AI command panel/);
  assert.match(commandPanel, /Show AI command panel/);
  assert.match(commandPanel, /!collapsed &&/);
  assert.match(styles, /\.ai-command-review\.collapsed\s*\{[^}]*max-height:\s*34px/);
  assert.match(main, /aiCommandApproval: "ask"/);
  assert.match(main, /values\.aiCommandApproval/);
});
