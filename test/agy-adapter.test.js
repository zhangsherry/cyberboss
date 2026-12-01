const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("os");
const path = require("path");

const { createAgyRuntimeAdapter } = require("../src/adapters/runtime/agy");
const { ensureAgyIsolatedMcpConfig } = require("../src/adapters/runtime/agy/mcp-config");
const { CyberbossApp } = require("../src/core/app");

test("ensureAgyIsolatedMcpConfig upserts cyberboss_tools inside isolated geminiDir", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-agy-mcp-"));
  const geminiDir = path.join(root, "agy");
  const workspaceRoot = path.join(root, "workspace");
  const cyberbossHome = path.join(root, "cyberboss");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(path.join(cyberbossHome, "bin"), { recursive: true });
  fs.writeFileSync(path.join(cyberbossHome, "bin", "cyberboss.js"), "#!/usr/bin/env node\n", "utf8");

  fs.mkdirSync(path.join(geminiDir, "config"), { recursive: true });
  fs.writeFileSync(path.join(geminiDir, "config", "mcp_config.json"), JSON.stringify({
    mcpServers: {
      existing: { command: "npx", args: ["other"] },
    },
  }, null, 2));

  const res = ensureAgyIsolatedMcpConfig({ geminiDir, workspaceRoot, cyberbossHome });
  const saved = JSON.parse(fs.readFileSync(res.configPath, "utf8"));
  assert.deepEqual(saved.mcpServers.existing, { command: "npx", args: ["other"] });
  assert.equal(saved.mcpServers.cyberboss_tools.command, process.execPath);
  assert.deepEqual(saved.mcpServers.cyberboss_tools.args.slice(-4), [
    "--runtime-id", "agy", "--workspace-root", workspaceRoot,
  ]);
});

test("createAgyRuntimeAdapter describes isolated paths, session store, and image capability", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-agy-adapter-"));
  const adapter = createAgyRuntimeAdapter({
    stateDir: root,
    sessionsFile: path.join(root, "sessions.json"),
    agyModel: "gemini-pro",
  });
  const desc = adapter.describe();
  assert.equal(desc.id, "agy");
  assert.equal(desc.geminiDir, path.join(root, "agy"));
  assert.equal(desc.model, "gemini-pro");
  assert.deepEqual(adapter.getTurnCapabilities(), {
    nativeImageInput: true,
    toolImageRead: false,
  });

  const store = adapter.getSessionStore();
  const bindingKey = store.buildBindingKey({
    workspaceId: "default",
    accountId: "acc-1",
    senderId: "user-1",
  });
  store.setThreadIdForWorkspace(bindingKey, root, "agy-conv-99");
  assert.equal(store.getThreadIdForWorkspace(bindingKey, root), "agy-conv-99");
});

test("CyberbossApp selectively auto-approves cyberboss_tools and stateDir while prompting WeChat for external commands", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-agy-app-"));
  const workspaceRoot = path.join(root, "workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const approvalResponses = [];
  const sentTexts = [];

  const app = new CyberbossApp({
    stateDir: root,
    sessionsFile: path.join(root, "sessions.json"),
    workspaceId: "default",
    workspaceRoot,
    runtime: "agy",
    channel: "weixin",
    allowedUserIds: ["wx-user"],
    weixinConfigFile: path.join(root, "weixin-config.json"),
    accountsDir: path.join(root, "accounts"),
    reminderQueueFile: path.join(root, "reminder-queue.json"),
    systemMessageQueueFile: path.join(root, "system-message-queue.json"),
    deferredSystemReplyQueueFile: path.join(root, "deferred-system-replies.json"),
    checkinConfigFile: path.join(root, "checkin-config.json"),
    timelineScreenshotQueueFile: path.join(root, "timeline-screenshot-queue.json"),
    projectToolContextFile: path.join(root, "project-tool-runtime-context.json"),
    syncBufferDir: path.join(root, "sync-buffers"),
    stickersDir: path.join(root, "stickers"),
    stickerAssetsDir: path.join(root, "stickers", "assets"),
    stickersIndexFile: path.join(root, "stickers", "index.json"),
    stickerTagsFile: path.join(root, "stickers", "tags.json"),
    diaryDir: path.join(root, "diary"),
    locationStoreFile: path.join(root, "locations.json"),
  });

  app.channelAdapter = {
    describe: () => ({ id: "weixin" }),
    getKnownContextTokens: () => ({ "wx-user": "ctx-1" }),
    sendText: async (payload) => { sentTexts.push(payload); },
    sendTyping: async () => {},
  };

  app.runtimeAdapter.respondApproval = async (payload) => {
    approvalResponses.push(payload);
    return payload;
  };

  const sessionStore = app.runtimeAdapter.getSessionStore();
  const bindingKey = sessionStore.buildBindingKey({
    workspaceId: "default",
    accountId: "acc-1",
    senderId: "wx-user",
  });
  sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, "agy-thread-1", {
    accountId: "acc-1",
    senderId: "wx-user",
  });

  // 1. cyberboss_tools -> auto-approved
  await app.handleRuntimeEvent({
    type: "runtime.approval.requested",
    payload: {
      kind: "command",
      threadId: "agy-thread-1",
      requestId: "req-mcp",
      reason: "Tool: cyberboss_diary_append",
      command: "cyberboss_diary_append",
      commandTokens: ["mcp_tool", "cyberboss_tools", "cyberboss_diary_append"],
      filePath: "",
      filePaths: [],
    },
  });
  assert.deepEqual(approvalResponses, [{ requestId: "req-mcp", decision: "accept" }]);
  assert.equal(sentTexts.length, 0);

  // 2. file inside stateDir -> auto-approved
  await app.handleRuntimeEvent({
    type: "runtime.approval.requested",
    payload: {
      kind: "command",
      threadId: "agy-thread-1",
      requestId: "req-state-write",
      reason: "Tool: write_file",
      command: "write_file",
      commandTokens: [],
      filePath: path.join(root, "diary", "2026-11-29.md"),
      filePaths: [path.join(root, "diary", "2026-11-29.md")],
    },
  });
  assert.equal(approvalResponses.length, 2);
  assert.equal(approvalResponses[1].requestId, "req-state-write");
  assert.equal(sentTexts.length, 0);

  // 3. safe ls inside stateDir with 2>/dev/null || true -> auto-approved
  await app.handleRuntimeEvent({
    type: "runtime.approval.requested",
    payload: {
      kind: "command",
      threadId: "agy-thread-1",
      requestId: "req-state-ls",
      reason: "Tool: ls",
      command: "ls",
      commandTokens: ["ls", "-la", path.join(root, "memory")],
      filePath: path.join(root, "memory"),
      filePaths: [root, path.join(root, "memory")],
    },
  });
  assert.equal(approvalResponses.length, 3);
  assert.equal(approvalResponses[2].requestId, "req-state-ls");
  assert.equal(sentTexts.length, 0);

  // 4. external shell command -> prompts WeChat (/yes, /always, /no)
  await app.handleRuntimeEvent({
    type: "runtime.approval.requested",
    payload: {
      kind: "command",
      threadId: "agy-thread-1",
      requestId: "req-ext",
      reason: "Tool: run_command",
      command: "echo hello",
      commandTokens: ["echo", "hello"],
      filePath: "",
      filePaths: [],
    },
  });
  assert.equal(approvalResponses.length, 3);
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0].text, /\/yes/);
  assert.match(sentTexts[0].text, /\/always/);
  assert.match(sentTexts[0].text, /\/no/);
});
