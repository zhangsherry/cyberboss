const fs = require("fs");
const path = require("path");

function buildAgyProjectMcpServerEntry({ workspaceRoot, cyberbossHome = "" } = {}) {
  const normalizedWorkspaceRoot = normalizeText(workspaceRoot);
  if (!normalizedWorkspaceRoot) {
    throw new Error("workspaceRoot is required to configure AGY project tools.");
  }
  const home = normalizeText(cyberbossHome)
    || process.env.CYBERBOSS_HOME
    || path.resolve(__dirname, "..", "..", "..", "..");
  const scriptPath = path.join(home, "bin", "cyberboss.js");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Cyberboss MCP entrypoint not found: ${scriptPath}`);
  }
  return {
    name: "cyberboss_tools",
    command: process.execPath,
    args: [scriptPath, "tool-mcp-server", "--runtime-id", "agy", "--workspace-root", normalizedWorkspaceRoot],
  };
}

function buildAgyAcpMcpServers(options = {}) {
  const entry = buildAgyProjectMcpServerEntry(options);
  return [
    {
      name: entry.name,
      command: entry.command,
      args: entry.args,
      env: [],
    },
  ];
}

function ensureAgyIsolatedMcpConfig({ geminiDir, workspaceRoot, cyberbossHome = "" } = {}) {
  const normalizedGeminiDir = normalizeText(geminiDir);
  if (!normalizedGeminiDir) {
    return null;
  }
  const entry = buildAgyProjectMcpServerEntry({ workspaceRoot, cyberbossHome });
  const configDir = path.join(normalizedGeminiDir, "config");
  const configPath = path.join(configDir, "mcp_config.json");
  fs.mkdirSync(configDir, { recursive: true });
  const current = readJsonObject(configPath);
  const next = {
    ...current,
    mcpServers: {
      ...(current.mcpServers && typeof current.mcpServers === "object" ? current.mcpServers : {}),
      [entry.name]: {
        command: entry.command,
        args: entry.args,
      },
    },
  };
  if (JSON.stringify(current) !== JSON.stringify(next)) {
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  }
  return {
    configPath,
    serverName: entry.name,
    config: next,
  };
}

function readJsonObject(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return {};
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

module.exports = {
  buildAgyProjectMcpServerEntry,
  buildAgyAcpMcpServers,
  ensureAgyIsolatedMcpConfig,
};
