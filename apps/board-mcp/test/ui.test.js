import { test } from "node:test";
import assert from "node:assert/strict";
import { UI_HTML, renderUiHtml } from "../lib/ui-html.js";

test("widget gate is Descope login, no token paste", () => {
  assert.match(UI_HTML, /descope-wc/);
  assert.match(UI_HTML, /@descope\/web-component@/);
  assert.match(UI_HTML, /@descope\/web-js-sdk@/);
  assert.match(UI_HTML, /persistTokens:true,autoRefresh:true/);
  assert.doesNotMatch(UI_HTML, /id="tok"/);
  assert.doesNotMatch(UI_HTML, /Paste the BOARD_MCP_TOKEN/);
  // only the one-time cleanup of the old pasted-token key remains
  assert.equal(UI_HTML.split("board-mcp-token").length - 1, 1);
  assert.match(UI_HTML, /removeItem\("board-mcp-token"\)/);
});

test("renderUiHtml injects public Descope config", () => {
  const html = renderUiHtml({
    NEXT_PUBLIC_DESCOPE_PROJECT_ID: "P-test-project",
    NEXT_PUBLIC_DESCOPE_BASE_URL: "https://api.descope.com",
  });
  assert.match(html, /"projectId":"P-test-project"/);
  assert.match(html, /"flowId":"sign-up-or-in"/);
  assert.doesNotMatch(html, /__DESCOPE_CONFIG__/);
});

test("renderUiHtml without config still renders (gate explains)", () => {
  const html = renderUiHtml({});
  assert.match(html, /"projectId":""/);
  assert.match(html, /Descope is not configured/);
});

import handler from "../api/ui.js";
test("Board Live iframe allows EU Port origin", () => {
  const headers = {};
  const res = { setHeader(k,v){headers[k]=v;}, end(){} };
  handler({}, res);
  assert.match(headers["content-security-policy"], /frame-ancestors[^;]*https:\/\/app\.port\.io/);
  assert.match(headers["content-security-policy"], /frame-ancestors[^;]*https:\/\/\*\.port\.io/);
});
