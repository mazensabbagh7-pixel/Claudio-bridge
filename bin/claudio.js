#!/usr/bin/env node
// FILE: claudio.js
// Purpose: CLI surface for starting the local Claudio bridge.
// Layer: CLI binary
// Exports: none
// Depends on: ../src

const { startBridge, openLastActiveThread, watchThreadRollout } = require("../src");

process.on("uncaughtException", (err) => {
  console.error("[claudio] UNCAUGHT EXCEPTION:", err.message);
  console.error(err.stack);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("[claudio] UNHANDLED REJECTION:", reason);
  process.exit(1);
});

const command = process.argv[2] || "up";

if (command === "up") {
  startBridge();
  return;
}

if (command === "resume") {
  try {
    const state = openLastActiveThread();
    console.log(
      `[claudio] Opened last active thread: ${state.threadId} (${state.source || "unknown"})`
    );
  } catch (error) {
    console.error(`[claudio] ${(error && error.message) || "Failed to reopen the last thread."}`);
    process.exit(1);
  }
  return;
}

if (command === "watch") {
  try {
    watchThreadRollout(process.argv[3] || "");
  } catch (error) {
    console.error(`[claudio] ${(error && error.message) || "Failed to watch the thread rollout."}`);
    process.exit(1);
  }
  return;
}

if (command !== "up") {
  console.error(`Unknown command: ${command}`);
  console.error("Usage: claudio up | claudio resume | claudio watch [threadId]");
  process.exit(1);
}
