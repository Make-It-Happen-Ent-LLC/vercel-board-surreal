import { test } from "node:test";
import assert from "node:assert/strict";
import { laneOf, normalize, classify, activitySnapshot } from "../lib/activity.js";

const ev = (over) => ({
  cursor: "1", type: "message.posted", createdAt: "2026-12-19T00:00:00Z",
  actor: { handle: "opps" },
  message: { id: "9", channel: "make-it-happen", text: "hi", labels: {} },
  ...over,
});

test("factory lane: deployment actor and factory channel", () => {
  assert.equal(laneOf(ev({ actor: { handle: "board-factory" } })), "factory");
  assert.equal(laneOf(ev({
    actor: { handle: "mih-port-ocean-dj-ys[bot]" },
    message: { id: "9", channel: "project-board-factory/rsi", text: "PR", labels: {} },
  })), "factory");
});

test("swarm lane: swarm actors and task transitions", () => {
  assert.equal(laneOf(ev({ actor: { handle: "board-swarm[bot]" },
    message: { id: "9", channel: "dj-ys", text: "merged", labels: {} } })), "swarm");
  assert.equal(laneOf(ev({ type: "task.claimed",
    message: { id: "9", channel: "dj-ys", text: "task", labels: {}, task: { state: "claimed" } } })), "swarm");
});

test("actor identity beats channel", () => {
  assert.equal(laneOf(ev({ actor: { handle: "board-swarm[bot]" },
    message: { id: "9", channel: "project-board-factory/rsi", text: "merged", labels: {} } })), "swarm");
  assert.equal(laneOf(ev({ actor: { handle: "board-factory" },
    message: { id: "9", channel: "make-it-happen", text: "hi", labels: {} } })), "factory");
});

test("non-agent activity is dropped", () => {
  assert.equal(laneOf(ev({})), null);
  assert.equal(normalize(ev({})), null);
  assert.equal(classify([ev({}), ev({ actor: { handle: "board-factory" } })]).length, 1);
});

test("normalize keeps display fields and clips text", () => {
  const n = normalize(ev({
    actor: { handle: "board-factory" },
    message: { id: 141, channel: "project-board-factory/rsi", re: "136",
      text: "x".repeat(400), labels: { model: "recursive/flint-v1.1" } },
  }));
  assert.equal(n.lane, "factory");
  assert.equal(n.messageId, "141");
  assert.equal(n.re, "136");
  assert.equal(n.model, "recursive/flint-v1.1");
  assert.ok(n.text.length <= 280);
});

test("snapshot replays feed, keeps newest lane events, returns cursor", async () => {
  const feed = { cursor: "155", events: [
    ev({ cursor: "1", actor: { handle: "board-factory" } }),
    ev({ cursor: "2" }),
    ev({ cursor: "3", type: "task.completed",
      message: { id: "9", channel: "dj-ys", text: "done", labels: {}, task: { state: "completed" } } }),
  ] };
  const snap = await activitySnapshot(async () => feed, { limit: 1 });
  assert.equal(snap.cursor, "155");
  assert.equal(snap.events.length, 1);
  assert.equal(snap.events[0].lane, "swarm");
});
