// FILE: cli-handler.js
// Purpose: Handles cli/exec RPC requests from the Claudio iOS app — spawns shell commands and streams output back.
// Layer: Bridge handler
// Exports: handleCLIRequest
// Depends on: child_process

const { spawn } = require("child_process");
const path = require("path");

const DEFAULT_CWD = process.env.HOME || "/";

function handleCLIRequest(rawMessage, sendResponse) {
  let parsed;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return false;
  }

  const method = typeof parsed?.method === "string" ? parsed.method.trim() : "";
  if (method !== "cli/exec") {
    return false;
  }

  const params = parsed.params || {};
  const command = typeof params.command === "string" ? params.command.trim() : "";
  const requestId = parsed.id;

  if (!command) {
    if (requestId != null) {
      sendResponse(JSON.stringify({
        id: requestId,
        result: {
          stdout: "",
          stderr: "No command provided",
          exit_code: 1,
          cwd: params.cwd || DEFAULT_CWD,
        },
      }));
    }
    return true;
  }

  const cwd = params.cwd || DEFAULT_CWD;
  const resolvedCwd = cwd.startsWith("~")
    ? path.join(process.env.HOME || "/", cwd.slice(1))
    : cwd;

  console.log(`[claudio] CLI exec: ${command} (cwd: ${resolvedCwd})`);

  const child = spawn("bash", ["-c", command], {
    cwd: resolvedCwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
    timeout: 30_000,
  });

  let stdout = "";
  let stderr = "";

  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  child.on("error", (error) => {
    if (requestId != null) {
      sendResponse(JSON.stringify({
        id: requestId,
        result: {
          stdout: "",
          stderr: error.message,
          exit_code: 1,
          cwd: resolvedCwd,
        },
      }));
    }
  });

  child.on("close", (code) => {
    // Detect cd commands and update cwd
    let newCwd = resolvedCwd;
    const cdMatch = command.match(/^\s*cd\s+(.+)/);
    if (cdMatch) {
      const target = cdMatch[1].trim().replace(/^["']|["']$/g, "");
      if (target.startsWith("/")) {
        newCwd = target;
      } else if (target === "~" || target.startsWith("~/")) {
        newCwd = path.join(process.env.HOME || "/", target.slice(1));
      } else {
        newCwd = path.resolve(resolvedCwd, target);
      }
    }

    if (requestId != null) {
      sendResponse(JSON.stringify({
        id: requestId,
        result: {
          stdout,
          stderr,
          exit_code: code ?? 1,
          cwd: newCwd,
        },
      }));
    }
  });

  return true;
}

module.exports = { handleCLIRequest };
