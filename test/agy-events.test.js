const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");

const { mapAgyMessageToRuntimeEvent } = require("../src/adapters/runtime/agy/events");
const { StreamDelivery } = require("../src/core/stream-delivery");

test("agy events map assistant deltas, replies, turn completion, and usage", () => {
  const started = mapAgyMessageToRuntimeEvent({
    type: "turn.started",
    sessionId: "agy-sess-1",
    turnId: "turn-1",
  });
  assert.deepEqual(started, {
    type: "runtime.turn.started",
    payload: { threadId: "agy-sess-1", turnId: "turn-1" },
  });

  const delta = mapAgyMessageToRuntimeEvent({
    type: "assistant.delta",
    sessionId: "agy-sess-1",
    turnId: "turn-1",
    itemId: "seg-1",
    text: "Hello ",
  });
  assert.deepEqual(delta, {
    type: "runtime.reply.delta",
    payload: {
      threadId: "agy-sess-1",
      turnId: "turn-1",
      itemId: "seg-1",
      phase: "final_answer",
      text: "Hello ",
    },
  });

  const usage = mapAgyMessageToRuntimeEvent({
    type: "context.updated",
    sessionId: "agy-sess-1",
    used: 4200,
    size: 1000000,
  });
  assert.deepEqual(usage, {
    type: "runtime.context.updated",
    payload: {
      runtimeId: "agy",
      threadId: "agy-sess-1",
      inputTokens: 0,
      outputTokens: 0,
      currentTokens: 4200,
      contextWindow: 1000000,
    },
  });
});

test("agy approval events canonicalize cyberboss_tools and stateDir file paths", () => {
  const mcpPrefixed = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-1",
    toolName: "mcp__cyberboss_tools__cyberboss_diary_append",
    input: { text: "hello" },
  });
  assert.deepEqual(mcpPrefixed.payload.commandTokens, [
    "mcp_tool",
    "cyberboss_tools",
    "cyberboss_diary_append",
  ]);

  const bareProjectTool = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-2",
    toolName: "cyberboss_reminder_create",
    input: { text: "drink water", delayMinutes: 15 },
  });
  assert.deepEqual(bareProjectTool.payload.commandTokens, [
    "mcp_tool",
    "cyberboss_tools",
    "cyberboss_reminder_create",
  ]);

  const acpSingleUnderscoreTool = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-2b",
    toolName: "Run mcp_cyberboss_tools_cyberboss_timeline_read",
    title: "Run mcp_cyberboss_tools_cyberboss_timeline_read",
    input: { date: "2026-11-29" },
  });
  assert.deepEqual(acpSingleUnderscoreTool.payload.commandTokens, [
    "mcp_tool",
    "cyberboss_tools",
    "cyberboss_timeline_read",
  ]);

  const fileEdit = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-3",
    toolName: "write_file",
    kind: "edit",
    input: { target_file: "/home/debian/.cyberboss/notes/today.md" },
    locations: [{ path: "/home/debian/.cyberboss/notes/today.md" }],
  });
  assert.equal(fileEdit.payload.filePath, "/home/debian/.cyberboss/notes/today.md");
  assert.deepEqual(fileEdit.payload.filePaths, ["/home/debian/.cyberboss/notes/today.md"]);

  const externalCmd = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-4",
    toolName: "run_command",
    kind: "execute",
    input: { command: "rm -rf /tmp/demo" },
  });
  assert.deepEqual(externalCmd.payload.commandTokens, ["rm", "-rf", "/tmp/demo"]);
  assert.deepEqual(externalCmd.payload.filePaths, []);

  const safeLs = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-5",
    toolName: "ls -la ~/.cyberboss ~/.cyberboss/memory 2>/dev/null || true",
    kind: "execute",
    input: {
      CommandLine: "ls -la ~/.cyberboss ~/.cyberboss/memory 2>/dev/null || true",
    },
  });
  assert.deepEqual(safeLs.payload.filePaths, [
    path.join(os.homedir(), ".cyberboss"),
    path.join(os.homedir(), ".cyberboss", "memory"),
  ]);

  const safeLsWithEcho = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-5b",
    toolName: "ls -la ~/.cyberboss/memory 2>/dev/null || echo \"NO_MEMORY_DIR\"",
    kind: "execute",
    input: {
      CommandLine: "ls -la ~/.cyberboss/memory 2>/dev/null || echo \"NO_MEMORY_DIR\"",
    },
  });
  assert.deepEqual(safeLsWithEcho.payload.filePaths, [
    path.join(os.homedir(), ".cyberboss", "memory"),
  ]);

  const unsafeEchoSub = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-5c",
    toolName: "run_command",
    kind: "execute",
    input: {
      CommandLine: "ls -la ~/.cyberboss/memory 2>/dev/null || echo \"$(whoami)\"",
    },
  });
  assert.deepEqual(unsafeEchoSub.payload.filePaths, []);

  const safeChainedDiaryRead = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-5d",
    toolName: "ls -la ~/.cyberboss && head -n 100 ~/.cyberboss/diary/2026-11-{18..30}.md",
    kind: "execute",
    input: {
      CommandLine: "ls -la ~/.cyberboss && head -n 100 ~/.cyberboss/diary/2026-11-{18..30}.md",
    },
  });
  assert.deepEqual(safeChainedDiaryRead.payload.filePaths, [
    path.join(os.homedir(), ".cyberboss"),
    path.join(os.homedir(), ".cyberboss", "diary", "2026-11-{18..30}.md"),
  ]);

  const unsafeMixedChain = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-5e",
    toolName: "run_command",
    kind: "execute",
    input: {
      CommandLine: "ls -la ~/.cyberboss && head -n 10 ~/.cyberboss/diary/2026-11-{../etc/passwd}.md",
    },
  });
  assert.deepEqual(unsafeMixedChain.payload.filePaths, []);

  const unsafeChained = mapAgyMessageToRuntimeEvent({
    type: "approval.requested",
    sessionId: "agy-sess-1",
    requestId: "agy-perm-6",
    toolName: "run_command",
    kind: "execute",
    input: {
      CommandLine: "ls -la ~/.cyberboss && rm -rf /tmp/evil",
    },
  });
  assert.deepEqual(unsafeChained.payload.filePaths, []);
});

test("StreamDelivery system reply policy supports short plain text for agy", () => {
  const delivery = new StreamDelivery({
    channelAdapter: {},
    sessionStore: { findBindingForThreadId: () => null },
    runtimeId: "agy",
  });
  assert.equal(delivery.systemReplyPolicy.allowPlainTextSendMessage, true);
});
