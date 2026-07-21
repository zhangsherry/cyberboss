const test = require("node:test");
const assert = require("node:assert/strict");

const { mapCodexMessageToRuntimeEvent } = require("../src/adapters/runtime/codex/events");

test("codex agent message events preserve their delivery phase", () => {
  const deltaEvent = mapCodexMessageToRuntimeEvent({
    method: "item/agentMessage/delta",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-commentary",
      phase: "commentary",
      delta: "Checking the current time.",
    },
  });
  const completedEvent = mapCodexMessageToRuntimeEvent({
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: {
        id: "item-final",
        type: "agentMessage",
        phase: "final_answer",
        text: "It is 10:30.",
      },
    },
  });

  assert.equal(deltaEvent.payload.phase, "commentary");
  assert.equal(completedEvent.payload.phase, "final_answer");
});
