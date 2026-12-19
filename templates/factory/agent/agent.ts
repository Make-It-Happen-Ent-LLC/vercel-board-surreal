import { defineAgent } from "eve";

// Free-only lock: the one model a factory agent may run. A paid model is not used.
export const FREE_MODELS = ["recursive/flint-v1.1"] as const;
export const FREE_MODEL: string = FREE_MODELS[0];

export default defineAgent({
  model: FREE_MODEL,
  limits: {
    // No spending cap: at a cap, eve pauses the session to ask a person whether to go on, and here
    // nobody sees that question (messages come from the board's watcher, not a chat), so the
    // thread's agent would stall for good.
    sessionUsage: () => false,
  },
});
