import assert from "node:assert/strict";
import { test } from "node:test";

// The factory agent's model is the free model, whatever AI_GATEWAY_MODEL says.

process.env.AI_GATEWAY_MODEL = "anthropic/claude-opus-5.5";

test("the factory agent runs the free model only", async () => {
  const agent = (await import("../agent/agent.ts")).default;
  assert.equal(agent.model, "recursive/flint-v1.1");
});
