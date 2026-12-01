const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("os");
const path = require("path");

const { AgyAcpClient, buildAcpArgs, buildPermissionOutcome } = require("../src/adapters/runtime/agy/acp-client");

function createMockAcpServerScript(dir) {
  const scriptPath = path.join(dir, "mock-agy.js");
  const code = `#!/usr/bin/env node
const readline = require("readline");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let activeSessionId = "agy-session-1";
let permSeq = 0;

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false },
          sessionCapabilities: { load: {}, resume: {} }
        }
      }
    });
    return;
  }
  if (msg.method === "session/new") {
    activeSessionId = "agy-new-123";
    write({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        configOptions: [
          {
            id: "model",
            category: "model",
            currentValue: "gemini-default",
            options: [
              { value: "gemini-default", name: "Gemini Default" },
              { value: "gemini-pro", name: "Gemini Pro" }
            ]
          }
        ],
        receivedMcpServers: msg.params.mcpServers || []
      }
    });
    return;
  }
  if (msg.method === "session/load") {
    if (msg.params.sessionId === "missing-session") {
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "Session not found" } });
      return;
    }
    activeSessionId = msg.params.sessionId;
    write({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: activeSessionId }
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    write({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === "session/prompt") {
    const promptId = msg.id;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
    if (text.includes("ASK_PERM")) {
      const pid = "perm-" + (++permSeq);
      global.__pendingPrompt = promptId;
      global.__pendingPermId = pid;
      write({
        jsonrpc: "2.0",
        id: pid,
        method: "session/request_permission",
        params: {
          sessionId: activeSessionId,
          toolCall: {
            toolCallId: "tc-1",
            title: "run_command",
            kind: "execute",
            rawInput: { command: "ls -la" }
          },
          options: [
            { optionId: "opt-allow-once", kind: "allow_once", name: "Allow once" },
            { optionId: "opt-allow-always", kind: "allow_always", name: "Always allow" },
            { optionId: "opt-reject-once", kind: "reject_once", name: "Reject" }
          ]
        }
      });
      return;
    }
    if (text.includes("HOLD_CANCEL")) {
      global.__cancelledPrompt = promptId;
      return;
    }
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "internal thinking" }
        }
      }
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Echo: " + text }
        }
      }
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 123,
          size: 4096
        }
      }
    });
    write({
      jsonrpc: "2.0",
      id: promptId,
      result: { stopReason: "end_turn" }
    });
    return;
  }
  if (msg.method === "session/cancel" && global.__cancelledPrompt) {
    const pid = global.__cancelledPrompt;
    global.__cancelledPrompt = null;
    write({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
    return;
  }
  if (msg.id && msg.id === global.__pendingPermId && msg.result) {
    const pid = global.__pendingPrompt;
    global.__pendingPrompt = null;
    global.__pendingPermId = null;
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Perm=" + msg.result.outcome.optionId }
        }
      }
    });
    write({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
  }
});
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

test("buildAcpArgs includes isolated geminiDir, appDataDir, extraDirs, and flags", () => {
  const args = buildAcpArgs({
    agent: "assistant",
    geminiDir: "/home/user/.cyberboss/agy",
    appDataDir: "antigravity-cli",
    extraDirs: ["/home/user/.cyberboss"],
    skipPermissions: false,
    sandbox: true,
    extraArgs: ["--disable-telemetry"],
  });
  assert.deepEqual(args, [
    "acp",
    "--stdio",
    "--gemini-dir", "/home/user/.cyberboss/agy",
    "--app-data-dir", "antigravity-cli",
    "--agent", "assistant",
    "--add-dir", "/home/user/.cyberboss",
    "--sandbox",
    "--disable-telemetry",
  ]);
});

test("buildPermissionOutcome selects expected ACP optionId", () => {
  const options = [
    { optionId: "a1", kind: "allow_once" },
    { optionId: "a2", kind: "allow_always" },
    { optionId: "r1", kind: "reject_once" },
  ];
  assert.deepEqual(buildPermissionOutcome(options, "accept"), {
    outcome: { outcome: "selected", optionId: "a1" },
  });
  assert.deepEqual(buildPermissionOutcome(options, "always"), {
    outcome: { outcome: "selected", optionId: "a2" },
  });
  assert.deepEqual(buildPermissionOutcome(options, "decline"), {
    outcome: { outcome: "selected", optionId: "r1" },
  });
});

test("AgyAcpClient handles session/new, prompt streaming, permissions, load, and cancel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-agy-acp-"));
  const mockBin = createMockAcpServerScript(tmpDir);
  const geminiDir = path.join(tmpDir, "agy-state");
  const events = [];

  const client = new AgyAcpClient({
    command: process.execPath,
    cwd: tmpDir,
    geminiDir,
    appDataDir: "antigravity-cli",
    extraArgs: [],
    mcpServers: [{ name: "cyberboss_tools", command: "node", args: ["mcp.js"], env: [] }],
  });
  // Override spawn args by passing mockBin via command + custom build: wrap mockBin as command
  client.command = mockBin;
  client.onMessage((ev) => events.push(ev));

  try {
    const sent = await client.sendUserMessage({ text: "hello agy", model: "gemini-pro" });
    assert.equal(sent.sessionId, "agy-new-123");
    assert.equal(client.activeModel, "gemini-pro");
    assert.equal(fs.existsSync(geminiDir), true);

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(events.some((e) => e.type === "assistant.delta" && e.text === "Echo: hello agy"));
    assert.ok(events.some((e) => e.type === "context.updated" && e.used === 123 && e.size === 4096));
    assert.ok(events.some((e) => e.type === "turn.completed"));

    // Permission request round-trip
    await client.sendUserMessage({ text: "ASK_PERM", threadId: "agy-new-123" });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const permEvent = events.find((e) => e.type === "approval.requested");
    assert.ok(permEvent);
    await client.sendResponse(permEvent.requestId, { decision: "accept" });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(events.some((e) => e.type === "assistant.delta" && e.text === "Perm=opt-allow-once"));

    // Cancel turn
    await client.sendUserMessage({ text: "HOLD_CANCEL", threadId: "agy-new-123" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await client.cancelTurn();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(events.some((e) => e.type === "turn.completed" && e.stopReason === "cancelled"));
  } finally {
    await client.close();
  }
});
