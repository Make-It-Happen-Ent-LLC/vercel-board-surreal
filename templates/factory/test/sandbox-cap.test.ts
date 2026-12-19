import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Cost guard (2026-12-19: ~$12/hr of provisioned sandbox memory): the factory sandbox stays
// small and short. 1 vCPU provisions 2048MB; the session timeout is 10 minutes, not 45.
test("the factory sandbox is capped at 1 vCPU and a 10-minute timeout", async () => {
  const source = await readFile(new URL("../agent/sandbox.ts", import.meta.url), "utf8");
  assert.match(source, /resources: \{ vcpus: 1 \}/);
  assert.match(source, /timeout: 10 \* 60_000/);
  assert.doesNotMatch(source, /vcpus: [2-9]/);
  assert.doesNotMatch(source, /timeout: (?:[2-9]\d|\d{3,}) \* 60_000/);
});
