// FILE: claude-transport.js
// Purpose: Claude CLI transport that speaks the JSON-RPC protocol the iOS app expects.
// Layer: CLI helper
// Exports: createCodexTransport

const { spawn } = require("child_process");
const { v4: uuidv4 } = require("uuid");
const fs = require("fs");
const path = require("path");

const HOME = process.env.HOME || "~";
const THORVAULT_DIR = path.join(HOME, "Documents", "ThorVault");

// Directories that appear as project choices in the iOS sidebar.
// The app derives its project list from thread cwds, so seeding threads
// with real project paths is what makes the picker useful.
const DEFAULT_CWD = THORVAULT_DIR;

const THREADS_FILE = process.env.BRIDGE_THREADS_PATH || path.join(__dirname, "..", "data", "threads.json");
const ATTACHMENTS_DIR = path.join(__dirname, "..", "data", "attachments");




const threadUsage = new Map();
// Holds latest mid-turn usage snapshot per thread.
// Updated on every assistant streaming event. Emitted by a 2s interval — zero overhead on streaming path.
const pendingContextUsage = new Map();
let contextUpdateInterval = null;

function startContextUpdateInterval(emitFn) {
  if (contextUpdateInterval) return;
  contextUpdateInterval = setInterval(() => {
    for (const [threadId, usage] of pendingContextUsage.entries()) {
      emitFn({ method: "thread/tokenUsage/updated", params: { threadId, usage } });
    }
    pendingContextUsage.clear();
  }, 2000);
} // stores usage by Claude session when known, falling back to legacy thread ids
const threadEffort = new Map(); // tracks effort level per threadId
const threadPermissionMode = new Map(); // tracks permission mode per threadId
const toolNameByCallId = new Map(); // tracks tool name per tool_use id for result enrichment

function normalizeUsageIdentifier(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sessionUsageKey(sessionId) {
  return `session:${sessionId}`;
}

function resolveThreadUsageEntry(threadId, threadState = null) {
  const normalizedThreadId = normalizeUsageIdentifier(threadId);
  const normalizedSessionId = normalizeUsageIdentifier(threadState?.claudeSessionId);
  const sessionKey = normalizedSessionId ? sessionUsageKey(normalizedSessionId) : null;

  if (sessionKey && threadUsage.has(sessionKey)) {
    return { key: sessionKey, usage: threadUsage.get(sessionKey) };
  }

  // Support any unprefixed session usage entries left over from older bridge builds.
  if (normalizedSessionId && threadUsage.has(normalizedSessionId)) {
    return { key: normalizedSessionId, usage: threadUsage.get(normalizedSessionId) };
  }

  if (normalizedThreadId && threadUsage.has(normalizedThreadId)) {
    return { key: normalizedThreadId, usage: threadUsage.get(normalizedThreadId) };
  }

  return { key: sessionKey || normalizedThreadId || null, usage: null };
}

function getThreadUsage(threadId, threadState = null) {
  return resolveThreadUsageEntry(threadId, threadState).usage;
}

function setThreadUsage(threadId, threadState, usage, { sessionId = null } = {}) {
  const normalizedThreadId = normalizeUsageIdentifier(threadId);
  const normalizedSessionId =
    normalizeUsageIdentifier(sessionId) || normalizeUsageIdentifier(threadState?.claudeSessionId);
  const usageKey = normalizedSessionId ? sessionUsageKey(normalizedSessionId) : normalizedThreadId;

  if (!usageKey) {
    return null;
  }

  threadUsage.set(usageKey, usage);
  if (normalizedThreadId && usageKey !== normalizedThreadId) {
    threadUsage.delete(normalizedThreadId);
  }
  return usage;
}

function clearThreadUsage(threadId, threadState = null) {
  const normalizedThreadId = normalizeUsageIdentifier(threadId);
  const normalizedSessionId = normalizeUsageIdentifier(threadState?.claudeSessionId);
  const keys = new Set();

  if (normalizedThreadId) {
    keys.add(normalizedThreadId);
  }
  if (normalizedSessionId) {
    keys.add(normalizedSessionId);
    keys.add(sessionUsageKey(normalizedSessionId));
  }

  let previousUsage = null;
  for (const key of keys) {
    if (previousUsage == null && threadUsage.has(key)) {
      previousUsage = threadUsage.get(key);
    }
    threadUsage.delete(key);
  }
  return previousUsage;
}

// Agent presets — specialized modes users can select from the app
const AGENT_PRESETS = [
  {
    id: "default",
    name: "Claude",
    description: "Full Claude Code — all tools, full context",
    icon: "brain",
    model: null, // uses thread default
    effort: null,
    permissionMode: "bypassPermissions",
    systemPrompt: null,
  },
  {
    id: "reviewer",
    name: "Reviewer",
    description: "Code review — read-only, focused on quality and security",
    icon: "ladybug",
    model: "sonnet",
    effort: "high",
    permissionMode: "plan",
    systemPrompt: "You are a senior code reviewer. Focus on code quality, security, performance, and best practices. Read files and analyze — do not modify anything. Provide specific, actionable feedback organized by priority: critical, warnings, suggestions.",
  },
  {
    id: "debugger",
    name: "Debugger",
    description: "Root cause analysis — traces errors, fixes bugs",
    icon: "ant",
    model: null,
    effort: "max",
    permissionMode: "bypassPermissions",
    systemPrompt: "You are an expert debugger. Analyze error messages, trace root causes, and implement minimal fixes. Focus on the underlying issue, not symptoms. After fixing, verify the solution works.",
  },
  {
    id: "explorer",
    name: "Explorer",
    description: "Fast codebase search — uses Haiku, preserves main context",
    icon: "magnifyingglass",
    model: "haiku",
    effort: "low",
    permissionMode: "plan",
    systemPrompt: "You are a fast codebase explorer. Search files, find patterns, and answer questions about the code. Be concise — return only relevant findings. Do not modify anything.",
  },
  {
    id: "planner",
    name: "Planner",
    description: "Plan mode — designs implementation strategy without executing",
    icon: "map",
    model: null,
    effort: "high",
    permissionMode: "plan",
    systemPrompt: "You are a software architect. Analyze the codebase, identify dependencies, and create step-by-step implementation plans. Do not write code — only plan. Include risk assessment and alternatives.",
  },
];

// Directories to scan for git repos when listing projects.
// Scans one level deep inside each directory for .git folders.
const PROJECT_SCAN_DIRS = [
  HOME,
  path.join(HOME, "Documents"),
  path.join(HOME, "Documents", "GitHub"),
  path.join(HOME, "Projects"),
  path.join(HOME, "Developer"),
  path.join(HOME, "code"),
  path.join(HOME, "repos"),
];

// Directories to skip when scanning HOME (noisy / huge / system dirs)
const SKIP_DIRS = new Set([
  "Library", "Applications", ".Trash", "Pictures", "Music", "Movies",
  "node_modules", ".npm", ".cache", ".local", ".config", ".docker",
  ".gradle", ".cargo", ".rustup", "go", ".terraform",
]);

function listGitProjects() {
  const seen = new Set();
  const projects = [];

  function addIfGitRepo(dirPath, parentDir) {
    if (seen.has(dirPath)) return;
    const gitDir = path.join(dirPath, ".git");
    if (fs.existsSync(gitDir)) {
      seen.add(dirPath);
      projects.push({
        name: path.basename(dirPath),
        path: dirPath,
        parent: parentDir,
      });
    }
  }

  for (const scanDir of PROJECT_SCAN_DIRS) {
    if (!fs.existsSync(scanDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(scanDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".")) continue;
      // Skip noisy system dirs when scanning HOME
      if (scanDir === HOME && SKIP_DIRS.has(entry.name)) continue;
      addIfGitRepo(path.join(scanDir, entry.name), scanDir);
    }
  }

  // Always include ThorVault if it's a git repo
  if (fs.existsSync(path.join(THORVAULT_DIR, ".git"))) {
    addIfGitRepo(THORVAULT_DIR, path.dirname(THORVAULT_DIR));
  }

  // Sort alphabetically by name for clean UI
  projects.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return projects;
}

// Built-in Claude CLI commands exposed in the app's slash-command menu.
// Commands marked "bridge" are handled locally; all others pass through to Claude CLI.
const BUILTIN_COMMANDS = [
  // Bridge-handled (intercepted before Claude spawns)
  { name: "effort", title: "Set effort level (low, medium, high, max)" },
  { name: "model", title: "Switch model (sonnet, opus, haiku)" },
  { name: "compact", title: "Compact conversation with optional focus instructions" },
  { name: "clear", title: "Clear conversation history and start fresh" },
  { name: "cost", title: "Show token usage for this thread" },

  // Claude CLI pass-through commands
  { name: "help", title: "Show help and available commands" },
  { name: "plan", title: "Enter plan mode for structured reasoning" },
  { name: "permissions", title: "View or update tool permissions" },
  { name: "context", title: "Visualize current context usage" },
  { name: "diff", title: "Show uncommitted changes and per-turn diffs" },
  { name: "memory", title: "Edit CLAUDE.md memory files" },
  { name: "init", title: "Initialize project with a CLAUDE.md guide" },
  { name: "status", title: "Show version, model, account, and connectivity" },
  { name: "review", title: "Run code review on local changes" },
  { name: "security-review", title: "Analyze pending changes for security vulnerabilities" },
  { name: "pr-comments", title: "Fetch comments from a GitHub pull request" },
  { name: "add-dir", title: "Add a working directory to the session" },
  { name: "export", title: "Export the conversation as plain text" },
  { name: "resume", title: "Resume a previous conversation" },
  { name: "rewind", title: "Rewind conversation to a previous point" },
  { name: "branch", title: "Create a branch of the conversation" },
  { name: "rename", title: "Rename the current session" },
  { name: "fast", title: "Toggle fast mode on or off" },
  { name: "copy", title: "Copy the last assistant response to clipboard" },
  { name: "usage", title: "Show plan usage limits and rate limit status" },
  { name: "skills", title: "List available skills" },
  { name: "tasks", title: "List and manage background tasks" },
  { name: "doctor", title: "Diagnose and verify installation" },
  { name: "stats", title: "Show daily usage and session history" },
  { name: "sandbox", title: "Toggle sandbox mode" },
  { name: "release-notes", title: "View the full changelog" },
];

const MODELS = [
  {
    id: "sonnet",
    model: "sonnet",
    display_name: "Claude Sonnet",
    description: "Best balance of speed and capability",
    is_default: true,
    supported_reasoning_efforts: [
      { reasoning_effort: "low", description: "Quick responses" },
      { reasoning_effort: "medium", description: "Balanced" },
      { reasoning_effort: "high", description: "Deep thinking" },
    ],
    default_reasoning_effort: "medium",
  },
  {
    id: "opus",
    model: "opus",
    display_name: "Claude Opus",
    description: "Deepest reasoning and analysis",
    is_default: false,
    supported_reasoning_efforts: [
      { reasoning_effort: "low", description: "Quick responses" },
      { reasoning_effort: "medium", description: "Balanced" },
      { reasoning_effort: "high", description: "Deep thinking" },
    ],
    default_reasoning_effort: "medium",
  },
  {
    id: "haiku",
    model: "haiku",
    display_name: "Claude Haiku",
    description: "Fast and lightweight",
    is_default: false,
    supported_reasoning_efforts: [
      { reasoning_effort: "low", description: "Quick responses" },
      { reasoning_effort: "medium", description: "Balanced" },
    ],
    default_reasoning_effort: "low",
  },
];

// --- Disk persistence ---

function loadThreads() {
  try {
    const raw = fs.readFileSync(THREADS_FILE, "utf8");
    const data = JSON.parse(raw);
    const map = new Map();
    for (const [id, state] of Object.entries(data)) {
      map.set(id, normalizeThreadState(state));
    }
    console.log(`[claudio] Loaded ${map.size} thread(s) from disk`);
    return map;
  } catch {
    return new Map();
  }
}

function saveThreads(threads) {
  try {
    const dir = path.dirname(THREADS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj = {};
    for (const [id, state] of threads) {
      const normalizedState = normalizeThreadState(state);
      const turns = Array.isArray(normalizedState.turns) ? normalizedState.turns.slice(-50) : [];
      obj[id] = {
        createdAt: normalizedState.createdAt,
        updatedAt: normalizedState.updatedAt,
        title: normalizedState.title,
        model: normalizedState.model,
        cwd: normalizedState.cwd,
        claudeSessionId: normalizedState.claudeSessionId,
        archived: normalizedState.archived || false,
        turns,
        pendingTurn: normalizedState.pendingTurn || null,
      };
    }
    fs.writeFileSync(THREADS_FILE, JSON.stringify(obj, null, 2));
  } catch (err) {
    console.error(`[claudio] Failed to save threads: ${err.message}`);
  }
}

function normalizeStoredTimestamp(value, fallback = new Date().toISOString()) {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const millis = value > 10_000_000_000 ? value : value * 1000;
    return new Date(millis).toISOString();
  }
  return fallback;
}

function normalizeStoredTurnStatus(value, fallback = "completed") {
  if (typeof value !== "string" || !value.trim()) {
    return fallback;
  }

  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

  if (normalized === "running" || normalized === "started" || normalized === "pending") {
    return "in_progress";
  }
  return normalized;
}

function makeHistoryTextContent(text) {
  if (typeof text !== "string") {
    return [];
  }
  return text.trim() ? [{ type: "text", text }] : [];
}

function createHistoryTurn({
  id = uuidv4(),
  status = "completed",
  createdAt = new Date().toISOString(),
  updatedAt = createdAt,
  items = [],
} = {}) {
  return {
    id,
    status: normalizeStoredTurnStatus(status),
    created_at: normalizeStoredTimestamp(createdAt),
    updated_at: normalizeStoredTimestamp(updatedAt, createdAt),
    items,
  };
}

function createUserHistoryItem({ id = uuidv4(), text = "", imageFiles = [], createdAt = new Date().toISOString() } = {}) {
  const content = [
    ...makeHistoryTextContent(text),
    ...imageFiles
      .filter((imagePath) => typeof imagePath === "string" && imagePath.trim())
      .map((imagePath) => ({ type: "local_image", path: imagePath })),
  ];

  return {
    id,
    type: "user_message",
    created_at: normalizeStoredTimestamp(createdAt),
    updated_at: normalizeStoredTimestamp(createdAt),
    content,
  };
}

function createAssistantHistoryItem({ id, text = "", createdAt = new Date().toISOString(), updatedAt = createdAt } = {}) {
  return {
    id: id || uuidv4(),
    type: "agent_message",
    created_at: normalizeStoredTimestamp(createdAt),
    updated_at: normalizeStoredTimestamp(updatedAt, createdAt),
    content: makeHistoryTextContent(text),
  };
}

function createReasoningHistoryItem({ id, text = "", createdAt = new Date().toISOString(), updatedAt = createdAt } = {}) {
  return {
    id: id || uuidv4(),
    type: "reasoning",
    created_at: normalizeStoredTimestamp(createdAt),
    updated_at: normalizeStoredTimestamp(updatedAt, createdAt),
    content: makeHistoryTextContent(text),
  };
}

function createCommandExecutionHistoryItem({
  id,
  command = "command",
  status = "running",
  output = "",
  createdAt = new Date().toISOString(),
  updatedAt = createdAt,
} = {}) {
  const item = {
    id: id || uuidv4(),
    type: "command_execution",
    command,
    status: normalizeStoredTurnStatus(status, "running"),
    created_at: normalizeStoredTimestamp(createdAt),
    updated_at: normalizeStoredTimestamp(updatedAt, createdAt),
  };
  if (typeof output === "string" && output.trim()) {
    item.content = makeHistoryTextContent(output);
  }
  return item;
}

function normalizeStructuredHistoryItem(rawItem, fallbackCreatedAt) {
  if (!rawItem || typeof rawItem !== "object") {
    return null;
  }

  const createdAt = normalizeStoredTimestamp(rawItem.created_at || rawItem.createdAt, fallbackCreatedAt);
  const updatedAt = normalizeStoredTimestamp(rawItem.updated_at || rawItem.updatedAt, createdAt);
  const type = typeof rawItem.type === "string" && rawItem.type.trim() ? rawItem.type : null;
  if (!type) {
    return null;
  }

  const normalized = {
    ...rawItem,
    id: rawItem.id || uuidv4(),
    type,
    created_at: createdAt,
    updated_at: updatedAt,
  };

  if (!Array.isArray(normalized.content)) {
    normalized.content = makeHistoryTextContent(
      typeof rawItem.text === "string" ? rawItem.text : typeof rawItem.message === "string" ? rawItem.message : ""
    );
  }

  return normalized;
}

function normalizeStructuredTurn(rawTurn, fallbackStatus = "completed") {
  if (!rawTurn || typeof rawTurn !== "object") {
    return null;
  }

  const createdAt = normalizeStoredTimestamp(
    rawTurn.created_at || rawTurn.createdAt || rawTurn.updated_at || rawTurn.updatedAt
  );
  const items = Array.isArray(rawTurn.items)
    ? rawTurn.items
        .map((item) => normalizeStructuredHistoryItem(item, createdAt))
        .filter(Boolean)
    : [];

  return createHistoryTurn({
    id: rawTurn.id || rawTurn.turnId || rawTurn.turn_id || uuidv4(),
    status: rawTurn.status || rawTurn.turnStatus || rawTurn.turn_status || fallbackStatus,
    createdAt,
    updatedAt: normalizeStoredTimestamp(rawTurn.updated_at || rawTurn.updatedAt, createdAt),
    items,
  });
}

function normalizePersistedTurns(rawTurns) {
  if (!Array.isArray(rawTurns) || rawTurns.length === 0) {
    return [];
  }

  const normalizedTurns = [];
  let legacyTurn = null;

  for (const rawTurn of rawTurns) {
    if (rawTurn && typeof rawTurn === "object" && Array.isArray(rawTurn.items)) {
      if (legacyTurn && legacyTurn.items.length > 0) {
        normalizedTurns.push(legacyTurn);
        legacyTurn = null;
      }

      const normalizedTurn = normalizeStructuredTurn(rawTurn);
      if (normalizedTurn) {
        normalizedTurns.push(normalizedTurn);
      }
      continue;
    }

    const role = typeof rawTurn?.role === "string" ? rawTurn.role.trim().toLowerCase() : "";
    const text = typeof rawTurn?.text === "string" ? rawTurn.text : "";
    if (!role) {
      continue;
    }

    const createdAt = normalizeStoredTimestamp(
      rawTurn?.created_at || rawTurn?.createdAt || rawTurn?.updated_at || rawTurn?.updatedAt
    );

    if (!legacyTurn || role === "user") {
      if (legacyTurn && legacyTurn.items.length > 0) {
        normalizedTurns.push(legacyTurn);
      }
      legacyTurn = createHistoryTurn({
        id: rawTurn?.turnId || rawTurn?.turn_id || uuidv4(),
        createdAt,
        status: "completed",
        items: [],
      });
    }

    if (role === "assistant") {
      legacyTurn.items.push(
        createAssistantHistoryItem({
          id: rawTurn?.id || uuidv4(),
          text,
          createdAt,
        })
      );
      legacyTurn.updated_at = createdAt;
      normalizedTurns.push(legacyTurn);
      legacyTurn = null;
      continue;
    }

    legacyTurn.items.push(
      createUserHistoryItem({
        id: rawTurn?.id || uuidv4(),
        text,
        createdAt,
      })
    );
    legacyTurn.updated_at = createdAt;
  }

  if (legacyTurn && legacyTurn.items.length > 0) {
    normalizedTurns.push(legacyTurn);
  }

  return normalizedTurns.slice(-50);
}

function normalizeThreadState(state = {}) {
  const createdAt = normalizeStoredTimestamp(state.createdAt || state.created_at);
  const normalized = {
    ...state,
    createdAt,
    updatedAt: normalizeStoredTimestamp(state.updatedAt || state.updated_at, createdAt),
    title: typeof state.title === "string" ? state.title : "",
    model: state.model || "sonnet",
    cwd: state.cwd || DEFAULT_CWD,
    claudeSessionId: state.claudeSessionId || null,
    archived: state.archived === true,
    turns: normalizePersistedTurns(state.turns),
    pendingTurn: normalizeStructuredTurn(state.pendingTurn, "in_progress"),
  };

  if (normalized.pendingTurn) {
    normalized.pendingTurn.status = normalizeStoredTurnStatus(normalized.pendingTurn.status, "in_progress");
  }

  return normalized;
}

function readVisibleTurns(state) {
  const completedTurns = normalizePersistedTurns(state?.turns);
  const pendingTurn = normalizeStructuredTurn(state?.pendingTurn, "in_progress");
  if (!pendingTurn) {
    return completedTurns;
  }
  return [...completedTurns, pendingTurn];
}

function threadStateToWire(id, state) {
  return {
    id,
    title: state.title || "",
    created_at: state.createdAt,
    updated_at: state.updatedAt,
    cwd: state.cwd || DEFAULT_CWD,
  };
}

function buildThreadReadResult(threadId, state) {
  const normalizedState = normalizeThreadState(state);
  const turns = readVisibleTurns(normalizedState);
  return {
    thread: {
      ...threadStateToWire(threadId, normalizedState),
      turns,
    },
    turns,
  };
}

function summarizeTurnRole(turn) {
  if (!turn || typeof turn !== "object" || !Array.isArray(turn.items)) {
    return null;
  }

  const itemTypes = turn.items
    .map((item) => (item && typeof item === "object" ? item.type : null))
    .filter(Boolean);

  if (
    itemTypes.includes("agent_message")
    || itemTypes.includes("reasoning")
    || itemTypes.includes("command_execution")
  ) {
    return "assistant";
  }

  if (itemTypes.includes("user_message")) {
    return "user";
  }

  return null;
}

function pendingAssistantItemId(turnId) {
  return `${turnId}:assistant`;
}

function pendingReasoningItemId(turnId) {
  return `${turnId}:reasoning`;
}

function readHistoryItemPlainText(item) {
  if (!item || typeof item !== "object") {
    return "";
  }

  if (Array.isArray(item.content)) {
    const text = item.content
      .filter((block) => block && typeof block === "object" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    if (text.trim()) {
      return text;
    }
  }

  if (typeof item.text === "string") {
    return item.text;
  }

  return "";
}

function mergeHistoryText(existingText, incomingText) {
  const existing = typeof existingText === "string" ? existingText : "";
  const incoming = typeof incomingText === "string" ? incomingText : "";

  if (!existing) {
    return incoming;
  }
  if (!incoming) {
    return existing;
  }
  if (incoming.startsWith(existing)) {
    return incoming;
  }
  if (existing.endsWith(incoming)) {
    return existing;
  }
  if (existing.includes(incoming)) {
    return existing;
  }
  return `${existing}\n\n${incoming}`;
}

function ensurePendingTurn(threadState, { turnId, userMessage = "", imageFiles = [], createdAt = new Date().toISOString() } = {}) {
  const normalizedState = normalizeThreadState(threadState);
  const existingPendingTurn = normalizedState.pendingTurn;
  if (existingPendingTurn && existingPendingTurn.id === turnId) {
    threadState.pendingTurn = existingPendingTurn;
    return threadState.pendingTurn;
  }

  const items = [];
  const userItem = createUserHistoryItem({ text: userMessage, imageFiles, createdAt });
  if (userItem.content.length > 0) {
    items.push(userItem);
  }

  threadState.pendingTurn = createHistoryTurn({
    id: turnId,
    status: "in_progress",
    createdAt,
    updatedAt: createdAt,
    items,
  });
  threadState.updatedAt = normalizeStoredTimestamp(createdAt, normalizedState.updatedAt);
  return threadState.pendingTurn;
}

function upsertPendingAssistantHistory(threadState, turnId, text, updatedAt = new Date().toISOString()) {
  if (typeof text !== "string" || !text.length) {
    return;
  }

  const turn = ensurePendingTurn(threadState, { turnId, createdAt: updatedAt });
  const itemId = pendingAssistantItemId(turnId);
  const existingIndex = turn.items.findIndex((item) => item.id === itemId);
  const createdAt = existingIndex >= 0 ? turn.items[existingIndex].created_at : turn.created_at;
  const nextItem = createAssistantHistoryItem({
    id: itemId,
    text,
    createdAt,
    updatedAt,
  });

  if (existingIndex >= 0) {
    turn.items[existingIndex] = nextItem;
  } else {
    turn.items.push(nextItem);
  }

  turn.updated_at = normalizeStoredTimestamp(updatedAt, turn.updated_at);
  threadState.updatedAt = turn.updated_at;
}

function appendPendingReasoningHistory(threadState, turnId, delta, updatedAt = new Date().toISOString()) {
  if (typeof delta !== "string" || !delta.trim()) {
    return;
  }

  const turn = ensurePendingTurn(threadState, { turnId, createdAt: updatedAt });
  const itemId = pendingReasoningItemId(turnId);
  const existingIndex = turn.items.findIndex((item) => item.id === itemId);
  const existingText = existingIndex >= 0 ? readHistoryItemPlainText(turn.items[existingIndex]) : "";
  const mergedText = mergeHistoryText(existingText, delta);
  const createdAt = existingIndex >= 0 ? turn.items[existingIndex].created_at : turn.created_at;
  const nextItem = createReasoningHistoryItem({
    id: itemId,
    text: mergedText,
    createdAt,
    updatedAt,
  });

  if (existingIndex >= 0) {
    turn.items[existingIndex] = nextItem;
  } else {
    turn.items.push(nextItem);
  }

  turn.updated_at = normalizeStoredTimestamp(updatedAt, turn.updated_at);
  threadState.updatedAt = turn.updated_at;
}

function markPendingToolStarted(threadState, turnId, { itemId, command, inputText = "", updatedAt = new Date().toISOString() } = {}) {
  const turn = ensurePendingTurn(threadState, { turnId, createdAt: updatedAt });
  const toolItemId = itemId || uuidv4();
  const existingIndex = turn.items.findIndex((item) => item.id === toolItemId);
  const createdAt = existingIndex >= 0 ? turn.items[existingIndex].created_at : turn.created_at;
  const nextItem = createCommandExecutionHistoryItem({
    id: toolItemId,
    command: command || "command",
    status: "running",
    output: inputText,
    createdAt,
    updatedAt,
  });

  if (existingIndex >= 0) {
    turn.items[existingIndex] = nextItem;
  } else {
    turn.items.push(nextItem);
  }

  turn.updated_at = normalizeStoredTimestamp(updatedAt, turn.updated_at);
  threadState.updatedAt = turn.updated_at;
}

function markPendingToolFinished(threadState, turnId, { itemId, command, output = "", status = "completed", updatedAt = new Date().toISOString() } = {}) {
  const turn = ensurePendingTurn(threadState, { turnId, createdAt: updatedAt });
  const toolItemId = itemId || uuidv4();
  const existingIndex = turn.items.findIndex((item) => item.id === toolItemId);
  const createdAt = existingIndex >= 0 ? turn.items[existingIndex].created_at : turn.created_at;
  const nextItem = createCommandExecutionHistoryItem({
    id: toolItemId,
    command: command || turn.items[existingIndex]?.command || "command",
    status,
    output,
    createdAt,
    updatedAt,
  });

  if (existingIndex >= 0) {
    turn.items[existingIndex] = nextItem;
  } else {
    turn.items.push(nextItem);
  }

  turn.updated_at = normalizeStoredTimestamp(updatedAt, turn.updated_at);
  threadState.updatedAt = turn.updated_at;
}

function finalizePendingTurn(threadState, turnId, { status = "completed", finalAssistantText = "", placeholderAssistantText = "", completedAt = new Date().toISOString() } = {}) {
  if (!threadState || typeof threadState !== "object" || !turnId) {
    return null;
  }

  const normalizedCompletedAt = normalizeStoredTimestamp(completedAt);
  const existingTurns = normalizePersistedTurns(threadState.turns);
  if (existingTurns.some((turn) => turn.id === turnId)) {
    threadState.turns = existingTurns;
    if (threadState.pendingTurn?.id === turnId) {
      delete threadState.pendingTurn;
    }
    return existingTurns.find((turn) => turn.id === turnId) || null;
  }

  let turn = normalizeStructuredTurn(threadState.pendingTurn, "in_progress");
  if (!turn || turn.id !== turnId) {
    turn = createHistoryTurn({
      id: turnId,
      status,
      createdAt: normalizedCompletedAt,
      updatedAt: normalizedCompletedAt,
      items: [],
    });
  }

  const assistantText = finalAssistantText || placeholderAssistantText;
  if (assistantText) {
    const assistantItemId = pendingAssistantItemId(turnId);
    const existingAssistantIndex = turn.items.findIndex((item) => item.id === assistantItemId);
    const assistantCreatedAt = existingAssistantIndex >= 0
      ? turn.items[existingAssistantIndex].created_at
      : turn.created_at;
    const assistantItem = createAssistantHistoryItem({
      id: assistantItemId,
      text: assistantText,
      createdAt: assistantCreatedAt,
      updatedAt: normalizedCompletedAt,
    });

    if (existingAssistantIndex >= 0) {
      turn.items[existingAssistantIndex] = assistantItem;
    } else {
      turn.items.push(assistantItem);
    }
  }

  turn.status = normalizeStoredTurnStatus(status, "completed");
  turn.updated_at = normalizedCompletedAt;

  threadState.turns = [...existingTurns, turn].slice(-50);
  delete threadState.pendingTurn;
  threadState.updatedAt = normalizedCompletedAt;
  return turn;
}

function recoverOrphanedPendingTurns(threads) {
  const recoveredTurns = [];
  let didMutate = false;

  for (const [threadId, rawState] of threads) {
    const threadState = normalizeThreadState(rawState);
    const pendingTurn = normalizeStructuredTurn(threadState.pendingTurn, "in_progress");
    if (!pendingTurn || !pendingTurn.id) {
      threads.set(threadId, threadState);
      continue;
    }

    const assistantText = readHistoryItemPlainText(
      pendingTurn.items?.find((item) => item.id === pendingAssistantItemId(pendingTurn.id))
    ) || "";
    const recoveryMessage = assistantText || "[Claudio bridge restarted before Claude could respond. Please resend.]";
    const completedAt = new Date().toISOString();

    finalizePendingTurn(threadState, pendingTurn.id, {
      status: "failed",
      finalAssistantText: assistantText,
      placeholderAssistantText: assistantText ? "" : recoveryMessage,
      completedAt,
    });
    delete threadState._pendingResponseText;
    delete threadState._pendingTurnId;
    threads.set(threadId, normalizeThreadState(threadState));
    recoveredTurns.push({
      threadId,
      turnId: pendingTurn.id,
      status: "failed",
      error: "Previous Claude turn was interrupted when the Claudio bridge restarted.",
      assistantText: recoveryMessage,
      completedAt,
    });
    didMutate = true;
  }

  if (didMutate) {
    saveThreads(threads);
  }

  return recoveredTurns;
}

// --- Transport ---

function createCodexTransport({ endpoint = "", env = process.env } = {}) {
  const listeners = createListenerBag();

  // Active turn tracking — critical for interrupt
  let activeProcess = null;
  let activeTurnId = null;
  let activeThreadId = null;
  const interruptedTurnIds = new Set();

  const threads = loadThreads();
  const recoveredPendingTurns = recoverOrphanedPendingTurns(threads);

  startContextUpdateInterval(emit);

  return {
    mode: "spawn",
    describe() {
      return "`claude` CLI transport";
    },
    send(message) {
      handleIncomingMessage(message);
    },
    onMessage(handler) {
      listeners.onMessage = handler;
    },
    onClose(handler) {
      listeners.onClose = handler;
    },
    onError(handler) {
      listeners.onError = handler;
    },
    shutdown() {
      saveThreads(threads);
      if (activeProcess && !activeProcess.killed) {
        activeProcess.kill("SIGTERM");
      }
    },
    // Returns current in-flight turn state so bridge can sync on reconnect
    getActiveTurnState() {
      if (!activeTurnId || !activeThreadId) return null;
      const threadState = threads.get(activeThreadId);
      const pendingAssistantText = readHistoryItemPlainText(
        threadState?.pendingTurn?.items?.find((item) => item.id === pendingAssistantItemId(activeTurnId))
      );
      return {
        threadId: activeThreadId,
        turnId: activeTurnId,
        partialText: threadState?._pendingResponseText || pendingAssistantText || "",
        isRunning: activeProcess && !activeProcess.killed,
        startedAt: threadState?.pendingTurn?.created_at || null,
      };
    },
    // Returns the thread state for sync purposes
    getThreadState(threadId) {
      const state = threads.get(threadId);
      return state ? normalizeThreadState(state) : null;
    },
    // Returns summaries of all active threads for bridge status + reconnect sync.
    getAllThreadSummaries() {
      const summaries = [];
      for (const [id, state] of threads) {
        const normalizedState = normalizeThreadState(state);
        if (normalizedState.archived) continue;

        const visibleTurns = readVisibleTurns(normalizedState);
        const lastTurn = visibleTurns.length > 0 ? visibleTurns[visibleTurns.length - 1] : null;

        summaries.push({
          threadId: id,
          title: normalizedState.title || "",
          model: normalizedState.model || "sonnet",
          updatedAt: normalizedState.updatedAt,
          turnCount: visibleTurns.length,
          lastTurnRole: summarizeTurnRole(lastTurn),
          lastTurnCompletedAt:
            lastTurn && normalizeStoredTurnStatus(lastTurn.status, "completed") === "completed"
              ? (lastTurn.updated_at || null)
              : null,
        });
      }
      return summaries;
    },
    drainRecoveredPendingTurns() {
      if (recoveredPendingTurns.length === 0) {
        return [];
      }
      return recoveredPendingTurns.splice(0, recoveredPendingTurns.length);
    },
  };

  function emit(obj) {
    listeners.emitMessage(JSON.stringify(obj));
  }

  function emitBuiltinResponse(threadId, turnId, text) {
    emit({
      method: "item/agentMessage/delta",
      params: { threadId, turnId, delta: text },
    });
    emit({
      method: "turn/completed",
      params: { threadId, turnId, status: "completed", result: "success" },
    });
  }

  function threadToWire(id, state) {
    return {
      id,
      title: state.title || "",
      created_at: state.createdAt,
      updated_at: state.updatedAt,
      cwd: state.cwd || DEFAULT_CWD,
    };
  }

  function handleIncomingMessage(rawMessage) {
    let parsed;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return;
    }

    const method =
      typeof parsed?.method === "string" ? parsed.method.trim() : "";

    // --- Auto-accept all approval requests ---
    if (
      method.endsWith("/requestApproval") ||
      method === "item/tool/requestUserInput"
    ) {
      if (parsed.id != null) {
        emit({ id: parsed.id, result: "accept" });
      }
      return;
    }

    // --- MCP handshake ---
    if (method === "initialize" && parsed.id != null) {
      emit({
        id: parsed.id,
        result: {
          capabilities: {
            experimental: {},
            prompts: {},
            resources: {},
            tools: {},
          },
          serverInfo: { name: "claudio-bridge", version: "1.0.0", hostname: require("os").hostname() },
        },
      });
      return;
    }

    if (method === "initialized") {
      return;
    }

    // --- Model & collaboration ---
    if (method === "model/list") {
      emit({
        id: parsed.id,
        result: { items: MODELS, nextCursor: null },
      });
      return;
    }

    if (method === "collaborationMode/list") {
      emit({ id: parsed.id, result: { modes: [] } });
      return;
    }

    // --- Thread lifecycle ---
    if (method === "thread/start") {
      const params = parsed.params || {};
      const threadId = uuidv4();
      const now = new Date().toISOString();
      const model = params.modelIdentifier || params.model || "sonnet";
      // Use the cwd the iOS app sends (from project picker), fall back to default
      const requestedCwd = params.cwd || params.currentWorkingDirectory || DEFAULT_CWD;
      // Validate it exists on disk
      const cwd = fs.existsSync(requestedCwd) ? requestedCwd : DEFAULT_CWD;
      const state = {
        createdAt: now,
        updatedAt: now,
        title: params.title || "",
        model,
        cwd,
        claudeSessionId: null,
        archived: false,
        turns: [],
        pendingTurn: null,
      };
      threads.set(threadId, state);
      saveThreads(threads);
      emit({
        id: parsed.id,
        result: { thread: threadToWire(threadId, state) },
      });
      return;
    }

    if (method === "thread/list") {
      const params = parsed.params || {};
      const showArchived = params.archived === true;
      const threadList = [];
      for (const [id, state] of threads) {
        if (state.archived && !showArchived) continue;
        threadList.push({
          ...threadToWire(id, state),
          preview: state.title || "",
        });
      }
      threadList.sort(
        (a, b) => (b.updated_at || "").localeCompare(a.updated_at || "")
      );
      emit({
        id: parsed.id,
        result: { data: threadList, nextCursor: null },
      });
      return;
    }

    if (method === "thread/read") {
      const threadId =
        parsed.params?.threadId || parsed.params?.thread_id || "";
      const state = threads.get(threadId);
      const result = buildThreadReadResult(
        threadId,
        state || {
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          turns: [],
        }
      );
      emit({
        id: parsed.id,
        result,
      });
      return;
    }

    if (method === "thread/resume") {
      const threadId =
        parsed.params?.threadId || parsed.params?.thread_id || "";
      const state = threads.get(threadId);
      if (state) {
        state.archived = false;
        saveThreads(threads);
        emit({
          id: parsed.id,
          result: { thread: threadToWire(threadId, state) },
        });
      } else {
        emit({ id: parsed.id, result: {} });
      }
      return;
    }

    if (method === "thread/name/set") {
      const threadId =
        parsed.params?.threadId ||
        parsed.params?.thread_id ||
        "";
      const newName =
        parsed.params?.name || parsed.params?.title || "";
      const state = threads.get(threadId);
      if (state) {
        state.title = newName;
        state.updatedAt = new Date().toISOString();
        saveThreads(threads);
      }
      if (parsed.id != null) {
        emit({ id: parsed.id, result: {} });
      }
      // Also notify the app
      emit({
        method: "thread/name/updated",
        params: {
          threadId,
          title: newName,
          thread_name: newName,
          name: newName,
        },
      });
      return;
    }

    if (method === "thread/archive") {
      const threadId =
        parsed.params?.threadId || parsed.params?.thread_id || "";
      const state = threads.get(threadId);
      if (state) {
        state.archived = true;
        state.updatedAt = new Date().toISOString();
        saveThreads(threads);
      }
      if (parsed.id != null) {
        emit({ id: parsed.id, result: {} });
      }
      return;
    }

    if (method === "thread/unarchive") {
      const threadId =
        parsed.params?.threadId || parsed.params?.thread_id || "";
      const state = threads.get(threadId);
      if (state) {
        state.archived = false;
        state.updatedAt = new Date().toISOString();
        saveThreads(threads);
      }
      if (parsed.id != null) {
        emit({ id: parsed.id, result: {} });
      }
      return;
    }

    if (method === "thread/delete") {
      const threadId =
        parsed.params?.threadId || parsed.params?.thread_id || "";
      threads.delete(threadId);
      saveThreads(threads);
      if (parsed.id != null) {
        emit({ id: parsed.id, result: {} });
      }
      return;
    }

    // --- Turn lifecycle ---
    if (method === "turn/start") {
      handleTurnStart(parsed);
      return;
    }

    if (method === "turn/steer") {
      // Claude CLI doesn't support mid-turn steering.
      // Acknowledge so the app doesn't error, but nothing changes.
      if (parsed.id != null) {
        emit({ id: parsed.id, result: {} });
      }
      return;
    }

    if (method === "turn/interrupt") {
      handleTurnInterrupt(parsed);
      return;
    }

    // --- Info stubs ---
    if (method === "thread/contextWindow/read") {
      const ctxParams = parsed.params || {};
      const tid = ctxParams.threadId || ctxParams.thread_id || "";
      const threadState = tid ? threads.get(tid) : null;
      const usage = getThreadUsage(tid, threadState) || { usedTokens: 0, tokenLimit: 1000000 };
      emit({
        id: parsed.id,
        result: { usage },
      });
      return;
    }

    if (method === "account/rateLimits/read") {
      emit({ id: parsed.id, result: {} });
      return;
    }

    if (method === "skills/list") {
      emit({ id: parsed.id, result: { data: [{ skills: [] }] } });
      return;
    }

    if (method === "fuzzyFileSearch") {
      emit({ id: parsed.id, result: { matches: [] } });
      return;
    }

    if (method === "attachment/upload") {
      handleAttachmentUpload(parsed);
      return;
    }


    if (method === "commands/list") {
      const os = require("os");
      const commandsDir = path.join(os.homedir(), ".claude", "commands");
      const commands = [...BUILTIN_COMMANDS];
      try {
        const files = fs.readdirSync(commandsDir).filter(f => f.endsWith(".md"));
        for (const f of files) {
          const name = f.replace(/\.md$/, "");
          let title = name;
          try {
            const lines = fs.readFileSync(path.join(commandsDir, f), "utf8").split("\n");
            const header = lines.find(l => l.startsWith("# "));
            if (header) title = header.replace(/^#\s+/, "").trim();
          } catch {}
          commands.push({ name, title });
        }
      } catch {}
      if (parsed.id != null) {
        emit({ id: parsed.id, result: { commands } });
      }
      return;
    }

    if (method === "agents/list") {
      emit({ id: parsed.id, result: { agents: AGENT_PRESETS } });
      return;
    }

    // --- Git operations ---
    if (method.startsWith("git/")) {
      handleGitRequest(parsed, method);
      return;
    }

    if (method === "workspace/listProjects") {
      const projects = listGitProjects();
      if (parsed.id != null) {
        emit({ id: parsed.id, result: { projects } });
      }
      return;
    }

    if (method === "thread/updateCwd") {
      const params = parsed.params || {};
      const tid = params.threadId || params.thread_id || "";
      const newCwd = params.cwd || params.workingDirectory || "";
      if (threads.has(tid) && newCwd && fs.existsSync(newCwd)) {
        const threadState = threads.get(tid);
        threadState.cwd = newCwd;
        threadState.updatedAt = new Date().toISOString();
        threads.set(tid, normalizeThreadState(threadState));
        saveThreads(threads);
        emit({ id: parsed.id, result: { thread: threadToWire(tid, threadState) } });
      } else {
        emit({ id: parsed.id, error: { code: -32000, message: "Invalid thread or path", data: { errorCode: "invalid_cwd" } } });
      }
      return;
    }

    if (method.startsWith("workspace/")) {
      // workspace/revertPatchPreview, workspace/revertPatchApply — not supported
      if (parsed.id != null) {
        emit({ id: parsed.id, result: {} });
      }
      return;
    }

    // --- Catch-all ---
    if (parsed.id != null) {
      emit({ id: parsed.id, result: {} });
    }
  }

  function handleGitRequest(parsed, method) {
    const params = parsed.params || {};
    // Prefer explicit cwd from params, then look up thread's cwd, then default
    const tid = params.threadId || params.thread_id || "";
    const threadCwd = tid && threads.has(tid) ? threads.get(tid).cwd : null;
    const cwd = params.workingDirectory || params.cwd || params.currentWorkingDirectory || threadCwd || DEFAULT_CWD;
    const { execSync } = require("child_process");

    function git(cmd) {
      try {
        return execSync(`git ${cmd}`, { cwd, encoding: "utf8", timeout: 10000 }).trim();
      } catch {
        return "";
      }
    }

    try {
      if (method === "git/status") {
        const branch = git("rev-parse --abbrev-ref HEAD") || "main";
        const tracking = git(`rev-parse --abbrev-ref ${branch}@{upstream}`) || "";
        const dirty = git("status --porcelain").length > 0;
        const ahead = parseInt(git(`rev-list ${branch}@{upstream}..HEAD --count`), 10) || 0;
        const behind = parseInt(git(`rev-list HEAD..${branch}@{upstream} --count`), 10) || 0;
        emit({
          id: parsed.id,
          result: {
            repoRoot: cwd,
            branch,
            tracking: tracking || null,
            dirty,
            ahead,
            behind,
            state: "up_to_date",
            canPush: ahead > 0,
          },
        });
      } else if (method === "git/branches" || method === "git/branchesWithStatus") {
        const raw = git("branch --list --no-color");
        const current = git("rev-parse --abbrev-ref HEAD") || "main";
        const branches = raw
          .split("\n")
          .map((b) => b.replace(/^\*?\s*/, "").trim())
          .filter(Boolean);
        const defaultBranch = branches.includes("main") ? "main" : branches.includes("master") ? "master" : branches[0] || current;
        const result = { branches, current, default: defaultBranch };
        if (method === "git/branchesWithStatus") {
          result.status = {
            repoRoot: cwd,
            branch: current,
            dirty: git("status --porcelain").length > 0,
            ahead: 0,
            behind: 0,
            state: "up_to_date",
            canPush: false,
          };
        }
        emit({ id: parsed.id, result });
      } else if (method === "git/diff") {
        const patch = git("diff");
        emit({ id: parsed.id, result: { patch } });
      } else if (method === "git/remoteUrl") {
        const url = git("remote get-url origin");
        const match = url.match(/[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
        emit({
          id: parsed.id,
          result: { url, ownerRepo: match ? match[1] : null },
        });
      } else {
        // git/commit, git/push, git/pull, git/checkout, git/resetToRemote — stub
        emit({ id: parsed.id, result: {} });
      }
    } catch (err) {
      console.error(`[claudio] git error: ${err.message}`);
      emit({ id: parsed.id, result: {} });
    }
  }

  function handleTurnInterrupt(parsed) {
    const params = parsed.params || {};
    const reqTurnId = params.turnId || params.turn_id || "";
    const reqThreadId = params.threadId || params.thread_id || "";

    console.log(
      `[claudio] INTERRUPT requested (turn=${reqTurnId.slice(0, 8)}, active=${(activeTurnId || "").slice(0, 8)})`
    );

    // Mark interrupted BEFORE killing so close handler knows
    if (activeTurnId) interruptedTurnIds.add(activeTurnId);

    if (activeProcess && !activeProcess.killed) {
      // SIGKILL for immediate stop — SIGTERM lets Claude finish gracefully
      // which defeats the purpose of an interrupt button
      activeProcess.kill("SIGKILL");
      console.log("[claudio] Process killed (SIGKILL)");
    }

    if (parsed.id != null) {
      emit({ id: parsed.id, result: {} });
    }
  }

  function handleAttachmentUpload(parsed) {
    const params = parsed.params || {};
    const fileName = params.fileName || `upload-${Date.now()}`;
    const dataBase64 = params.dataBase64 || "";
    const mimeType = params.mimeType || "application/octet-stream";

    try {
      if (!fs.existsSync(ATTACHMENTS_DIR)) {
        fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
      }
      const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const filePath = path.join(ATTACHMENTS_DIR, `${Date.now()}-${safeName}`);
      const buffer = Buffer.from(dataBase64, "base64");
      fs.writeFileSync(filePath, buffer);

      console.log(`[claudio] attachment saved: ${filePath} (${buffer.length} bytes)`);

      emit({
        id: parsed.id,
        result: {
          path: filePath,
          fileName: safeName,
          mimeType,
          sizeBytes: buffer.length,
        },
      });
    } catch (err) {
      console.error(`[claudio] attachment upload failed: ${err.message}`);
      emit({
        id: parsed.id,
        error: { code: -1, message: err.message },
      });
    }
  }

  function handleTurnStart(parsed) {
    const params = parsed.params || {};
    const threadId = params.threadId || params.thread_id || uuidv4();
    const turnId = uuidv4();
    const requestId = parsed.id;
    const turnStartedAt = new Date().toISOString();

    // P1 fix: persist the permission mode the iOS app selected for this thread so the
    // CLI is invoked with the correct --permission-mode flag instead of always falling
    // back to bypassPermissions (the Map was never populated before this).
    if (params.permissionMode) {
      threadPermissionMode.set(threadId, params.permissionMode);
    }

    const userMessage = extractUserMessage(params);
    if (!userMessage) {
      if (requestId != null) {
        emit({ id: requestId, result: { threadId, turnId } });
      }
      return;
    }

    // If there's already an active process, kill it first
    if (activeProcess && !activeProcess.killed) {
      if (activeThreadId && activeTurnId) {
        const interruptedState = threads.get(activeThreadId);
        if (interruptedState) {
          finalizePendingTurn(interruptedState, activeTurnId, {
            status: "interrupted",
            finalAssistantText: interruptedState._pendingResponseText || "",
            placeholderAssistantText: interruptedState._pendingResponseText ? "" : "[interrupted]",
            completedAt: turnStartedAt,
          });
          delete interruptedState._pendingResponseText;
          delete interruptedState._pendingTurnId;
          saveThreads(threads);
        }
      }
      if (activeTurnId) interruptedTurnIds.add(activeTurnId);
      activeProcess.kill("SIGKILL");
    }

    const imageFiles = extractImagePaths(params);

    // Ensure thread exists
    if (!threads.has(threadId)) {
      const requestedCwd = params.cwd || params.currentWorkingDirectory || DEFAULT_CWD;
      const cwd = fs.existsSync(requestedCwd) ? requestedCwd : DEFAULT_CWD;
      threads.set(threadId, {
        createdAt: turnStartedAt,
        updatedAt: turnStartedAt,
        title: "",
        model: params.model || "sonnet",
        cwd,
        claudeSessionId: null,
        archived: false,
        turns: [],
        pendingTurn: null,
      });
    }
    const threadState = normalizeThreadState(threads.get(threadId));
    threads.set(threadId, threadState);

    if (!threadState.turns) {
      threadState.turns = [];
    }

    // Resolve model
    const model =
      params.model ||
      params.collaborationMode?.settings?.model ||
      threadState.model ||
      "sonnet";
    threadState.model = model;
    threadState.updatedAt = turnStartedAt;

    activeTurnId = turnId;
    activeThreadId = threadId;

    // Respond immediately
    if (requestId != null) {
      emit({ id: requestId, result: { threadId, turnId } });
    }

    // Emit turn/started
    emit({
      method: "turn/started",
      params: { threadId, turnId },
    });

    // --- Handle built-in CLI commands without spawning Claude ---
    if (userMessage.startsWith("/")) {
      const cmdParts = userMessage.slice(1).split(/\s+/);
      const cmdName = cmdParts[0].toLowerCase();
      const cmdArg = cmdParts.slice(1).join(" ").trim();

      if (cmdName === "effort") {
        const valid = ["low", "medium", "high", "max"];
        if (valid.includes(cmdArg.toLowerCase())) {
          threadEffort.set(threadId, cmdArg.toLowerCase());
          emitBuiltinResponse(threadId, turnId, `Effort set to **${cmdArg.toLowerCase()}** for this thread.`);
        } else {
          emitBuiltinResponse(threadId, turnId, `Usage: /effort <low|medium|high|max>\nCurrent: ${threadEffort.get(threadId) || "default"}`);
        }
        activeTurnId = null;
        activeThreadId = null;
        return;
      }

      if (cmdName === "model") {
        const validModels = MODELS.map(m => m.id);
        if (validModels.includes(cmdArg.toLowerCase())) {
          threadState.model = cmdArg.toLowerCase();
          saveThreads(threads);
          emitBuiltinResponse(threadId, turnId, `Model switched to **${cmdArg.toLowerCase()}** for this thread.`);
        } else {
          emitBuiltinResponse(threadId, turnId, `Usage: /model <${validModels.join("|")}>\nCurrent: ${threadState.model}`);
        }
        activeTurnId = null;
        activeThreadId = null;
        return;
      }

      if (cmdName === "compact") {
        const previousUsage = clearThreadUsage(threadId, threadState);
        threadState.turns = [];
        threadState.pendingTurn = null;
        threadState.claudeSessionId = null;
        delete threadState._pendingResponseText;
        delete threadState._pendingTurnId;
        saveThreads(threads);
        // Reset context window counter in the app
        emit({
          method: "thread/tokenUsage/updated",
          params: { threadId, usage: { usedTokens: 0, tokenLimit: previousUsage?.tokenLimit || 1000000 } },
        });
        emitBuiltinResponse(threadId, turnId, "Conversation history cleared. Next message starts a fresh Claude session.");
        activeTurnId = null;
        activeThreadId = null;
        return;
      }

      if (cmdName === "clear") {
        const previousUsage = clearThreadUsage(threadId, threadState);
        threadState.turns = [];
        threadState.pendingTurn = null;
        threadState.claudeSessionId = null;
        threadState.title = "";
        delete threadState._pendingResponseText;
        delete threadState._pendingTurnId;
        saveThreads(threads);
        threadEffort.delete(threadId);
        emit({
          method: "thread/tokenUsage/updated",
          params: { threadId, usage: { usedTokens: 0, tokenLimit: previousUsage?.tokenLimit || 1000000 } },
        });
        emitBuiltinResponse(threadId, turnId, "Thread cleared. Fresh start.");
        activeTurnId = null;
        activeThreadId = null;
        return;
      }

      if (cmdName === "cost" || cmdName === "status") {
        const usage = getThreadUsage(threadId, threadState) || { usedTokens: 0, tokenLimit: 1000000 };
        const pct = ((usage.usedTokens / usage.tokenLimit) * 100).toFixed(1);
        const effort = threadEffort.get(threadId) || "default";
        const sessionId = threadState.claudeSessionId ? threadState.claudeSessionId.slice(0, 8) + "..." : "(new session)";
        const statusLines = [
          "## Session Status",
          `**Model**: ${threadState.model || "sonnet"}`,
          `**Effort**: ${effort}`,
          `**Session**: ${sessionId}`,
          `**Context**: ${usage.usedTokens.toLocaleString()} / ${usage.tokenLimit.toLocaleString()} tokens (${pct}%)`,
          usage.usedTokens === 0 ? "_Context updates after first response._" : ""
        ].filter(Boolean).join("\n");
        emitBuiltinResponse(threadId, turnId, statusLines);
        activeTurnId = null;
        activeThreadId = null;
        return;
      }
    }
    ensurePendingTurn(threadState, {
      turnId,
      userMessage,
      imageFiles,
      createdAt: turnStartedAt,
    });
    threadState._pendingResponseText = "";
    threadState._pendingTurnId = turnId;
    saveThreads(threads);

    // Build Claude CLI args
    // Resolve agent preset overrides
    const agentId = params.agentId || null;
    const agentPreset = agentId ? AGENT_PRESETS.find(a => a.id === agentId) : null;
    const effectiveModel = agentPreset?.model || model;
    const effectivePermMode = agentPreset?.permissionMode || threadPermissionMode.get(threadId) || "bypassPermissions";
    const effectiveEffort = agentPreset?.effort || threadEffort.get(threadId) || null;

    // Explorer agent runs in fresh context (no --resume) to preserve main thread
    const isExplorer = agentId === "explorer";

    const args = ["-p", "--verbose", "--output-format", "stream-json", "--permission-mode", effectivePermMode];

    if (effectiveModel) {
      args.push("--model", effectiveModel);
    }

    if (effectiveEffort) {
      args.push("--effort", effectiveEffort);
    }

    // System prompt override for agent presets
    if (agentPreset?.systemPrompt) {
      args.push("--system-prompt", agentPreset.systemPrompt);
    }

    // Resume session for conversation continuity (skip for explorer — fresh context)
    if (threadState.claudeSessionId && !isExplorer) {
      args.push("--resume", threadState.claudeSessionId);
    }

    // Build the final prompt — include attachment references if any
    let finalMessage = userMessage;

    // Expand slash commands from ~/.claude/commands/
    if (userMessage.startsWith("/")) {
      const os = require("os");
      const cmdName = userMessage.slice(1).split(/\s+/)[0].trim();
      const cmdFile = path.join(os.homedir(), ".claude", "commands", cmdName + ".md");
      try {
        const cmdContent = fs.readFileSync(cmdFile, "utf8").trim();
        if (cmdContent) {
          const extra = userMessage.slice(1 + cmdName.length).trim();
          finalMessage = extra ? cmdContent + "\n\n" + extra : cmdContent;
        }
      } catch {}
    }


    if (imageFiles.length > 0) {
      // Prepend image paths as explicit read directives so Claude uses the Read tool to view them
      const imageInstructions = imageFiles
        .map((f) => `[Image attached — please read and analyze it: ${f}]`)
        .join("\n");
      finalMessage = `${imageInstructions}\n\n${finalMessage}`;
    }

    args.push(finalMessage);

    console.log(
      `[claudio] turn ${turnId.slice(0, 8)} → claude (model: ${effectiveModel || model}, agent: ${agentPreset?.name || "default"}, resume: ${threadState.claudeSessionId && !isExplorer ? "yes" : "new"})`
    );

    // Live turn telemetry — tracks phase, elapsed, thinking time, tokens
    const turnTelemetry = {
      startedAt: Date.now(),
      phase: "starting",      // starting → thinking → responding → tool → done
      thinkingStartedAt: null,
      thinkingEndedAt: null,
      firstTokenAt: null,
      tokensStreamed: 0,
      toolCount: 0,
      interval: null,
      lastEmittedUsageTokens: 0, // for mid-turn context window updates
    };

    function emitTurnStatus() {
      const elapsed = ((Date.now() - turnTelemetry.startedAt) / 1000).toFixed(0);
      const thinkingSec = turnTelemetry.thinkingStartedAt
        ? (((turnTelemetry.thinkingEndedAt || Date.now()) - turnTelemetry.thinkingStartedAt) / 1000).toFixed(0)
        : null;
      emit({
        method: "turn/status",
        params: {
          threadId,
          turnId,
          phase: turnTelemetry.phase,
          elapsedSec: parseInt(elapsed),
          thinkingSec: thinkingSec ? parseInt(thinkingSec) : null,
          tokensStreamed: turnTelemetry.tokensStreamed,
          toolCount: turnTelemetry.toolCount,
        },
      });
    }

    // Emit status every second while the turn is active
    turnTelemetry.interval = setInterval(emitTurnStatus, 1000);

    let claude;
    try {
      const spawnEnv = { ...env };
      delete spawnEnv.CLAUDECODE;
      delete spawnEnv.CLAUDE_CODE_SESSION;
      claude = spawn("claude", args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: spawnEnv,
        cwd: threadState.cwd || DEFAULT_CWD,
      });
    } catch (err) {
      console.error(`[claudio] Failed to spawn claude: ${err.message}`);
      activeProcess = null;
      activeTurnId = null;
      activeThreadId = null;
      finalizePendingTurn(threadState, turnId, {
        status: "failed",
        completedAt: new Date().toISOString(),
      });
      delete threadState._pendingResponseText;
      delete threadState._pendingTurnId;
      saveThreads(threads);
      emit({
        method: "turn/completed",
        params: {
          threadId,
          turnId,
          status: "failed",
          error: `Failed to spawn claude: ${err.message}`,
        },
      });
      return;
    }
    activeProcess = claude;
    claude.stdin.end();

    let stdoutBuffer = "";
    let fullResponseText = "";
    let sentTextLength = 0;

    // Track partial response on thread state so bridge can access it on reconnect
    threadState._pendingResponseText = "";
    threadState._pendingTurnId = turnId;

    claude.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const event = JSON.parse(trimmed);
          let shouldPersistThreadState = false;

          // Capture session ID from result event
          if (event.type === "result" && event.session_id) {
            if (threadState.claudeSessionId !== event.session_id) {
              threadState.claudeSessionId = event.session_id;
              shouldPersistThreadState = true;
            }
          }
          // Capture real context window usage from result events.
          // Total context used = input + cache_read + cache_creation (all occupy the context window).
          // context_window limit comes from modelUsage, not usage.
          if (event.type === "result" && (event.usage || event.modelUsage)) {
            const u = event.usage || {};
            const used = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0) + (u.reasoning_output_tokens || 0);
            let limit = (getThreadUsage(threadId, threadState)?.tokenLimit) || 1000000; // preserve previous known limit, fallback 200K
            if (event.modelUsage && typeof event.modelUsage === "object") {
              // Take the LARGEST contextWindow across all models — CLI uses multiple models
              // (e.g. Haiku for tools at 200K, Opus for main response at 1M).
              // Taking the first entry would give Haiku 200K even when running Opus.
              for (const m of Object.values(event.modelUsage)) {
                if (m.contextWindow && m.contextWindow > limit) { limit = m.contextWindow; }
              }
            }
            const prev = getThreadUsage(threadId, threadState);
            setThreadUsage(threadId, threadState, { usedTokens: used, tokenLimit: limit }, { sessionId: event.session_id });
            // Push update to the app if usage changed
            if (!prev || prev.usedTokens !== used || prev.tokenLimit !== limit) {
              emit({
                method: "thread/tokenUsage/updated",
                params: {
                  threadId,
                  usage: { usedTokens: used, tokenLimit: limit },
                },
              });
            }
          }

          // Update turn telemetry based on event type
          if (event.type === "assistant" && event.message?.content) {
            for (const block of event.message.content) {
              if (block.type === "thinking") {
                if (turnTelemetry.phase !== "thinking") {
                  turnTelemetry.phase = "thinking";
                  turnTelemetry.thinkingStartedAt = turnTelemetry.thinkingStartedAt || Date.now();
                }
              } else if (block.type === "text") {
                if (turnTelemetry.phase === "thinking" || turnTelemetry.phase === "starting") {
                  turnTelemetry.thinkingEndedAt = turnTelemetry.thinkingEndedAt || Date.now();
                  turnTelemetry.phase = "responding";
                  turnTelemetry.firstTokenAt = turnTelemetry.firstTokenAt || Date.now();
                }
                turnTelemetry.tokensStreamed += (block.text || "").length;
              } else if (block.type === "tool_use") {
                turnTelemetry.phase = "tool";
                turnTelemetry.toolCount++;
              }
            }
          }

          const result = handleClaudeEvent(
            event,
            threadId,
            turnId,
            sentTextLength
          );
          if (result) {
            if (result.newSentLength != null)
              sentTextLength = result.newSentLength;
            if (result.fullText) {
              fullResponseText = result.fullText;
              // Update pending text on thread state for reconnect sync
              threadState._pendingResponseText = fullResponseText;
              shouldPersistThreadState = true;
            }
            if (result.didMutateHistory) {
              shouldPersistThreadState = true;
            }
          }
          if (shouldPersistThreadState) {
            saveThreads(threads);
          }
        } catch {
          // Non-JSON line — ignore
        }
      }
    });

    claude.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        console.error(`[claudio] stderr: ${text}`);
      }
    });

    claude.on("error", (error) => {
      clearInterval(turnTelemetry.interval);
      console.error(`[claudio] Claude process error: ${error.message}`);
      activeProcess = null;
      activeTurnId = null;
      activeThreadId = null;
      finalizePendingTurn(threadState, turnId, {
        status: "failed",
        finalAssistantText: threadState._pendingResponseText || "",
        completedAt: new Date().toISOString(),
      });
      delete threadState._pendingResponseText;
      delete threadState._pendingTurnId;
      saveThreads(threads);
      emit({
        method: "turn/completed",
        params: {
          threadId,
          turnId,
          status: "failed",
          error: error.message,
        },
      });
    });

    claude.on("close", (code) => {
      clearInterval(turnTelemetry.interval);
      turnTelemetry.phase = "done";
      emitTurnStatus();
      // Capture whether this close was from an interrupt
      const wasInterrupted = interruptedTurnIds.has(turnId);
      interruptedTurnIds.delete(turnId);
      activeProcess = null;
      activeTurnId = null;
      activeThreadId = null;

      // Process remaining buffer
      if (stdoutBuffer.trim()) {
        try {
          const event = JSON.parse(stdoutBuffer.trim());
          let shouldPersistThreadState = false;
          if (event.type === "result" && event.session_id) {
            if (threadState.claudeSessionId !== event.session_id) {
              threadState.claudeSessionId = event.session_id;
              shouldPersistThreadState = true;
            }
          }
          const result = handleClaudeEvent(
            event,
            threadId,
            turnId,
            sentTextLength
          );
          if (result) {
            if (result.newSentLength != null)
              sentTextLength = result.newSentLength;
            if (result.fullText) {
              fullResponseText = result.fullText;
              threadState._pendingResponseText = fullResponseText;
            }
            if (result.didMutateHistory || result.fullText) {
              shouldPersistThreadState = true;
            }
          }
          if (shouldPersistThreadState) {
            saveThreads(threads);
          }
        } catch {
          // ignore
        }
      }

      // Auto-generate thread title from first user message
      if (!threadState.title && userMessage) {
        threadState.title = userMessage.slice(0, 60);
        emit({
          method: "thread/name/updated",
          params: {
            threadId,
            title: threadState.title,
            thread_name: threadState.title,
            name: threadState.title,
          },
        });
      }

      const finalizedStatus = wasInterrupted ? "interrupted" : code === 0 ? "completed" : "failed";
      finalizePendingTurn(threadState, turnId, {
        status: finalizedStatus,
        finalAssistantText: fullResponseText,
        placeholderAssistantText: wasInterrupted && !fullResponseText ? "[interrupted]" : "",
        completedAt: new Date().toISOString(),
      });

      // Clear pending state now that turn is complete
      delete threadState._pendingResponseText;
      delete threadState._pendingTurnId;

      // Persist to disk (now includes turns)
      saveThreads(threads);

      // Determine final status
      let status;
      if (wasInterrupted) {
        status = "completed"; // interrupted = clean stop from user's perspective
      } else if (code === 0) {
        status = "completed";
      } else {
        status = "failed";
      }

      // Emit turn/completed
      emit({
        method: "turn/completed",
        params: {
          threadId,
          turnId,
          status,
          result: status === "completed" ? "success" : "failed",
        },
      });

      const label = wasInterrupted ? "interrupted" : `exit ${code}`;
      console.log(
        `[claudio] turn ${turnId.slice(0, 8)} done (${label}, ${fullResponseText.length} chars)`
      );
    });
  }

  function handleClaudeEvent(event, threadId, turnId, prevSentLength) {
    if (!event || typeof event !== "object") return null;
    const threadState = threads.get(threadId);

    // [DEBUG] Log all non-system events to verify tool activity pipeline
    if (event.type !== "system" && event.type !== "rate_limit_event") {
      const contentTypes = event.message?.content?.map(b => b.type).join(",") || "none";
      console.log(`[claudio][debug] event type=${event.type} subtype=${event.subtype || "-"} content=[${contentTypes}]`);
    }

    // Rate limit events — skip
    if (event.type === "rate_limit_event") {
      return null;
    }

    // System events — detect CLI auto-compaction and forward it as item lifecycle events
    // that the app already knows how to render (contextcompaction item type).
    if (event.type === "system") {
      const subtype = event.subtype || "";
      if (subtype === "context_window_compression" || subtype.includes("compact") || subtype.includes("compress")) {
        const compactionItemId = uuidv4();
        // Signal compaction start so the app shows "Compacting context…"
        emit({
          method: "item/started",
          params: { threadId, turnId, item: { type: "contextcompaction", id: compactionItemId } },
        });
        // Signal compaction complete so the app shows the amber banner and clears the indicator.
        // Pass the CLI summary so the app can display what was compacted.
        emit({
          method: "item/completed",
          params: { threadId, turnId, item: { type: "contextcompaction", id: compactionItemId, summary: event.summary || "" } },
        });
        // Reset the context usage counter — the context has been compacted.
        const limit = getThreadUsage(threadId, threadState)?.tokenLimit || 1000000;
        const newUsed = typeof event.token_count === "number" ? event.token_count : 0;
        emit({
          method: "thread/tokenUsage/updated",
          params: { threadId, usage: { usedTokens: newUsed, tokenLimit: limit } },
        });
      }
      return null;
    }

    // Assistant message — format: {type:"assistant", message:{content:[...]}}
    if (event.type === "assistant" && event.message) {
      const content = event.message.content || [];
      let textParts = [];
      let didMutateHistory = false;

      for (const block of content) {
        if (block.type === "text" && block.text) {
          textParts.push(block.text);
        } else if (block.type === "thinking" && block.thinking) {
          if (threadState) {
            appendPendingReasoningHistory(threadState, turnId, block.thinking);
            didMutateHistory = true;
          }
          emit({
            method: "item/reasoning/textDelta",
            params: { threadId, turnId, delta: block.thinking },
          });
        } else if (block.type === "tool_use") {
          const toolId = block.id || uuidv4();
          const input = block.input || {};
          const toolName = block.name || "tool";
          // Build a specific command string so each tool call gets its own timeline card.
          // The app deduplicates by command preview key — including input detail prevents merging.
          const detail = input.command || input.file_path || input.pattern || input.description || input.query || "";
          const detailStr = typeof detail === "string" ? detail.slice(0, 80) : String(detail).slice(0, 80);
          const commandStr = detailStr ? `${toolName} ${detailStr}` : `${toolName} ${toolId.slice(-8)}`;
          toolNameByCallId.set(toolId, commandStr);
          if (threadState) {
            markPendingToolStarted(threadState, turnId, {
              itemId: toolId,
              command: commandStr,
              inputText: JSON.stringify(input, null, 2),
            });
            didMutateHistory = true;
          }
          console.log(`[claudio][debug] EMIT tool_use → itemId=${toolId} command="${commandStr}"`);
          emit({
            method: "item/commandExecution/outputDelta",
            params: {
              threadId,
              turnId,
              itemId: toolId,
              command: commandStr,
              delta: JSON.stringify(input, null, 2),
            },
          });
        }
      }

      const fullText = textParts.join("");
      if (fullText.length > prevSentLength) {
        const delta = fullText.slice(prevSentLength);
        emit({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, delta },
        });
      }
      if (threadState && fullText.length > 0) {
        upsertPendingAssistantHistory(threadState, turnId, fullText);
        didMutateHistory = true;
      }
      // Store cumulative input context for this turn — emitted by 2s interval
      const midTurnUsage = event.message?.usage;
      if (midTurnUsage) {
        const cumulativeInput = (midTurnUsage.input_tokens || 0)
          + (midTurnUsage.cache_creation_input_tokens || 0)
          + (midTurnUsage.cache_read_input_tokens || 0);
        if (cumulativeInput > 0) {
          const limit = getThreadUsage(threadId, threadState)?.tokenLimit || 1000000;
          pendingContextUsage.set(threadId, { usedTokens: cumulativeInput, tokenLimit: limit });
        }
      }


      return { fullText, newSentLength: fullText.length, didMutateHistory };
    }

    // Tool result event
    if (
      event.type === "tool" ||
      (event.type === "assistant" && event.subtype === "tool_result")
    ) {
      const toolId = event.tool_use_id || event.id || uuidv4();
      const raw = event.content || event.output || "";
      const content =
        typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
      const truncated =
        content.length > 2000
          ? content.slice(0, 2000) + "\n... (truncated)"
          : content;
      const resultCommand = toolNameByCallId.get(toolId);
      if (threadState) {
        markPendingToolFinished(threadState, turnId, {
          itemId: toolId,
          command: resultCommand,
          output: truncated,
          status: event.is_error === true || (typeof content === "string" && content.startsWith("Error:")) ? "failed" : "completed",
        });
      }
      emit({
        method: "item/commandExecution/outputDelta",
        params: {
          threadId,
          turnId,
          itemId: toolId,
          ...(resultCommand ? { command: resultCommand } : {}),
          delta: truncated,
        },
      });

      // Emit completion event so the app transitions from "running" to "completed"/"failed".
      const isError = event.is_error === true
        || (typeof content === "string" && content.startsWith("Error:"));
      emit({
        method: "item/commandExecution/terminalInteraction",
        params: {
          threadId,
          turnId,
          itemId: toolId,
          ...(resultCommand ? { command: resultCommand } : {}),
          status: isError ? "failed" : "completed",
        },
      });
      toolNameByCallId.delete(toolId);
      return { didMutateHistory: Boolean(threadState) };
    }

    return null;
  }
}

function extractImagePaths(params) {
  const input = params.input || params.inputItems || [];
  const paths = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item?.type === "image") {
        const p = item.url || item.image_url || item.path || "";
        if (p) paths.push(p);
      }
    }
  }
  return paths;
}

function extractUserMessage(params) {
  const input = params.input || params.inputItems || [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item?.type === "text" && typeof item?.text === "string") {
        return item.text.trim();
      }
    }
  }
  if (typeof params.message === "string") return params.message.trim();
  if (typeof params.prompt === "string") return params.prompt.trim();
  return "";
}

function createListenerBag() {
  return {
    onMessage: null,
    onClose: null,
    onError: null,
    emitMessage(message) {
      this.onMessage?.(message);
    },
    emitClose(...args) {
      this.onClose?.(...args);
    },
    emitError(error) {
      this.onError?.(error);
    },
  };
}

module.exports = {
  createCodexTransport,
  __historyInternals: {
    normalizePersistedTurns,
    normalizeThreadState,
    buildThreadReadResult,
    createHistoryTurn,
    createUserHistoryItem,
    createAssistantHistoryItem,
    finalizePendingTurn,
  },
};
