// FILE: claude-transport-history.test.js
// Purpose: Verifies Claudio bridge history migration and thread/read payload shape.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, ../src/claude-transport

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  __historyInternals: {
    buildThreadReadResult,
    finalizePendingTurn,
    normalizePersistedTurns,
  },
} = require("../src/claude-transport");

test("normalizePersistedTurns migrates legacy flat user/assistant entries into structured turns", () => {
  const turns = normalizePersistedTurns([
    {
      id: "legacy-user-1",
      role: "user",
      text: "hello",
      createdAt: "2026-03-23T12:00:00.000Z",
    },
    {
      id: "legacy-assistant-1",
      role: "assistant",
      text: "hi there",
      createdAt: "2026-03-23T12:00:01.000Z",
    },
  ]);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].status, "completed");
  assert.equal(turns[0].items.length, 2);
  assert.equal(turns[0].items[0].type, "user_message");
  assert.equal(turns[0].items[0].content[0].text, "hello");
  assert.equal(turns[0].items[1].type, "agent_message");
  assert.equal(turns[0].items[1].content[0].text, "hi there");
});

test("buildThreadReadResult nests normalized turns under thread and appends the pending turn", () => {
  const result = buildThreadReadResult("thread-123", {
    createdAt: "2026-03-23T12:00:00.000Z",
    updatedAt: "2026-03-23T12:05:00.000Z",
    title: "Example",
    turns: [
      {
        id: "legacy-user-1",
        role: "user",
        text: "persisted user",
        createdAt: "2026-03-23T12:00:00.000Z",
      },
      {
        id: "legacy-assistant-1",
        role: "assistant",
        text: "persisted assistant",
        createdAt: "2026-03-23T12:00:01.000Z",
      },
    ],
    pendingTurn: {
      id: "turn-live",
      status: "in_progress",
      created_at: "2026-03-23T12:04:00.000Z",
      updated_at: "2026-03-23T12:04:30.000Z",
      items: [
        {
          id: "turn-live:user",
          type: "user_message",
          created_at: "2026-03-23T12:04:00.000Z",
          updated_at: "2026-03-23T12:04:00.000Z",
          content: [{ type: "text", text: "live user" }],
        },
      ],
    },
  });

  assert.ok(Array.isArray(result.thread.turns));
  assert.equal(result.thread.turns.length, 2);
  assert.equal(result.thread.turns[0].items[1].content[0].text, "persisted assistant");
  assert.equal(result.thread.turns[1].id, "turn-live");
  assert.equal(result.thread.turns[1].status, "in_progress");
  assert.equal(result.turns[1].items[0].content[0].text, "live user");
});

test("finalizePendingTurn promotes the pending turn into durable structured history", () => {
  const state = {
    turns: [],
    pendingTurn: {
      id: "turn-abc",
      status: "in_progress",
      created_at: "2026-03-23T12:10:00.000Z",
      updated_at: "2026-03-23T12:10:00.000Z",
      items: [
        {
          id: "turn-abc:user",
          type: "user_message",
          created_at: "2026-03-23T12:10:00.000Z",
          updated_at: "2026-03-23T12:10:00.000Z",
          content: [{ type: "text", text: "ship it" }],
        },
      ],
    },
  };

  const finalizedTurn = finalizePendingTurn(state, "turn-abc", {
    status: "completed",
    finalAssistantText: "done",
    completedAt: "2026-03-23T12:10:30.000Z",
  });

  assert.equal(state.pendingTurn, undefined);
  assert.equal(state.turns.length, 1);
  assert.equal(finalizedTurn.status, "completed");
  assert.equal(finalizedTurn.items.length, 2);
  assert.equal(finalizedTurn.items[1].type, "agent_message");
  assert.equal(finalizedTurn.items[1].content[0].text, "done");
});
