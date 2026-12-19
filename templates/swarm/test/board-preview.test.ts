import assert from "node:assert/strict";
import test from "node:test";
import { swarmPrefix } from "../lib/board.ts";

test("preview swarm channels are namespaced under preview/", () => {
  assert.equal(swarmPrefix({}), "swarm/");
  assert.equal(swarmPrefix({ VERCEL_ENV: "preview" }), "preview/swarm/");
  assert.equal(swarmPrefix({ VERCEL_ENV: "production", SWARM_CHANNEL: "ops" }), "ops/");
});
