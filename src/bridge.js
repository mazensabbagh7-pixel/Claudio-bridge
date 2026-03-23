// FILE: bridge.js
// Purpose: Runs Claude CLI locally, bridges relay traffic, and coordinates desktop refreshes.
// Layer: CLI service
// Exports: startBridge
// Depends on: ws, uuid, ./qr, ./desktop-refresher, ./claude-transport, ./rollout-watch

const WebSocket = require("ws");
const { v4: uuidv4 } = require("uuid");
const {
  CodexDesktopRefresher,
  readBridgeConfig,
} = require("./desktop-refresher");
const { createCodexTransport } = require("./claude-transport");
const { createThreadRolloutActivityWatcher } = require("./rollout-watch");
const { printQR } = require("./qr");
const { rememberActiveThread } = require("./session-state");
const { handleGitRequest } = require("./git-handler");
const { handleThreadContextRequest } = require("./thread-context-handler");
const { handleWorkspaceRequest } = require("./workspace-handler");
const { handleAttachmentRequest } = require("./attachment-handler");
const { loadOrCreateBridgeDeviceState } = require("./secure-device-state");
const { createBridgeSecureTransport } = require("./secure-transport");
const { sendSilentPush, isConfigured: isAPNSConfigured } = require("./push-sender");
const fs = require("fs");
const path = require("path");


function startBridge() {
  const config = readBridgeConfig();
  // Load device state first so we can derive a stable session ID.
  // A stable sessionId means the phone auto-reconnects after bridge restarts
  // without needing to re-scan the QR code.
  const deviceState = loadOrCreateBridgeDeviceState();
  const sessionId = deviceState.macDeviceId;
  const relayBaseUrl = config.relayUrl.replace(/\/+$/, "");
  const relaySessionUrl = `${relayBaseUrl}/${sessionId}`;
  const desktopRefresher = new CodexDesktopRefresher({
    enabled: config.refreshEnabled,
    debounceMs: config.refreshDebounceMs,
    refreshCommand: config.refreshCommand,
    bundleId: config.codexBundleId,
    appPath: config.codexAppPath,
  });

  // Keep the local Claude runtime alive across transient relay disconnects.
  let socket = null;
  let isShuttingDown = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let lastConnectionStatus = null;
  let codexHandshakeState = config.codexEndpoint ? "warm" : "cold";
  const forwardedInitializeRequestIds = new Set();
  const secureTransport = createBridgeSecureTransport({
    sessionId,
    relayUrl: relayBaseUrl,
    deviceState,
  });
  let contextUsageWatcher = null;
  let watchedContextUsageKey = null;

  const codex = createCodexTransport({
    endpoint: config.codexEndpoint,
    env: process.env,
    logPrefix: "[claudio]",
  });

  codex.onError((error) => {
    if (config.codexEndpoint) {
      console.error(`[claudio] Failed to connect to Claude endpoint: ${config.codexEndpoint}`);
    } else {
      console.error("[claudio] Failed to start Claude CLI.");
      console.error(`[claudio] Launch command: ${codex.describe()}`);
      console.error("[claudio] Make sure the Claude CLI is installed and available in PATH.");
    }
    console.error(error.message);
    process.exit(1);
  });

  function clearReconnectTimer() {
    if (!reconnectTimer) {
      return;
    }

    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  // Keeps npm start output compact by emitting only high-signal connection states.
  function logConnectionStatus(status) {
    if (lastConnectionStatus === status) {
      return;
    }

    lastConnectionStatus = status;
    console.log(`[claudio] ${status}`);
  }

  // Retries the relay socket while preserving the active Claude process and session id.
  function scheduleRelayReconnect(closeCode) {
    if (isShuttingDown) {
      return;
    }

    if (closeCode === 4000 || closeCode === 4001) {
      logConnectionStatus("disconnected");
      shutdown(codex, () => socket, () => {
        isShuttingDown = true;
        clearReconnectTimer();
      });
      return;
    }

    if (reconnectTimer) {
      return;
    }

    reconnectAttempt += 1;
    const delayMs = Math.min(1_000 * reconnectAttempt, 5_000);
    logConnectionStatus("connecting");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectRelay();
    }, delayMs);
  }

  function connectRelay() {
    if (isShuttingDown) {
      return;
    }

    logConnectionStatus("connecting");
    const nextSocket = new WebSocket(relaySessionUrl, {
      headers: { "x-role": "mac" },
    });
    socket = nextSocket;

    nextSocket.on("open", () => {
      clearReconnectTimer();
      reconnectAttempt = 0;
      logConnectionStatus("connected");
      secureTransport.bindLiveSendWireMessage((wireMessage) => {
        if (nextSocket.readyState === WebSocket.OPEN) {
          nextSocket.send(wireMessage);
        }
      });
    });

    nextSocket.on("message", (data) => {
      const message = typeof data === "string" ? data : data.toString("utf8");
      if (secureTransport.handleIncomingWireMessage(message, {
        sendControlMessage(controlMessage) {
          if (nextSocket.readyState === WebSocket.OPEN) {
            nextSocket.send(JSON.stringify(controlMessage));
          }
        },
        onApplicationMessage(plaintextMessage) {
          handleApplicationMessage(plaintextMessage);
        },
      })) {
        return;
      }
    });

    nextSocket.on("close", (code) => {
      logConnectionStatus("disconnected");
      if (socket === nextSocket) {
        socket = null;
      }
      stopContextUsageWatcher();
      desktopRefresher.handleTransportReset();
      scheduleRelayReconnect(code);
    });

    nextSocket.on("error", () => {
      logConnectionStatus("disconnected");
    });
  }

  printQR(secureTransport.createPairingPayload());

  // Skip relay connection when the relay URL points to ourselves (Tailscale direct mode).
  const isSelfRelay = relayBaseUrl.includes("://100.81.39.93") || relayBaseUrl.includes("://localhost") || relayBaseUrl.includes("://127.0.0.1");
  if (isSelfRelay) {
    console.log("[claudio] Tailscale direct mode — skipping relay connection (phone connects directly to local WS)");
  } else {
    connectRelay();
  }

  // Local WebSocket server for direct access (e.g. via Tailscale or CF tunnel).
  // Phone connects here instead of going through the relay when relay is unavailable.
  const LOCAL_WS_PORT = parseInt(process.env.BRIDGE_WS_PORT || "8765", 10);
  const localClients = new Set();

  // APNS push state — device token registered by the phone, used to wake it in background.
  // Persisted to disk so bridge restarts don't lose the token before the phone reconnects.
  const _pushStatePath = path.join(process.env.HOME || "", ".claudio-bridge", "push-state.json");
  let _pushStateOnDisk = {};
  try { _pushStateOnDisk = JSON.parse(fs.readFileSync(_pushStatePath, "utf8")); } catch {}
  let _registeredDeviceToken = _pushStateOnDisk.deviceToken || null;
  let _registeredPushEnvironment = _pushStateOnDisk.environment || "production"; // "development" or "production"
  function _savePushState() {
    try {
      fs.mkdirSync(path.dirname(_pushStatePath), { recursive: true });
      fs.writeFileSync(_pushStatePath, JSON.stringify({ deviceToken: _registeredDeviceToken, environment: _registeredPushEnvironment }));
    } catch {}
  }

  function isPhoneConnected() {
    for (const client of localClients) {
      if (client.readyState === WebSocket.OPEN) return true;
    }
    return socket?.readyState === WebSocket.OPEN;
  }

  function triggerPushIfPhoneDisconnected(event, customData = {}) {
    if (isPhoneConnected()) return;
    if (!_registeredDeviceToken) return;
    if (!isAPNSConfigured()) return;
    const sandbox = _registeredPushEnvironment === "development";
    sendSilentPush(_registeredDeviceToken, event, customData, sandbox);
  }
  const localWss = new WebSocket.Server({ port: LOCAL_WS_PORT });
  localWss.on("listening", () => {
    console.log(`[claudio] local WS server listening on port ${LOCAL_WS_PORT}`);
  });
  localWss.on("error", (err) => {
    // EADDRINUSE is normal when bridge restarts quickly — just skip the local server
    if (err.code !== "EADDRINUSE") {
      console.error(`[claudio] local WS server error: ${err.message}`);
    }
  });
  localWss.on("connection", (ws) => {
    localClients.add(ws);
    console.log("[claudio] direct client connected");
    ws.on("message", (data) => {
      const message = typeof data === "string" ? data : data.toString("utf8");
      secureTransport.handleIncomingWireMessage(message, {
        sendControlMessage(controlMessage) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(controlMessage));
          }
        },
        onApplicationMessage(plaintextMessage) {
          handleApplicationMessage(plaintextMessage);
        },
      });
    });
    ws.on("close", () => {
      localClients.delete(ws);
      console.log("[claudio] direct client disconnected");
    });
    ws.on("error", () => localClients.delete(ws));
  });

  codex.onMessage((message) => {
    trackCodexHandshakeState(message);
    desktopRefresher.handleOutbound(message);
    rememberThreadFromMessage("codex", message);
    secureTransport.queueOutboundApplicationMessage(message, (wireMessage) => {
      // Send to relay
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(wireMessage);
      }
      // Send to direct local clients (CF tunnel / Tailscale)
      for (const client of localClients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(wireMessage);
        }
      }
    });

    // If the phone is disconnected and Claude just completed a turn or needs approval,
    // send a silent push to wake the app so it reconnects and receives buffered messages.
    try {
      const parsed = JSON.parse(message);
      const method = parsed?.method || parsed?.result?.method || "";
      if (method === "turn/completed" || method === "turn/failed") {
        triggerPushIfPhoneDisconnected("turn_completed", {
          threadId: extractThreadId(method, parsed?.params) || "",
        });
      }
      if (parsed?.params?.approvalRequest || method === "turn/approval_required") {
        triggerPushIfPhoneDisconnected("approval_needed");
      }
    } catch { /* ignore parse errors on push trigger path */ }
  });

  codex.onClose(() => {
    logConnectionStatus("disconnected");
    isShuttingDown = true;
    clearReconnectTimer();
    stopContextUsageWatcher();
    desktopRefresher.handleTransportReset();
    if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  });

  process.on("SIGINT", () => shutdown(codex, () => socket, () => {
    isShuttingDown = true;
    clearReconnectTimer();
  }));
  process.on("SIGTERM", () => shutdown(codex, () => socket, () => {
    isShuttingDown = true;
    clearReconnectTimer();
  }));

  // Routes decrypted app payloads through the same bridge handlers as before.
  function handleApplicationMessage(rawMessage) {
    if (handleBridgeManagedHandshakeMessage(rawMessage)) {
      return;
    }
    // Direct-serve model/list and commands/list via sendApplicationResponse.
    // This bypasses codex.onMessage which drops responses when secure session state is transitioning.
    try {
      const peek = JSON.parse(rawMessage);
      if (peek.method === "model/list" && peek.id != null) {
        const models = [
          { id: "opus", model: "opus", display_name: "Claude Opus", description: "Deepest reasoning and analysis", is_default: false,
            supported_reasoning_efforts: [
              { reasoning_effort: "low", description: "Quick responses" },
              { reasoning_effort: "medium", description: "Balanced" },
              { reasoning_effort: "high", description: "Deep thinking" },
              { reasoning_effort: "max", description: "Maximum reasoning" },
            ], default_reasoning_effort: "medium" },
          { id: "sonnet", model: "sonnet", display_name: "Claude Sonnet", description: "Best balance of speed and capability", is_default: true,
            supported_reasoning_efforts: [
              { reasoning_effort: "low", description: "Quick responses" },
              { reasoning_effort: "medium", description: "Balanced" },
              { reasoning_effort: "high", description: "Deep thinking" },
              { reasoning_effort: "max", description: "Maximum reasoning" },
            ], default_reasoning_effort: "medium" },
          { id: "haiku", model: "haiku", display_name: "Claude Haiku", description: "Fast and lightweight", is_default: false,
            supported_reasoning_efforts: [
              { reasoning_effort: "low", description: "Quick responses" },
              { reasoning_effort: "medium", description: "Balanced" },
              { reasoning_effort: "high", description: "Deep thinking" },
            ], default_reasoning_effort: "low" },
        ];
        sendApplicationResponse(JSON.stringify({ id: peek.id, result: { items: models, nextCursor: null } }));
        return;
      }
      if (peek.method === "commands/list" && peek.id != null) {
        codex.send(rawMessage);
        return;
      }
      if (peek.method === "agents/list" && peek.id != null) {
        codex.send(rawMessage);
        return;
      }
      // Store the phone's APNS device token for silent push wake-ups.
      if (peek.method === "device/registerPushToken" && peek.params) {
        const token = peek.params.deviceToken;
        const env = peek.params.environment || "production";
        if (token && typeof token === "string") {
          _registeredDeviceToken = token;
          _registeredPushEnvironment = env;
          _savePushState();
          console.log(`[claudio] push token registered: ${token.substring(0, 16)}… (${env})`);
        }
        if (peek.id != null) {
          sendApplicationResponse(JSON.stringify({ id: peek.id, result: { ok: true } }));
        }
        return;
      }
      // Route project/thread management through codex transport (not workspace-handler)
      if ((peek.method === "workspace/listProjects" || peek.method === "thread/updateCwd" || peek.method === "thread/contextWindow/read") && peek.id != null) {
        codex.send(rawMessage);
        return;
      }
    } catch {}
    // Skip rollout-file context handler — Claude CLI mode uses in-memory usage tracking
    // if (handleThreadContextRequest(rawMessage, sendApplicationResponse)) {
    //   return;
    // }
    if (handleAttachmentRequest(rawMessage, sendApplicationResponse)) {
      return;
    }
    if (handleWorkspaceRequest(rawMessage, sendApplicationResponse)) {
      return;
    }
    if (handleGitRequest(rawMessage, sendApplicationResponse)) {
      return;
    }
    desktopRefresher.handleInbound(rawMessage);
    rememberThreadFromMessage("phone", rawMessage);
    codex.send(rawMessage);
  }

  // Encrypts bridge-generated responses and sends to all connected paths.
  function sendApplicationResponse(rawMessage) {
    secureTransport.queueOutboundApplicationMessage(rawMessage, (wireMessage) => {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(wireMessage);
      }
      for (const client of localClients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(wireMessage);
        }
      }
    });
  }

  function rememberThreadFromMessage(source, rawMessage) {
    const context = extractBridgeMessageContext(rawMessage);
    if (!context.threadId) {
      return;
    }

    rememberActiveThread(context.threadId, source);
    if (shouldStartContextUsageWatcher(context)) {
      ensureContextUsageWatcher(context);
    }
  }

  // Mirrors the persisted token_count fallback so the phone keeps
  // receiving context-window usage even when the runtime omits live thread usage.
  function ensureContextUsageWatcher({ threadId, turnId }) {
    const normalizedThreadId = readString(threadId);
    const normalizedTurnId = readString(turnId);
    if (!normalizedThreadId) {
      return;
    }

    const nextWatcherKey = `${normalizedThreadId}|${normalizedTurnId || "pending-turn"}`;
    if (watchedContextUsageKey === nextWatcherKey && contextUsageWatcher) {
      return;
    }

    stopContextUsageWatcher();
    watchedContextUsageKey = nextWatcherKey;
    contextUsageWatcher = createThreadRolloutActivityWatcher({
      threadId: normalizedThreadId,
      turnId: normalizedTurnId,
      onUsage: ({ threadId: usageThreadId, usage }) => {
        sendContextUsageNotification(usageThreadId, usage);
      },
      onIdle: () => {
        if (watchedContextUsageKey === nextWatcherKey) {
          stopContextUsageWatcher();
        }
      },
      onTimeout: () => {
        if (watchedContextUsageKey === nextWatcherKey) {
          stopContextUsageWatcher();
        }
      },
      onError: () => {
        if (watchedContextUsageKey === nextWatcherKey) {
          stopContextUsageWatcher();
        }
      },
    });
  }

  function stopContextUsageWatcher() {
    if (contextUsageWatcher) {
      contextUsageWatcher.stop();
    }

    contextUsageWatcher = null;
    watchedContextUsageKey = null;
  }

  function sendContextUsageNotification(threadId, usage) {
    if (!threadId || !usage) {
      return;
    }

    sendApplicationResponse(JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        usage,
      },
    }));
  }

  // After reconnect, push in-flight or recently completed turn data to the app.
  // This handles the case where:
  //   1. User sent a message, Claude was responding
  //   2. App disconnected (backgrounded or closed)
  //   3. Claude finished (or is still running)
  //   4. App reconnects and needs to see what happened
  function syncTurnStateOnReconnect() {
    const activeTurn = codex.getActiveTurnState();
    // Guard: only replay if the process is actually still running AND
    // the turn hasn't already produced a result (process finished but close not yet fired).
    if (activeTurn && activeTurn.isRunning && !activeTurn.hasResult) {
      // Turn is still in progress — send accumulated text so far
      console.log(`[claudio] reconnect sync: in-flight turn ${activeTurn.turnId.slice(0, 8)} on thread ${activeTurn.threadId.slice(0, 8)}, ${activeTurn.partialText.length} chars buffered`);
      sendApplicationResponse(JSON.stringify({
        method: "turn/started",
        params: { threadId: activeTurn.threadId, turnId: activeTurn.turnId },
      }));
      if (activeTurn.partialText) {
        sendApplicationResponse(JSON.stringify({
          method: "item/agentMessage/delta",
          params: {
            threadId: activeTurn.threadId,
            turnId: activeTurn.turnId,
            delta: activeTurn.partialText,
          },
        }));
      }
      // Don't send turn/completed — the turn is still running and
      // new deltas will stream naturally through the live connection
      return;
    }

    const recoveredTurns = codex.drainRecoveredPendingTurns?.() || [];
    for (const recoveredTurn of recoveredTurns) {
      console.log(
        `[claudio] reconnect sync: recovered orphaned turn ${recoveredTurn.turnId.slice(0, 8)} on thread ${recoveredTurn.threadId.slice(0, 8)}`
      );
      if (recoveredTurn.assistantText) {
        sendApplicationResponse(JSON.stringify({
          method: "item/agentMessage/delta",
          params: {
            threadId: recoveredTurn.threadId,
            turnId: recoveredTurn.turnId,
            delta: recoveredTurn.assistantText,
          },
        }));
      }
      sendApplicationResponse(JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: recoveredTurn.threadId,
          turnId: recoveredTurn.turnId,
          status: recoveredTurn.status || "failed",
          result: "failed",
          error: recoveredTurn.error || "Turn was interrupted while the Claudio bridge restarted.",
        },
      }));
    }
  }

  // The spawned/shared Claude CLI app-server stays warm across phone reconnects.
  // When iPhone reconnects it sends initialize again, but forwarding that to the
  // already-initialized Claude transport only produces "Already initialized".
  function handleBridgeManagedHandshakeMessage(rawMessage) {
    let parsed = null;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return false;
    }

    const method = typeof parsed?.method === "string" ? parsed.method.trim() : "";
    if (!method) {
      return false;
    }

    if (method === "initialize" && parsed.id != null) {
      if (codexHandshakeState !== "warm") {
        forwardedInitializeRequestIds.add(String(parsed.id));
        return false;
      }

      sendApplicationResponse(JSON.stringify({
        id: parsed.id,
        result: {
          capabilities: {
            experimental: {},
            prompts: {},
            resources: {},
            tools: {},
          },
          serverInfo: { name: "claudio-bridge", version: "1.0.0", hostname: require("os").hostname() },
          bridgeManaged: true,
        },
      }));

      // On reconnect, sync the app with any in-flight or recently completed turn
      syncTurnStateOnReconnect();

      return true;
    }

    if (method === "initialized") {
      return codexHandshakeState === "warm";
    }

    return false;
  }

  // Learns whether the underlying Claude transport has already completed its own MCP handshake.
  function trackCodexHandshakeState(rawMessage) {
    let parsed = null;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return;
    }

    const responseId = parsed?.id;
    if (responseId == null) {
      return;
    }

    const responseKey = String(responseId);
    if (!forwardedInitializeRequestIds.has(responseKey)) {
      return;
    }

    forwardedInitializeRequestIds.delete(responseKey);

    if (parsed?.result != null) {
      codexHandshakeState = "warm";
      return;
    }

    const errorMessage = typeof parsed?.error?.message === "string"
      ? parsed.error.message.toLowerCase()
      : "";
    if (errorMessage.includes("already initialized")) {
      codexHandshakeState = "warm";
    }
  }
}

function shutdown(codex, getSocket, beforeExit = () => {}) {
  beforeExit();

  const socket = getSocket();
  if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) {
    socket.close();
  }

  codex.shutdown();

  setTimeout(() => process.exit(0), 100);
}

function extractBridgeMessageContext(rawMessage) {
  let parsed = null;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return { method: "", threadId: null, turnId: null };
  }

  const method = parsed?.method;
  const params = parsed?.params;
  const threadId = extractThreadId(method, params);
  const turnId = extractTurnId(method, params);

  return {
    method: typeof method === "string" ? method : "",
    threadId,
    turnId,
  };
}

function shouldStartContextUsageWatcher(context) {
  if (!context?.threadId) {
    return false;
  }

  return context.method === "turn/start"
    || context.method === "turn/started";
}

function extractThreadId(method, params) {
  if (method === "turn/start" || method === "turn/started") {
    return (
      readString(params?.threadId)
      || readString(params?.thread_id)
      || readString(params?.turn?.threadId)
      || readString(params?.turn?.thread_id)
    );
  }

  if (method === "thread/start" || method === "thread/started") {
    return (
      readString(params?.threadId)
      || readString(params?.thread_id)
      || readString(params?.thread?.id)
      || readString(params?.thread?.threadId)
      || readString(params?.thread?.thread_id)
    );
  }

  if (method === "turn/completed") {
    return (
      readString(params?.threadId)
      || readString(params?.thread_id)
      || readString(params?.turn?.threadId)
      || readString(params?.turn?.thread_id)
    );
  }

  return null;
}

function extractTurnId(method, params) {
  if (method === "turn/started" || method === "turn/completed") {
    return (
      readString(params?.turnId)
      || readString(params?.turn_id)
      || readString(params?.id)
      || readString(params?.turn?.id)
      || readString(params?.turn?.turnId)
      || readString(params?.turn?.turn_id)
    );
  }

  return null;
}

function readString(value) {
  return typeof value === "string" && value ? value : null;
}

module.exports = { startBridge };
