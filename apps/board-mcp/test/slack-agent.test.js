import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSlackEvent, boardText } from "../lib/slack-agent.js";
test("app_mention routes to mapped board channel", () => {
  const ev = parseSlackEvent({ event: { type: "app_mention", channel: "C0CUY414SSU", user: "U1", text: "<@UBOT> resume DJ YS", ts: "1.2" } });
  assert.equal(ev.kind, "request"); assert.equal(ev.boardChannel, "dj-ys"); assert.equal(ev.text, "resume DJ YS");
  assert.match(boardText(ev), /Muse Slack agent/);
});
test("self ignored, other-agent bot mention accepted, DM accepted", () => {
  assert.equal(parseSlackEvent({ event: { type: "app_mention", channel: "C0CTXG06RA7", user: "U0CU4UE4NEA", bot_id: "B0CUAJKK4H2", text: "<@U0CU4UE4NEA> hi" } }).kind, "ignore");
  assert.equal(parseSlackEvent({ event: { type: "app_mention", channel: "C0CTXG06RA7", user: "UOTHERBOT", bot_id: "BOTHER", text: "<@U0CU4UE4NEA> status?" } }).kind, "request");
  assert.equal(parseSlackEvent({ event: { type: "message", channel_type: "im", channel: "D1", user: "U1", text: "status?" } }).boardChannel, "make-it-happen");
});
