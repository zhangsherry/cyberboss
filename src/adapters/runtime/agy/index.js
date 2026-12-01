const fs = require("fs");
const path = require("path");
const os = require("os");
const { AgyAcpClient } = require("./acp-client");
const { mapAgyMessageToRuntimeEvent } = require("./events");
const { buildAgyAcpMcpServers, ensureAgyIsolatedMcpConfig } = require("./mcp-config");
const { SessionStore } = require("../codex/session-store");
const { buildOpeningTurnText, buildInstructionRefreshText } = require("../shared-instructions");
const { RuntimeIpcServer } = require("../shared/ipc-server");

function createAgyRuntimeAdapter(config = {}) {
  const stateDir = normalizeText(config.stateDir) || path.join(os.homedir(), ".cyberboss");
  const sessionStore = new SessionStore({ filePath: config.sessionsFile, runtimeId: "agy" });
  const clientsByWorkspace = new Map();
  const pendingApprovals = new Map();
  const configuredModel = normalizeText(config.agyModel);
  const geminiDir = normalizeText(config.agyGeminiDir) || path.join(stateDir, "agy");
  const appDataDir = normalizeText(config.agyAppDataDir) || "antigravity-cli";
  let globalListener = null;

  const ipcSocketPath = path.join(stateDir, "agy-runtime.sock");
  const ipcServer = new RuntimeIpcServer({ socketPath: ipcSocketPath });

  ipcServer.on("clientMessage", (msg) => {
    if (msg?.type === "sendUserMessage" && msg?.workspaceRoot) {
      const client = clientsByWorkspace.get(msg.workspaceRoot);
      if (client?.alive) {
        client.sendUserMessage({ text: msg.text || "", threadId: client.sessionId }).catch(() => {});
      }
    }
    if (msg?.type === "respondApproval" && msg?.workspaceRoot) {
      const client = clientsByWorkspace.get(msg.workspaceRoot);
      if (client?.alive) {
        client.sendResponse(msg.requestId, { decision: msg.decision }).catch(() => {});
      }
    }
  });

  function resolveModel(model = "") {
    return configuredModel || normalizeText(model);
  }

  function createClientForWorkspace(workspaceRoot, model = "") {
    const cyberbossHome = process.env.CYBERBOSS_HOME || path.resolve(__dirname, "..", "..", "..", "..");
    ensureAgyIsolatedMcpConfig({ geminiDir, workspaceRoot, cyberbossHome });
    const mcpServers = buildAgyAcpMcpServers({ workspaceRoot, cyberbossHome });
    const client = new AgyAcpClient({
      command: config.agyCommand || "agy",
      cwd: workspaceRoot,
      env: process.env,
      model: resolveModel(model),
      agent: config.agyAgent || "",
      geminiDir,
      appDataDir,
      extraDirs: [stateDir],
      skipPermissions: Boolean(config.agySkipPermissions),
      sandbox: Boolean(config.agySandbox),
      extraArgs: config.agyExtraArgs || [],
      mcpServers,
      ipcServer,
      workspaceRoot,
    });

    client.onMessage((event, raw) => {
      if (event.type === "session.id") {
        for (const binding of sessionStore.listBindings()) {
          if (binding.activeWorkspaceRoot === workspaceRoot) {
            sessionStore.setThreadIdForWorkspace(binding.bindingKey, workspaceRoot, event.sessionId);
          }
        }
        if (client.availableModels.length) {
          sessionStore.setAvailableModelCatalog(client.availableModels);
        }
        return;
      }

      const mapped = mapAgyMessageToRuntimeEvent(event, raw);
      if (mapped?.payload && !mapped.payload.workspaceRoot) {
        mapped.payload.workspaceRoot = workspaceRoot;
      }
      if (mapped?.type === "runtime.approval.requested") {
        if (pendingApprovals.size >= 100) {
          const firstKey = pendingApprovals.keys().next().value;
          pendingApprovals.delete(firstKey);
        }
        pendingApprovals.set(mapped.payload.requestId, workspaceRoot);
      }
      if (mapped?.type === "runtime.turn.failed" && event.type !== "turn.failed") {
        clientsByWorkspace.delete(workspaceRoot);
      }
      if (mapped && globalListener) {
        globalListener(mapped, raw);
      }
    });

    clientsByWorkspace.set(workspaceRoot, client);
    return client;
  }

  async function ensureClient(workspaceRoot, model = "") {
    const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      throw new Error("workspaceRoot is required");
    }
    const existing = clientsByWorkspace.get(normalizedWorkspaceRoot);
    if (existing?.alive) {
      return existing;
    }
    if (existing) {
      await closeWorkspaceClient(normalizedWorkspaceRoot);
    }
    return createClientForWorkspace(normalizedWorkspaceRoot, model);
  }

  async function closeWorkspaceClient(workspaceRoot) {
    const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
    if (!normalizedWorkspaceRoot) {
      return;
    }
    const client = clientsByWorkspace.get(normalizedWorkspaceRoot);
    if (!client) {
      return;
    }
    await client.close();
    clientsByWorkspace.delete(normalizedWorkspaceRoot);
    for (const [requestId, candidateWorkspaceRoot] of pendingApprovals.entries()) {
      if (candidateWorkspaceRoot === normalizedWorkspaceRoot) {
        pendingApprovals.delete(requestId);
      }
    }
  }

  return {
    describe() {
      return {
        id: "agy",
        kind: "runtime",
        command: config.agyCommand || "agy",
        geminiDir,
        appDataDir,
        sessionsFile: config.sessionsFile,
        ipcSocketPath,
        model: configuredModel,
      };
    },
    onEvent(listener) {
      if (typeof listener !== "function") {
        return () => {};
      }
      globalListener = listener;
      return () => {
        if (globalListener === listener) {
          globalListener = null;
        }
      };
    },
    getSessionStore() {
      return sessionStore;
    },
    getTurnCapabilities() {
      if (typeof config.agyNativeImageInput === "boolean") {
        return {
          nativeImageInput: config.agyNativeImageInput,
          toolImageRead: false,
        };
      }
      return {
        nativeImageInput: true,
        toolImageRead: false,
      };
    },
    async initialize() {
      fs.mkdirSync(geminiDir, { recursive: true });
      ipcServer.start();
      return {
        command: config.agyCommand || "agy",
        models: sessionStore.getAvailableModelCatalog()?.models || [],
      };
    },
    async close() {
      for (const client of clientsByWorkspace.values()) {
        await client.close();
      }
      clientsByWorkspace.clear();
      pendingApprovals.clear();
      await ipcServer.close();
    },
    async startFreshThreadDraft({ workspaceRoot }) {
      await closeWorkspaceClient(workspaceRoot);
      return { workspaceRoot };
    },
    async respondApproval({ requestId, decision, result = null }) {
      const workspaceRoot = pendingApprovals.get(requestId);
      const candidates = workspaceRoot
        ? [clientsByWorkspace.get(workspaceRoot)]
        : [...clientsByWorkspace.values()];
      for (const client of candidates) {
        if (client?.alive) {
          const responsePayload = result && typeof result === "object"
            ? { result }
            : { decision };
          await client.sendResponse(requestId, responsePayload);
          pendingApprovals.delete(requestId);
          return {
            requestId,
            ...(result && typeof result === "object"
              ? { result }
              : { decision: decision === "accept" ? "accept" : "decline" }),
          };
        }
      }
      throw new Error("no active agy session to respond to approval");
    },
    async cancelTurn({ threadId, turnId, workspaceRoot }) {
      const client = workspaceRoot
        ? clientsByWorkspace.get(workspaceRoot)
        : [...clientsByWorkspace.values()].find((item) => item.sessionId === threadId);
      if (client?.alive) {
        await client.cancelTurn();
      }
      return { threadId, turnId };
    },
    async resumeThread({ threadId, workspaceRoot, model = "" }) {
      const normalizedThreadId = normalizeThreadId(threadId);
      if (!workspaceRoot || !normalizedThreadId) {
        return { threadId: normalizedThreadId };
      }
      const client = await ensureClient(workspaceRoot, model);
      const activeSessionId = await client.ensureSession({
        threadId: normalizedThreadId,
        model: resolveModel(model),
      });
      return { threadId: activeSessionId };
    },
    async compactThread({ threadId, workspaceRoot, model = "" }) {
      const client = await ensureClient(workspaceRoot, model);
      const result = await client.sendUserMessage({
        text: "/compact",
        threadId: normalizeThreadId(threadId),
        model: resolveModel(model),
      });
      return { threadId: result.sessionId, turnId: result.turnId };
    },
    async refreshThreadInstructions({ threadId, workspaceRoot, model = "" }) {
      const client = await ensureClient(workspaceRoot, model);
      const refreshText = buildInstructionRefreshText(config);
      const result = await client.sendUserMessage({
        text: refreshText,
        threadId: normalizeThreadId(threadId),
        model: resolveModel(model),
      });
      return { threadId: result.sessionId, turnId: result.turnId };
    },
    async sendTextTurn(args) {
      return this.sendTurn(args);
    },
    async sendTurn({ bindingKey, workspaceRoot, text, attachments = [], metadata = {}, model = "" }) {
      const desiredModel = resolveModel(model);
      let threadId = sessionStore.getThreadIdForWorkspace(bindingKey, workspaceRoot);
      if (desiredModel) {
        sessionStore.setRuntimeParamsForWorkspace(bindingKey, workspaceRoot, {
          model: desiredModel,
          modelProvider: "",
        });
      }

      const client = await ensureClient(workspaceRoot, desiredModel);
      let openingTurn = !threadId;
      let activeSessionId = "";

      if (threadId) {
        try {
          activeSessionId = await client.ensureSession({ threadId, model: desiredModel });
        } catch {
          sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
          threadId = "";
          openingTurn = true;
          activeSessionId = await client.ensureSession({ threadId: "", model: desiredModel });
        }
      } else {
        activeSessionId = await client.ensureSession({ threadId: "", model: desiredModel });
      }

      const outboundText = openingTurn ? buildOpeningTurnText(config, text) : text;
      sessionStore.setThreadIdForWorkspace(
        bindingKey,
        workspaceRoot,
        activeSessionId,
        metadata,
      );

      const sent = await client.sendUserMessage({
        text: outboundText,
        threadId: activeSessionId,
        attachments,
        model: desiredModel,
      });

      return {
        threadId: sent.sessionId,
        turnId: sent.turnId,
      };
    },
  };
}

function normalizeThreadId(value) {
  return typeof value === "string" ? value.replace(/\s+/g, "").trim() : "";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = { createAgyRuntimeAdapter };
