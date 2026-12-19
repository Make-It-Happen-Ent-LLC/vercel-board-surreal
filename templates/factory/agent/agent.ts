import { defineAgent } from "eve";

export default defineAgent({
  model: process.env.AI_GATEWAY_MODEL ?? "recursive/flint-v1.1",
  limits: {
    // No spending cap: at a cap, eve pauses the session to ask a person whether to go on, and here
    // nobody sees that question (messages come from the board's watcher, not a chat), so the
    // thread's agent would stall for good.
    sessionUsage: () => false,
  },
});
