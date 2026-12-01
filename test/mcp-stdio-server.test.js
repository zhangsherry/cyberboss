const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("cyberboss tool-mcp-server ignores notifications and handles blank-line JSONL + resources/templates/list", async () => {
  const binPath = path.resolve(__dirname, "..", "bin", "cyberboss.js");
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mcp-test-"));
  const child = spawn(process.execPath, [
    binPath,
    "tool-mcp-server",
    "--runtime-id",
    "agy",
    "--workspace-root",
    path.resolve(__dirname, ".."),
  ], {
    env: { ...process.env, CYBERBOSS_STATE_DIR: tmpState },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = [];
  let stderr = "";
  let stdoutBuf = "";
  let resolveDone = null;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      responses.push(JSON.parse(line));
    }
    if (responses.length >= 3 && resolveDone) {
      resolveDone();
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  try {
    // Include trailing blank line (\n\n) to verify JSONL does not trigger Content-Length parsing
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "agy-test", version: "1.0" },
        },
      }) + "\n\n"
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/templates/list", params: {} }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }) + "\n");

    await Promise.race([
      donePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for MCP responses")), 5000)),
    ]);

    assert.equal(stderr.trim(), "");
    assert.equal(responses.length, 3);
    assert.equal(responses[0].id, 0);
    assert.equal(responses[0].result.protocolVersion, "2025-03-26");
    assert.equal(responses[1].id, 2);
    assert.deepEqual(responses[1].result, { resourceTemplates: [] });
    assert.equal(responses[2].id, 3);
    assert.ok(Array.isArray(responses[2].result.tools) && responses[2].result.tools.length > 0);
  } finally {
    child.kill();
  }
});
