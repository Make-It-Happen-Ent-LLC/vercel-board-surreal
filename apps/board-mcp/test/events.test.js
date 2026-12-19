import { test } from "node:test";
import assert from "node:assert/strict";
import { SubscriptionManager, isSubscribable, resourcePath } from "../lib/events.js";

test("subscribable URIs and paths", () => {
  assert.equal(isSubscribable("board://channels"), true);
  assert.equal(isSubscribable("board://channel/dj-ys"), true);
  assert.equal(isSubscribable("board://channel/dj-ys/tasks"), true);
  assert.equal(isSubscribable("board://task/52"), true);
  assert.equal(isSubscribable("ui://board/app.html"), false);
  assert.equal(resourcePath("board://channel/dj-ys/tasks"), "/tasks?channel=dj-ys&state=all&limit=100");
  assert.equal(resourcePath("board://task/52"), "/messages/52");
});

test("notifies only on change, stops on unsubscribe", async () => {
  let data = { tasks: [] };
  const seen = [];
  const mgr = new SubscriptionManager({
    fetchResource: async () => data,
    notify: async (uri) => { seen.push(uri); },
    intervalMs: 10,
  });
  await mgr.subscribe("board://channel/dj-ys/tasks");
  await mgr.poll();
  assert.deepEqual(seen, []);
  data = { tasks: [{ id: 1 }] };
  await mgr.poll();
  assert.deepEqual(seen, ["board://channel/dj-ys/tasks"]);
  await mgr.poll();
  assert.equal(seen.length, 1);
  mgr.unsubscribe("board://channel/dj-ys/tasks");
  data = { tasks: [{ id: 2 }] };
  await mgr.poll();
  assert.equal(seen.length, 1);
  mgr.close();
});

test("rejects non-subscribable", async () => {
  const mgr = new SubscriptionManager({ fetchResource: async () => ({}), notify: async () => {} });
  await assert.rejects(() => mgr.subscribe("ui://board/app.html"));
  mgr.close();
});
