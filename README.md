# Claudio

[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](LICENSE)

Control [Claude CLI](https://claude.ai/claude-code) from your iPhone. Claudio is a local-first open-source bridge + iOS app that keeps the Claude CLI runtime on your Mac and lets your phone connect through a paired WebSocket relay session.

## Key App Features

- End-to-end encrypted pairing and chats between your iPhone and Mac
- Fast mode for lower-latency turns
- Plan mode for structured planning before execution
- Steer active runs without starting over
- Queue follow-up prompts while a turn is still running
- In-app notifications when turns finish or need attention
- Git actions from your phone, including commit, push, pull, and branch switching
- Reasoning controls to tune how much thinking Claude uses
- Access controls with On-Request or Full access
- Photo attachments from camera or library
- QR pairing with automatic reconnect
- Shared thread history with Claude on your Mac

> **This project is early. Expect bugs.**
>
> Contributions are not actively accepted yet. If you still want to help, read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Architecture

```
┌──────────────┐       Paired session   ┌───────────────┐       stdin/stdout       ┌─────────────┐
│  Claudio iOS │ <---------------------> │ claudio (Mac) │ <----------------------> │ claude      │
│  app         │    WebSocket bridge    │ bridge        │    JSON-RPC              │ app-server  │
└──────────────┘                        └───────────────┘                          └─────────────┘
                                               │                                         │
                                               │  AppleScript route bounce                │ JSONL rollout
                                               v                                         v
                                        ┌─────────────┐                           ┌─────────────┐
                                        │  Desktop app│ <--- reads from --------- │  ~/.claude/  │
                                        │  (optional) │      disk on navigate     │  sessions   │
                                        └─────────────┘                           └─────────────┘
```

1. Run `claudio up` on your Mac -- a QR code appears in the terminal
2. Scan it with the Claudio iOS app to pair
3. Your phone sends instructions to Claude through the bridge and receives responses in real-time
4. The bridge handles git operations, desktop refresh, and session persistence locally

## Prerequisites

- **Node.js** v18+
- **[Claude CLI](https://claude.ai/claude-code)** installed and in your PATH
- **macOS** (for desktop refresh features -- the core bridge works on any OS)

## Install

```sh
npm install
```

## Quick Start

```sh
node bin/claudio.js up
```

Or with npm:

```sh
npm start
```

## Commands

### `claudio up`

Starts the bridge:

- Spawns `claude app-server` (or connects to an existing endpoint)
- Connects the Mac bridge to the relay session endpoint
- Displays a QR code for phone pairing
- Forwards JSON-RPC messages bidirectionally
- Handles git commands from the phone
- Persists the active thread for later resumption

### `claudio resume`

Reopens the last active thread on your Mac.

```sh
node bin/claudio.js resume
# => [claudio] Opened last active thread: abc-123 (phone)
```

### `claudio watch [threadId]`

Tails the event log for a thread in real-time.

```sh
node bin/claudio.js watch
# => [14:32:01] Phone: "Fix the login bug in auth.ts"
# => [14:32:05] Claude: "I'll look at auth.ts and fix the login..."
# => [14:32:18] Task started
# => [14:33:42] Task complete
```

## Environment Variables

All optional. Sensible defaults are provided.

| Variable | Default | Description |
|----------|---------|-------------|
| `CLAUDIO_RELAY` | `wss://api.phodex.app/relay` | Relay base URL used for QR pairing and phone/Mac session routing |
| `CLAUDIO_CODEX_ENDPOINT` | -- | Connect to an existing Claude WebSocket instead of spawning a local `claude app-server` |
| `CLAUDIO_REFRESH_ENABLED` | `false` | Auto-refresh desktop app when phone activity is detected (`true` enables it explicitly) |
| `CLAUDIO_REFRESH_DEBOUNCE_MS` | `1200` | Debounce window (ms) for coalescing refresh events |
| `CLAUDIO_REFRESH_COMMAND` | -- | Custom shell command to run instead of the built-in AppleScript refresh |
| `CLAUDIO_CODEX_BUNDLE_ID` | `com.openai.codex` | macOS bundle ID of the desktop app |
| `CODEX_HOME` | `~/.claude` | Claude data directory (used here for `sessions/` rollout files) |

```sh
# Enable desktop refresh explicitly
CLAUDIO_REFRESH_ENABLED=true node bin/claudio.js up

# Connect to an existing Claude instance
CLAUDIO_CODEX_ENDPOINT=ws://localhost:8080 node bin/claudio.js up

# Use a custom relay endpoint
CLAUDIO_RELAY=ws://localhost:9000/relay node bin/claudio.js up
```

## Pairing and Safety

- Claudio is local-first: Claude, git operations, and workspace actions run on your Mac, while the iPhone acts as a paired remote control.
- The pairing QR carries the relay base URL, the session ID, and the bridge identity key used to bootstrap end-to-end encryption. After a successful scan, the iPhone stores that pairing in Keychain and tries to reconnect automatically on relaunch or when the app returns to the foreground.
- The default relay is `wss://api.phodex.app/relay`, so the socket itself is protected with TLS in transit, and Claudio wraps application payloads in end-to-end encryption after the secure handshake completes.
- On the iPhone, the default agent permission mode is `Full access`.

## Security and Privacy

Claudio uses an authenticated end-to-end encrypted channel between the paired iPhone and the bridge running on your Mac. The relay still carries the WebSocket traffic, but it does not get the plaintext contents of prompts, tool calls, Claude responses, git output, or workspace RPC payloads once the secure session is established.

The secure channel is built in these steps:

1. The bridge generates and persists a long-term device identity keypair on the Mac.
2. The pairing QR shares the relay URL, session ID, bridge device ID, bridge identity public key, and a short expiry window.
3. During pairing, the iPhone and bridge exchange fresh X25519 ephemeral keys and nonces.
4. The bridge signs the handshake transcript with its Ed25519 identity key, and the iPhone verifies that signature against the public key from the QR code or the previously trusted Mac record.
5. The iPhone signs a client-auth transcript with its own Ed25519 identity key, and the bridge verifies that before accepting the session.
6. Both sides derive directional AES-256-GCM keys with HKDF-SHA256 and then wrap application messages in encrypted envelopes with monotonic counters for replay protection.

Privacy notes:

- The relay can still see connection metadata and the plaintext secure control messages used to set up the encrypted session, including session IDs, device IDs, public keys, nonces, and handshake result codes.
- The relay does not see decrypted application payloads after the secure handshake succeeds.
- The iPhone currently trusts a single paired phone identity per Mac bridge state. Pairing a different iPhone requires resetting pairing on the Mac first.
- On-device message history is also encrypted at rest on iPhone using a Keychain-backed AES key.

## Git Integration

The bridge intercepts `git/*` JSON-RPC calls from the phone and executes them locally:

| Command | Description |
|---------|-------------|
| `git/status` | Branch, tracking info, dirty state, file list, and diff |
| `git/commit` | Commit staged changes with an optional message |
| `git/push` | Push to remote |
| `git/pull` | Pull from remote (auto-aborts on conflict) |
| `git/branches` | List all branches with current/default markers |
| `git/checkout` | Switch branches |
| `git/createBranch` | Create and switch to a new branch |
| `git/log` | Recent commit history |
| `git/stash` | Stash working changes |
| `git/stashPop` | Pop the latest stash |
| `git/resetToRemote` | Hard reset to remote (requires confirmation) |
| `git/remoteUrl` | Get the remote URL and owner/repo |

## Workspace Integration

The bridge also handles local workspace-scoped revert operations for the assistant revert flow:

| Command | Description |
|---------|-------------|
| `workspace/revertPatchPreview` | Checks whether a reverse patch can be applied cleanly in the local repo |
| `workspace/revertPatchApply` | Applies the reverse patch locally when the preview succeeds |

## Connection Resilience

- **Auto-reconnect**: If the relay connection drops, the bridge reconnects with exponential backoff (1 s to 5 s max)
- **Secure catch-up**: The bridge keeps a bounded local outbound buffer and re-sends missed encrypted messages after a secure reconnect
- **Claude persistence**: The Claude process stays alive across relay reconnects
- **Graceful shutdown**: SIGINT/SIGTERM cleanly close all connections

## FAQ

**Does this work on Linux/Windows?**
The core bridge (relay + Claude forwarding + git) works on any OS. Desktop refresh (AppleScript) is macOS-only.

**What happens if I close the terminal?**
The bridge stops. Run `claudio up` again -- your phone will reconnect when it detects the relay session.

**Can I connect to a remote Claude instance?**
Yes -- set `CLAUDIO_CODEX_ENDPOINT=ws://host:port` to skip spawning a local `claude app-server`.

**Can I self-host the relay server?**
Yes. Point Claudio at your relay with `CLAUDIO_RELAY`.

## License

[ISC](LICENSE)
