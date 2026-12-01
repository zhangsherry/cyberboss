const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const PROTOCOL_VERSION = 1;
const CLIENT_INFO = {
  name: "cyberboss",
  version: "0.1.0",
};

class AgyAcpClient {
  constructor({
    command = "agy",
    cwd,
    env = process.env,
    model = "",
    agent = "",
    geminiDir = "",
    appDataDir = "antigravity-cli",
    extraDirs = [],
    skipPermissions = false,
    sandbox = false,
    extraArgs = [],
    mcpServers = [],
    ipcServer = null,
    workspaceRoot = "",
  } = {}) {
    this.command = command || "agy";
    this.cwd = cwd;
    this.env = env;
    this.model = normalizeText(model);
    this.agent = normalizeText(agent);
    this.geminiDir = normalizeText(geminiDir);
    this.appDataDir = normalizeText(appDataDir) || "antigravity-cli";
    this.extraDirs = normalizeDirList(extraDirs);
    this.skipPermissions = Boolean(skipPermissions);
    this.sandbox = Boolean(sandbox);
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs : [];
    this.mcpServers = Array.isArray(mcpServers) ? mcpServers : [];
    this.ipcServer = ipcServer;
    this.workspaceRoot = workspaceRoot || cwd || "";

    this.child = null;
    this.stdin = null;
    this.stdoutBuffer = "";
    this.listeners = new Set();
    this.pendingRpc = new Map();
    this.pendingPermissions = new Map();
    this.rpcSeq = 0;

    this.alive = false;
    this.isReady = false;
    this.agentCapabilities = null;
    this.sessionId = "";
    this.activeModel = this.model;
    this.configOptions = [];
    this.availableModels = [];
    this.modelConfigId = "";
    this.pendingTurnId = "";
    this.turnSeq = 0;
    this.segmentSeq = 0;
    this.activeSegmentId = "";
    this.activeSegmentText = "";
    this.turnHasText = false;
    this.suppressNextCloseEvent = false;
  }

  onMessage(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event, raw = null) {
    if (this.ipcServer) {
      this.ipcServer.broadcast({ type: "processEvent", event, raw });
    }
    for (const listener of this.listeners) {
      try {
        listener(event, raw);
      } catch {
        // ignore listener errors
      }
    }
  }

  supportsImageInput() {
    const cap = this.agentCapabilities?.promptCapabilities?.image;
    return typeof cap === "boolean" ? cap : true;
  }

  async connect() {
    if (this.child && this.alive) {
      return;
    }
    if (this.geminiDir) {
      fs.mkdirSync(this.geminiDir, { recursive: true });
    }
    this.suppressNextCloseEvent = false;
    const args = buildAcpArgs({
      agent: this.agent,
      geminiDir: this.geminiDir,
      appDataDir: this.appDataDir,
      extraDirs: this.extraDirs,
      skipPermissions: this.skipPermissions,
      sandbox: this.sandbox,
      extraArgs: this.extraArgs,
    });

    console.log(
      `[agy-runtime] launching command=${this.command} cwd=${this.cwd} gemini_dir=${this.geminiDir || "(default)"}`
    );

    const child = spawn(this.command, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    this.child = child;
    this.stdin = child.stdin;
    this.alive = true;
    this.isReady = false;

    child.stdout.on("data", (chunk) => {
      this.stdoutBuffer += chunk.toString("utf8");
      const lines = this.stdoutBuffer.split("\n");
      this.stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        this.handleLine(line.trim());
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        console.error(`[agy-runtime] stderr: ${text}`);
        if (this.ipcServer && !isPotentiallySensitive(text)) {
          this.ipcServer.broadcast({ type: "stderr", text });
        }
      }
    });

    child.on("error", (err) => {
      this.alive = false;
      this.isReady = false;
      this.child = null;
      this.stdin = null;
      this.rejectAllPendingRpc(err);
      this.emit({
        type: "process.error",
        error: err.message,
        sessionId: this.sessionId,
        turnId: this.pendingTurnId,
      });
    });

    child.on("close", (code) => {
      this.alive = false;
      this.isReady = false;
      this.child = null;
      this.stdin = null;
      this.rejectAllPendingRpc(new Error(`agy process closed with code ${code ?? "unknown"}`));
      if (this.suppressNextCloseEvent) {
        this.suppressNextCloseEvent = false;
        return;
      }
      this.emit({
        type: "process.close",
        code,
        sessionId: this.sessionId,
        turnId: this.pendingTurnId,
      });
    });

    await this.initialize();
  }

  async initialize() {
    if (this.isReady) {
      return;
    }
    const result = await this.sendRequest("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    });
    this.agentCapabilities = result?.agentCapabilities || null;
    this.isReady = true;
    return result;
  }

  async ensureSession({ threadId = "", model = "" } = {}) {
    await this.connect();
    const desiredThreadId = normalizeText(threadId);
    if (desiredThreadId && this.sessionId === desiredThreadId) {
      if (model && normalizeText(model) !== this.activeModel) {
        await this.applyModel(model);
      }
      return this.sessionId;
    }

    let result = null;
    if (desiredThreadId) {
      result = await this.loadOrResumeSession(desiredThreadId);
    } else {
      result = await this.sendRequest("session/new", {
        cwd: this.cwd,
        mcpServers: this.mcpServers,
      });
    }

    const reportedSessionId = normalizeText(result?.sessionId) || desiredThreadId;
    if (!reportedSessionId) {
      throw new Error("agy acp did not return a sessionId");
    }
    this.sessionId = reportedSessionId;
    this.captureSessionMetadata(result);
    this.emit({ type: "session.id", sessionId: reportedSessionId }, result);

    const desiredModel = normalizeText(model) || this.model;
    if (desiredModel) {
      await this.applyModel(desiredModel);
    }
    return reportedSessionId;
  }

  async loadOrResumeSession(sessionId) {
    try {
      return await this.sendRequest("session/load", {
        sessionId,
        cwd: this.cwd,
        mcpServers: this.mcpServers,
      });
    } catch (loadError) {
      const capabilities = this.agentCapabilities?.sessionCapabilities || this.agentCapabilities?.session_capabilities || {};
      if (capabilities.resume) {
        return await this.sendRequest("session/resume", {
          sessionId,
          cwd: this.cwd,
          mcpServers: this.mcpServers,
        });
      }
      throw loadError;
    }
  }

  captureSessionMetadata(result) {
    if (!result || typeof result !== "object") {
      return;
    }
    if (Array.isArray(result.configOptions)) {
      this.configOptions = result.configOptions;
      const modelOption = result.configOptions.find(
        (opt) => normalizeText(opt?.category).toLowerCase() === "model" || normalizeText(opt?.id).toLowerCase() === "model"
      );
      if (modelOption) {
        this.modelConfigId = normalizeText(modelOption.id) || "model";
        if (normalizeText(modelOption.currentValue)) {
          this.activeModel = normalizeText(modelOption.currentValue);
        }
        if (Array.isArray(modelOption.options)) {
          this.availableModels = modelOption.options
            .map((opt) => ({
              id: normalizeText(opt?.value || opt?.id),
              model: normalizeText(opt?.value || opt?.id),
              displayName: normalizeText(opt?.name || opt?.label || opt?.value),
            }))
            .filter((entry) => entry.model);
        }
      }
    }
    if (result.models && typeof result.models === "object") {
      const currentModelId = normalizeText(result.models.currentModelId);
      if (currentModelId) {
        this.activeModel = currentModelId;
      }
      if (Array.isArray(result.models.availableModels)) {
        this.availableModels = result.models.availableModels
          .map((item) => ({
            id: normalizeText(item?.modelId || item?.id),
            model: normalizeText(item?.modelId || item?.id),
            displayName: normalizeText(item?.name || item?.modelId),
          }))
          .filter((entry) => entry.model);
      }
    }
  }

  async applyModel(model) {
    const targetModel = normalizeText(model);
    if (!targetModel || !this.sessionId) {
      return;
    }
    if (targetModel === this.activeModel) {
      return;
    }
    if (this.modelConfigId) {
      await this.sendRequest("session/set_config_option", {
        sessionId: this.sessionId,
        configId: this.modelConfigId,
        value: targetModel,
      });
      this.activeModel = targetModel;
      return;
    }
    if (this.availableModels.length > 0) {
      await this.sendRequest("session/set_model", {
        sessionId: this.sessionId,
        modelId: targetModel,
      }).catch(() => {});
      this.activeModel = targetModel;
    }
  }

  async sendUserMessage({ text, threadId = "", attachments = [], model = "" } = {}) {
    const activeSessionId = await this.ensureSession({ threadId, model });
    if (!this.alive || !this.stdin) {
      throw new Error("agy process not running");
    }

    this.turnSeq += 1;
    this.pendingTurnId = `turn-${Date.now()}-${this.turnSeq}`;
    this.segmentSeq = 0;
    this.activeSegmentId = "";
    this.activeSegmentText = "";
    this.turnHasText = false;

    if (this.ipcServer) {
      this.ipcServer.broadcast({
        type: "inboundMessage",
        workspaceRoot: this.workspaceRoot,
        text,
      });
    }

    this.emit({
      type: "turn.started",
      turnId: this.pendingTurnId,
      sessionId: activeSessionId,
    });

    const prompt = buildPromptBlocks({
      text,
      attachments: this.supportsImageInput() ? attachments : [],
    });

    const turnId = this.pendingTurnId;
    this.sendRequest("session/prompt", {
      sessionId: activeSessionId,
      prompt,
    })
      .then((result) => {
        this.finalizeTurn(activeSessionId, turnId, result);
      })
      .catch((error) => {
        if (this.pendingTurnId === turnId) {
          this.pendingTurnId = "";
        }
        this.emit({
          type: "turn.failed",
          turnId,
          sessionId: activeSessionId,
          error: error instanceof Error ? error.message : String(error || "agy prompt failed"),
        });
      });

    return {
      sessionId: activeSessionId,
      turnId,
    };
  }

  finalizeTurn(sessionId, turnId, result) {
    if (this.activeSegmentId && this.activeSegmentText) {
      this.emit({
        type: "reply.completed",
        turnId,
        sessionId,
        itemId: this.activeSegmentId,
        text: this.activeSegmentText.trim(),
      }, result);
    }
    this.emit({
      type: "turn.completed",
      turnId,
      sessionId,
      text: "",
      stopReason: normalizeText(result?.stopReason),
    }, result);
    if (this.pendingTurnId === turnId) {
      this.pendingTurnId = "";
      this.activeSegmentId = "";
      this.activeSegmentText = "";
    }
  }

  async cancelTurn() {
    if (!this.alive || !this.sessionId) {
      return;
    }
    this.sendNotification("session/cancel", {
      sessionId: this.sessionId,
    });
  }

  async sendResponse(requestId, { decision, result = null } = {}) {
    const key = String(requestId);
    const pending = this.pendingPermissions.get(key);
    if (!pending) {
      throw new Error(`unknown or expired agy permission request: ${key}`);
    }
    this.pendingPermissions.delete(key);

    if (!this.alive || !this.stdin) {
      throw new Error("agy process not running");
    }

    const responseResult = result && typeof result === "object"
      ? result
      : buildPermissionOutcome(pending.options, decision);

    this.writeRaw({
      jsonrpc: "2.0",
      id: pending.rpcId,
      result: responseResult,
    });
  }

  handleLine(line) {
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") {
      return;
    }

    if (msg.id != null && !msg.method && this.pendingRpc.has(String(msg.id))) {
      const entry = this.pendingRpc.get(String(msg.id));
      this.pendingRpc.delete(String(msg.id));
      if (msg.error) {
        entry.reject(new Error(msg.error.message || `ACP error ${msg.error.code ?? ""}`.trim()));
        return;
      }
      entry.resolve(msg.result);
      return;
    }

    if (msg.method === "session/update") {
      this.handleSessionUpdate(msg.params, msg);
      return;
    }

    if (msg.method === "session/request_permission") {
      this.handlePermissionRequest(msg);
      return;
    }

    if (msg.id != null && msg.method) {
      this.writeRaw({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not implemented: ${msg.method}` },
      });
    }
  }

  handleSessionUpdate(params, raw) {
    const sessionId = normalizeText(params?.sessionId) || this.sessionId;
    const update = params?.update;
    if (!update || typeof update !== "object") {
      return;
    }
    const kind = normalizeText(update.sessionUpdate);
    switch (kind) {
      case "agent_message_chunk": {
        const text = extractContentBlockText(update.content);
        if (!text) return;
        if (!this.activeSegmentId) {
          this.segmentSeq += 1;
          this.activeSegmentId = `${this.pendingTurnId || "turn"}-seg-${this.segmentSeq}`;
          this.activeSegmentText = "";
        }
        this.activeSegmentText += text;
        this.turnHasText = true;
        this.emit({
          type: "assistant.delta",
          sessionId,
          turnId: this.pendingTurnId,
          itemId: this.activeSegmentId,
          phase: "final_answer",
          text,
        }, raw);
        break;
      }
      case "agent_thought_chunk": {
        const thought = extractContentBlockText(update.content);
        if (thought) {
          this.emit({
            type: "thinking",
            sessionId,
            turnId: this.pendingTurnId,
            text: thought.trim(),
          }, raw);
        }
        break;
      }
      case "tool_call": {
        this.flushActiveSegment(sessionId, raw);
        this.emit({
          type: "tool.use",
          sessionId,
          turnId: this.pendingTurnId,
          toolName: normalizeText(update.title || update.kind),
          input: update.rawInput || {},
        }, raw);
        break;
      }
      case "tool_call_update": {
        const status = normalizeText(update.status).toLowerCase();
        if (status === "completed" || status === "failed") {
          this.emit({
            type: "tool.result",
            sessionId,
            turnId: this.pendingTurnId,
            isError: status === "failed",
            toolResult: extractToolUpdateOutput(update),
          }, raw);
        }
        break;
      }
      case "usage_update": {
        this.emit({
          type: "context.updated",
          sessionId,
          turnId: this.pendingTurnId,
          used: Number(update.used) || 0,
          size: Number(update.size) || 0,
          inputTokens: Number(update.inputTokens) || 0,
          outputTokens: Number(update.outputTokens) || 0,
        }, raw);
        break;
      }
      case "config_option_update": {
        if (Array.isArray(update.configOptions)) {
          this.captureSessionMetadata({ configOptions: update.configOptions });
        }
        break;
      }
      default:
        break;
    }
  }

  flushActiveSegment(sessionId, raw) {
    if (!this.activeSegmentId || !this.activeSegmentText) {
      return;
    }
    this.emit({
      type: "reply.completed",
      sessionId,
      turnId: this.pendingTurnId,
      itemId: this.activeSegmentId,
      phase: "final_answer",
      text: this.activeSegmentText.trim(),
    }, raw);
    this.activeSegmentId = "";
    this.activeSegmentText = "";
  }

  handlePermissionRequest(msg) {
    const params = msg?.params || {};
    const sessionId = normalizeText(params.sessionId) || this.sessionId;
    const toolCall = params.toolCall || {};
    const options = Array.isArray(params.options) ? params.options : [];
    const requestId = `agy-perm-${msg.id}`;

    this.pendingPermissions.set(requestId, {
      rpcId: msg.id,
      options,
      sessionId,
    });

    this.emit({
      type: "approval.requested",
      requestId,
      sessionId,
      turnId: this.pendingTurnId,
      toolName: normalizeText(toolCall.title || toolCall.toolName || toolCall.kind),
      title: normalizeText(toolCall.title),
      kind: normalizeText(toolCall.kind),
      input: toolCall.rawInput || {},
      locations: Array.isArray(toolCall.locations) ? toolCall.locations : [],
    }, msg);
  }

  sendRequest(method, params) {
    if (!this.alive || !this.stdin || this.stdin.destroyed) {
      return Promise.reject(new Error("agy process not running"));
    }
    const id = ++this.rpcSeq;
    return new Promise((resolve, reject) => {
      this.pendingRpc.set(String(id), { resolve, reject });
      this.writeRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  sendNotification(method, params) {
    if (!this.alive || !this.stdin || this.stdin.destroyed) {
      return;
    }
    this.writeRaw({ jsonrpc: "2.0", method, params });
  }

  writeRaw(payload) {
    if (!this.stdin || this.stdin.destroyed) {
      throw new Error("agy stdin is not writable");
    }
    this.stdin.write(JSON.stringify(payload) + "\n");
  }

  rejectAllPendingRpc(error) {
    for (const entry of this.pendingRpc.values()) {
      entry.reject(error);
    }
    this.pendingRpc.clear();
    this.pendingPermissions.clear();
  }

  async close() {
    this.suppressNextCloseEvent = true;
    if (!this.child) {
      this.alive = false;
      this.isReady = false;
      this.sessionId = "";
      return;
    }
    const child = this.child;
    if (this.stdin && !this.stdin.destroyed) {
      this.stdin.end();
    }
    if (!child.killed) {
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, 1500)),
        new Promise((resolve) => child.once("close", resolve)),
      ]);
    }
    if (!child.killed && this.child) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, 2500)),
        new Promise((resolve) => child.once("close", resolve)),
      ]);
    }
    if (!child.killed && this.child) {
      child.kill("SIGKILL");
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, 1000)),
        new Promise((resolve) => child.once("close", resolve)),
      ]);
    }
    this.alive = false;
    this.isReady = false;
    this.child = null;
    this.stdin = null;
    this.sessionId = "";
    this.pendingTurnId = "";
    this.rejectAllPendingRpc(new Error("agy process closed"));
  }
}

function buildAcpArgs({ agent, geminiDir, appDataDir, extraDirs, skipPermissions, sandbox, extraArgs }) {
  const args = ["acp", "--stdio"];
  if (geminiDir) {
    args.push("--gemini-dir", geminiDir);
  }
  if (appDataDir) {
    args.push("--app-data-dir", appDataDir);
  }
  if (agent) {
    args.push("--agent", agent);
  }
  for (const dir of extraDirs) {
    args.push("--add-dir", dir);
  }
  if (skipPermissions) {
    args.push("--dangerously-skip-permissions");
  }
  if (sandbox) {
    args.push("--sandbox");
  }
  if (Array.isArray(extraArgs)) {
    for (const arg of extraArgs) {
      if (typeof arg === "string" && arg.trim()) {
        args.push(arg.trim());
      }
    }
  }
  return args;
}

function buildPromptBlocks({ text, attachments = [] }) {
  const blocks = [];
  const normalizedText = normalizeText(text);
  if (normalizedText) {
    blocks.push({ type: "text", text: normalizedText });
  }
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    const absPath = normalizeText(attachment?.absolutePath);
    if (!absPath) continue;
    try {
      const bytes = fs.readFileSync(absPath);
      blocks.push({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: inferImageMimeType(absPath, attachment?.contentType),
      });
    } catch {
      // skip unreadable image attachment
    }
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}

function inferImageMimeType(filePath, explicitContentType = "") {
  const explicit = normalizeText(explicitContentType);
  if (explicit && explicit.startsWith("image/")) {
    return explicit;
  }
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/jpeg";
  }
}

function buildPermissionOutcome(options, decision) {
  const normalizedDecision = normalizeText(decision).toLowerCase();
  const list = Array.isArray(options) ? options : [];
  if (normalizedDecision === "accept" || normalizedDecision === "yes" || normalizedDecision === "always") {
    const preferredKinds = normalizedDecision === "always"
      ? ["allow_always", "allow_once"]
      : ["allow_once", "allow_always"];
    for (const kind of preferredKinds) {
      const match = list.find((opt) => normalizeText(opt?.kind).toLowerCase() === kind);
      if (match?.optionId) {
        return { outcome: { outcome: "selected", optionId: match.optionId } };
      }
    }
    const fallbackAllow = list.find((opt) => String(opt?.kind || "").startsWith("allow"));
    if (fallbackAllow?.optionId) {
      return { outcome: { outcome: "selected", optionId: fallbackAllow.optionId } };
    }
  }
  const rejectKinds = ["reject_once", "reject_always"];
  for (const kind of rejectKinds) {
    const match = list.find((opt) => normalizeText(opt?.kind).toLowerCase() === kind);
    if (match?.optionId) {
      return { outcome: { outcome: "selected", optionId: match.optionId } };
    }
  }
  return { outcome: { outcome: "cancelled" } };
}

function extractContentBlockText(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (typeof content.text === "string") return content.text;
  if (Array.isArray(content)) {
    return content.map((item) => extractContentBlockText(item)).filter(Boolean).join("");
  }
  return "";
}

function extractToolUpdateOutput(update) {
  if (!update || typeof update !== "object") return "";
  if (typeof update.rawOutput === "string") return update.rawOutput;
  if (update.rawOutput && typeof update.rawOutput === "object") {
    return JSON.stringify(update.rawOutput);
  }
  return extractContentBlockText(update.content);
}

function normalizeDirList(dirs) {
  const seen = new Set();
  const out = [];
  for (const dir of Array.isArray(dirs) ? dirs : []) {
    const normalized = normalizeText(dir);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

const SENSITIVE_KEYWORDS = /\b(?:key|token|secret|password|credential|api[_-]?key|auth[_-]?token|access[_-]?token|private[_-]?key)\b/i;
const SENSITIVE_PATTERNS = /\b(?:sk-[a-zA-Z0-9]{20,}|Bearer\s+[a-zA-Z0-9_\-]{20,}|AKIA[0-9A-Z]{16}|ghp_[a-zA-Z0-9]{36})\b/i;

function isPotentiallySensitive(text) {
  return SENSITIVE_KEYWORDS.test(text) || SENSITIVE_PATTERNS.test(text);
}

module.exports = {
  AgyAcpClient,
  buildAcpArgs,
  buildPermissionOutcome,
};
