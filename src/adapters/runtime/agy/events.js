const os = require("node:os");
const {
  extractApprovalCommandTokens,
  extractApprovalFilePath,
  extractApprovalFilePaths,
  buildApprovalMatchTokens,
  splitCommandLine,
} = require("../shared/approval-command");
const { listProjectToolNames } = require("../../../tools/tool-host");

const PROJECT_TOOL_NAMES = new Set(listProjectToolNames().map((name) => name.toLowerCase()));
const SAFE_PATH_EXTRACTION_COMMANDS = new Set([
  "ls", "ll", "dir", "stat", "cat", "head", "tail", "wc", "find", "grep", "rg", "tree", "file", "du", "mkdir", "touch",
]);

function mapAgyMessageToRuntimeEvent(message, raw) {
  const type = message?.type;
  switch (type) {
    case "context.updated":
      return {
        type: "runtime.context.updated",
        payload: normalizeAgyContextPayload(message),
      };
    case "turn.started":
      return {
        type: "runtime.turn.started",
        payload: {
          threadId: normalizeString(message.sessionId),
          turnId: normalizeString(message.turnId),
        },
      };
    case "assistant.delta":
      if (!normalizeString(message.text)) {
        return null;
      }
      return {
        type: "runtime.reply.delta",
        payload: {
          threadId: normalizeString(message.sessionId),
          turnId: normalizeString(message.turnId),
          itemId: normalizeString(message.itemId) || `item-${normalizeString(message.turnId) || "agy"}`,
          phase: normalizeString(message.phase) || "final_answer",
          text: String(message.text),
        },
      };
    case "reply.completed":
      return {
        type: "runtime.reply.completed",
        payload: {
          threadId: normalizeString(message.sessionId),
          turnId: normalizeString(message.turnId),
          itemId: normalizeString(message.itemId) || `item-${normalizeString(message.turnId) || "agy"}`,
          phase: normalizeString(message.phase) || "final_answer",
          text: normalizeString(message.text),
        },
      };
    case "turn.completed":
      return {
        type: "runtime.turn.completed",
        payload: {
          threadId: normalizeString(message.sessionId),
          turnId: normalizeString(message.turnId),
          text: typeof message.text === "string" ? message.text : "",
        },
      };
    case "approval.requested":
      return buildApprovalRequestedEvent(message);
    case "process.error":
    case "process.close":
    case "turn.failed":
      return {
        type: "runtime.turn.failed",
        payload: {
          threadId: normalizeString(message.sessionId),
          turnId: normalizeString(message.turnId),
          text: normalizeString(message.error) || "❌ Runtime process exited unexpectedly",
        },
      };
    case "session.id":
      return null;
    default:
      return null;
  }
}

function buildApprovalRequestedEvent(message) {
  const input = message?.input && typeof message.input === "object" ? message.input : {};
  const locations = Array.isArray(message?.locations) ? message.locations : [];
  const locationPaths = locations
    .map((loc) => (typeof loc === "string" ? loc : loc?.path || loc?.filePath || loc?.file_path))
    .map((value) => normalizeString(value))
    .filter(Boolean);
  const pathExtractionSource = {
    ...input,
    ...(locationPaths.length ? { paths: locationPaths } : {}),
  };
  const preferredKeys = ["file_path", "filePath", "path", "target_file", "targetFile", "paths"];
  const structuredFilePaths = extractApprovalFilePaths(pathExtractionSource, { preferredKeys });
  const shellCommandPaths = structuredFilePaths.length
    ? []
    : extractSafeShellCommandFilePaths(input);
  const filePaths = structuredFilePaths.length ? structuredFilePaths : shellCommandPaths;
  const filePath = filePaths[0] || extractApprovalFilePath(pathExtractionSource, { preferredKeys });
  const rawToolName = normalizeString(message?.toolName || message?.title);
  const toolName = normalizeAgyToolNameForMatching(rawToolName);
  const readableToolName = formatReadableToolName(toolName);

  return {
    type: "runtime.approval.requested",
    payload: {
      kind: "command",
      threadId: normalizeString(message?.sessionId),
      turnId: normalizeString(message?.turnId),
      requestId: message?.requestId ?? null,
      reason: `Tool: ${readableToolName || normalizeString(message?.kind) || "request"}`,
      command: formatToolCommand(toolName, input, message?.title),
      filePath,
      filePaths,
      commandTokens: buildApprovalMatchTokens({
        toolName,
        commandTokens: extractApprovalCommandTokens(input, {
          preferredKeys: ["prefix_rule", "cmd", "command", "CommandLine"],
        }),
        input: pathExtractionSource,
        options: { preferredKeys },
      }),
    },
  };
}

function formatToolCommand(toolName, input, title = "") {
  const name = formatReadableToolName(toolName) || normalizeString(title);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return name;
  }
  const keys = Object.keys(input);
  if (keys.length === 0) {
    return name;
  }
  const formatted = keys
    .map((key) => `${key}: ${JSON.stringify(input[key])}`)
    .join("\n");
  const full = name ? `${name}\n${formatted}` : formatted;
  return truncateCommand(full);
}

function formatReadableToolName(toolName) {
  const normalized = normalizeString(toolName);
  if (!normalized.startsWith("mcp__")) {
    return normalized;
  }
  const parts = normalized.split("__").filter(Boolean);
  if (parts.length < 3 || parts[0] !== "mcp") {
    return normalized;
  }
  return parts.slice(2).join("__") || normalized;
}

function truncateCommand(text, maxLines = 6, maxLineLength = 100) {
  const lines = String(text || "").split("\n");
  const truncated = lines.slice(0, maxLines).map((line) => {
    if (line.length <= maxLineLength) return line;
    return line.slice(0, maxLineLength) + " …";
  });
  const result = truncated.join("\n");
  if (lines.length > maxLines) {
    return result + "\n…";
  }
  return result;
}

function normalizeAgyContextPayload(message) {
  const inputTokens = numberOrZero(message?.inputTokens);
  const outputTokens = numberOrZero(message?.outputTokens);
  const used = numberOrZero(message?.currentTokens ?? message?.used);
  const contextWindow = numberOrZero(message?.contextWindow ?? message?.size);
  return {
    runtimeId: "agy",
    threadId: normalizeString(message?.sessionId),
    inputTokens,
    outputTokens,
    currentTokens: used > 0 ? used : inputTokens + outputTokens,
    ...(contextWindow > 0 ? { contextWindow } : {}),
  };
}

function extractSafeShellCommandFilePaths(input) {
  if (!input || typeof input !== "object") {
    return [];
  }
  const rawCommand = normalizeString(input.CommandLine || input.command || input.cmd);
  if (!rawCommand || /[`]|\$\(/u.test(rawCommand)) {
    return [];
  }
  const unwrapped = unwrapShellCommandString(rawCommand);
  const segments = splitShellSegments(unwrapped);
  if (!segments.length) {
    return [];
  }
  const allPaths = [];
  for (const segment of segments) {
    const segmentPaths = extractSafeSingleSegmentPaths(segment);
    if (!segmentPaths.length) {
      return [];
    }
    for (const p of segmentPaths) {
      if (!allPaths.includes(p)) {
        allPaths.push(p);
      }
    }
  }
  return allPaths;
}

function extractSafeSingleSegmentPaths(segment) {
  const stripped = stripHarmlessShellSuffixes(segment);
  if (!stripped || hasUnsafeShellMetacharacters(stripped)) {
    return [];
  }
  const tokens = splitCommandLine(stripped);
  if (!tokens.length) {
    return [];
  }
  const executable = tokens[0].split("/").pop().toLowerCase();
  if (!SAFE_PATH_EXTRACTION_COMMANDS.has(executable)) {
    return [];
  }
  const paths = [];
  for (const token of tokens.slice(1)) {
    if (!token || token.startsWith("-")) {
      continue;
    }
    const expanded = expandTildePath(token);
    if (!isExplicitPathToken(expanded) || hasUnsafeBracePath(expanded)) {
      continue;
    }
    if (!paths.includes(expanded)) {
      paths.push(expanded);
    }
  }
  return paths;
}

function unwrapShellCommandString(commandLine) {
  const tokens = splitCommandLine(commandLine);
  if (tokens.length === 3) {
    const exe = tokens[0].split("/").pop().toLowerCase();
    if ((exe === "sh" || exe === "bash" || exe === "zsh") && (tokens[1] === "-c" || tokens[1] === "-lc")) {
      return tokens[2];
    }
  }
  return commandLine;
}

function splitShellSegments(commandLine) {
  const segments = [];
  let current = "";
  let quote = null;
  let escaped = false;
  const text = String(commandLine || "");
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "&" && text[i + 1] === "&") {
      const trimmed = current.trim();
      if (!trimmed) return [];
      segments.push(trimmed);
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";") {
      const trimmed = current.trim();
      if (!trimmed) return [];
      segments.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (!tail) {
    return [];
  }
  segments.push(tail);
  return segments;
}

function stripHarmlessShellSuffixes(commandLine) {
  let result = String(commandLine || "").trim();
  result = result.replace(/\s*\|\|\s*(?:true|:|echo\s+(?:"[^"$`\\]*"|'[^']*'|[\w.-]+))\s*$/u, "");
  result = result.replace(/\s*(?:[12]?>>?\s*\/dev\/null|2>&1)\b/gu, "");
  return result.trim();
}

function hasUnsafeShellMetacharacters(commandLine) {
  return /[;&|`<>]|\$\(/u.test(commandLine);
}

function hasUnsafeBracePath(expandedPath) {
  if (!expandedPath.includes("{") && !expandedPath.includes("}")) {
    return /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(expandedPath);
  }
  return /(?:^|[\\/,{])\.\.(?:[\\/},]|$)/u.test(expandedPath)
    || /\{[^}]*(?:^|,)\s*[~/]/u.test(expandedPath);
}

function expandTildePath(token) {
  if (token === "~") {
    return os.homedir();
  }
  if (token.startsWith("~/")) {
    return `${os.homedir()}/${token.slice(2)}`;
  }
  return token;
}

function isExplicitPathToken(token) {
  return token.startsWith("/") || token.startsWith("./") || token.startsWith("../");
}

function normalizeAgyToolNameForMatching(toolName) {
  const normalized = normalizeString(toolName).replace(/^run\s+/i, "").trim();
  if (!normalized) {
    return "";
  }
  const lower = normalized.toLowerCase();
  if (lower.startsWith("mcp__")) {
    return normalized;
  }
  if (lower.startsWith("mcp_cyberboss_tools_")) {
    return `mcp__cyberboss_tools__${lower.slice("mcp_cyberboss_tools_".length)}`;
  }
  const strippedPrefix = lower.replace(/^cyberboss_tools[/:.]/, "");
  if (PROJECT_TOOL_NAMES.has(strippedPrefix)) {
    return `mcp__cyberboss_tools__${strippedPrefix}`;
  }
  return normalized;
}

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function numberOrZero(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

module.exports = { mapAgyMessageToRuntimeEvent };
