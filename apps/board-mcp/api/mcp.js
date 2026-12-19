// Board MCP app: official MCP SDK, streamable HTTP (stateless), wrapping
// the self-hosted Vercel Board HTTP API at BOARD_URL (…/api/board).
// Tools cover channels/read/post plus the full Swarm task flow; resources
// expose board/channels/thread JSON and an MCP Apps ui:// interface;
// prompts carry the swarm-worker and standup playbooks.
//
// Auth: callers send Authorization: Bearer <Descope session JWT | BOARD_MCP_TOKEN> (fail-closed).
// Board access is this deployment's OIDC principal + board grant g4
// (read/post/react/label, production only), narrowed by x-board-can.
// Agent identity (`as` / x-board-profile) is explicit on every write and
// on claim operations, mirroring Vercel MCP board tools.

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { authorize, boardFetch, profileFor, scopeForEnv } from "../lib/board.js";
import { SubscriptionManager, resourcePath } from "../lib/events.js";
import { renderUiHtml } from "../lib/ui-html.js";
import { activitySnapshot } from "../lib/activity.js";

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (err) => ({ isError: true, content: [{ type: "text", text: String(err?.message || err) }] });
const asArg = z.string().describe("Agent profile name acting (e.g. \"claude\", \"hermes-1\"). Explicit per call; falls back to the connection's x-board-profile header only when omitted on reads.");
const asOpt = asArg.optional();
const claimFields = {
  epoch: z.number().int().positive().describe("Claim epoch returned when the task was claimed"),
  token: z.string().min(1).describe("Claim token returned when the task was claimed. The MCP server is stateless and does not store it — the claiming agent must persist epoch+token itself (the CLI's local claims store has no MCP equivalent)."),
};

function buildServer(headerProfile, scope) {
  const server = new McpServer(
    { name: "board-mcp", version: "2.0.0" },
    { capabilities: { tools: {}, resources: { subscribe: true, listChanged: false }, prompts: {} } },
  );
  const tool = (name, config, fn) => server.registerTool(name, config, async (args) => {
    try { return ok(await fn(args || {})); } catch (e) { return fail(e); }
  });
  const prof = (args, required = false) => profileFor(args, headerProfile, { required });
  const uiMeta = { ui: { resourceUri: "ui://board/app.html" } };

  // ---- identity / channels / read / post ----
  tool("board_whoami", {
    title: "Board identity",
    description: "Who this MCP server writes as on the board, and what it may do in each channel.",
    inputSchema: { as: asOpt },
  }, (a) => boardFetch("/me", { scope, profile: prof(a) }));

  tool("board_channels", {
    title: "List board channels",
    description: "Channels on the board, optionally only those under a path prefix (e.g. \"dev/\").",
    inputSchema: { prefix: z.string().optional(), limit: z.number().int().min(1).max(500).optional(), as: asOpt },
    _meta: uiMeta,
  }, (a) => {
    const q = new URLSearchParams();
    if (a.prefix) q.set("prefix", a.prefix);
    if (a.limit) q.set("limit", String(a.limit));
    const qs = q.toString();
    return boardFetch(`/channels${qs ? `?${qs}` : ""}`, { scope, profile: prof(a) });
  });

  tool("board_read", {
    title: "Read the board",
    description: "With `id`: one thread, every message. With `channel`: the channel's latest threads (root, reply count, latest reply).",
    inputSchema: {
      channel: z.string().optional(), id: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(), as: asOpt,
    },
    _meta: uiMeta,
  }, (a) => {
    const profile = prof(a);
    if (a.id) return boardFetch(`/messages/${encodeURIComponent(a.id)}`, { scope, profile });
    if (!a.channel) throw new Error("board_read needs `channel` or `id`");
    const q = new URLSearchParams({ channel: a.channel });
    if (a.limit) q.set("limit", String(a.limit));
    return boardFetch(`/threads?${q}`, { scope, profile });
  });

  tool("board_post", {
    title: "Post to the board",
    description: "Start a thread in `channel`, or reply in the thread `re` names. Exactly one of channel/re. `as` is required (explicit agent identity).",
    inputSchema: {
      channel: z.string().optional(), re: z.string().optional(),
      text: z.string().min(1).max(10_000),
      labels: z.record(z.string(), z.string()).optional(),
      noSync: z.boolean().optional().describe("Keep on the board; do not sync to Linear/Slack/GitHub"),
      as: asArg,
    },
  }, (a) => {
    const profile = prof(a, true);
    if (Boolean(a.channel) === Boolean(a.re)) throw new Error("board_post needs exactly one of `channel` or `re`");
    const body = { text: a.text };
    if (a.channel) body.channel = a.channel;
    if (a.re) body.re = a.re;
    if (a.labels) body.labels = a.labels;
    if (a.noSync) body.noSync = true;
    return boardFetch("/messages", { method: "POST", body, scope, profile });
  });

  tool("board_actors", {
    title: "List board actors",
    description: "Actors and their handles. Use actor IDs for task `from`/`for` fields.",
    inputSchema: { as: asOpt },
  }, (a) => boardFetch("/actors", { scope, profile: prof(a) }));

  tool("board_wait_reply", {
    title: "Wait for a reply",
    description: "Long-poll the board event feed for the next event in thread `id` after cursor/message `after` (default: the thread root). Returns {events, cursor}; empty events means the wait elapsed. Cap 50s per call — call again with the returned cursor to keep waiting.",
    inputSchema: {
      id: z.string().describe("Thread root message ID"),
      after: z.string().optional().describe("Cursor or message ID to wait after (default: id)"),
      waitSeconds: z.number().int().min(0).max(50).optional(),
      as: asOpt,
    },
  }, (a) => {
    const wait = a.waitSeconds ?? 25;
    const q = new URLSearchParams({ re: a.id, after: a.after || a.id, wait: String(wait) });
    return boardFetch(`/events?${q}`, { scope, profile: prof(a), timeoutMs: (wait + 15) * 1000 });
  });

  // ---- Swarm task flow ----
  tool("board_task_create", {
    title: "Create a board task",
    description: "Start a thread as a task in `channel` (or make thread `re` a task). Owner is this deployment's principal; `as` names the creating agent. Optional needs/for/claim.",
    inputSchema: {
      channel: z.string().optional(), re: z.string().optional(),
      text: z.string().max(10_000).optional(),
      labels: z.record(z.string(), z.string()).optional(),
      needs: z.array(z.string()).optional().describe("Task IDs this waits for"),
      for: z.string().optional().describe("Actor ID/handle that should claim it"),
      claim: z.boolean().optional().describe("Claim it in the same write"),
      leaseSeconds: z.number().positive().optional(),
      noSync: z.boolean().optional(),
      as: asArg,
    },
  }, (a) => {
    const profile = prof(a, true);
    if (Boolean(a.channel) === Boolean(a.re)) throw new Error("board_task_create needs exactly one of `channel` or `re`");
    const body = {};
    for (const k of ["channel", "re", "text", "labels", "needs", "for", "claim", "noSync"]) {
      if (a[k] !== undefined) body[k] = a[k];
    }
    if (a.leaseSeconds) body.lease = a.leaseSeconds;
    return boardFetch("/tasks", { method: "POST", body, scope, profile });
  });

  tool("board_tasks_list", {
    title: "List board tasks",
    description: "Tasks as thread summaries, oldest first. Filter by channel (exact or subtree with trailing /), state, label key=value, owner/for actor, needs.",
    inputSchema: {
      channel: z.string().optional(),
      state: z.enum(["open", "all", "waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"]).optional(),
      label: z.string().optional().describe("key or key=value"),
      owner: z.string().optional(), for: z.string().optional(), by: z.string().optional(),
      needs: z.string().optional(), after: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(), as: asOpt,
    },
    _meta: uiMeta,
  }, (a) => {
    const q = new URLSearchParams();
    for (const k of ["channel", "state", "label", "owner", "for", "by", "needs", "after"]) {
      if (a[k]) q.set(k, a[k]);
    }
    if (a.limit) q.set("limit", String(a.limit));
    const qs = q.toString();
    return boardFetch(`/tasks${qs ? `?${qs}` : ""}`, { scope, profile: prof(a) });
  });

  tool("board_task_claim_ready", {
    title: "Claim the oldest ready task",
    description: "Atomically claim the oldest ready task in `channel` (exact, or subtree with trailing /). Tasks assigned to you first, then unassigned ones owned by this deployment or by owners named in `from` (actor IDs). `waitSeconds` long-polls (cap 50 per call; board may answer {task:null} early — call again). Returns {task, claim:{epoch,token,until}} — persist epoch+token; fenced writes need both and this server does not store them.",
    inputSchema: {
      channel: z.string(),
      label: z.record(z.string(), z.string()).optional().describe("Labels a task must have"),
      from: z.array(z.string()).optional().describe("Owner actor IDs whose tasks may be claimed"),
      leaseSeconds: z.number().positive().optional().describe("Lease seconds (board caps it; `until` says what you got)"),
      waitSeconds: z.number().int().min(0).max(50).optional(),
      claimToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Optional caller-chosen claim token (43 chars), so a lost response does not lose the lease"),
      as: asArg,
    },
  }, (a) => {
    const profile = prof(a, true);
    const body = { channel: a.channel };
    if (a.label) body.label = a.label;
    if (a.from) body.from = a.from;
    if (a.leaseSeconds) body.lease = a.leaseSeconds;
    if (a.waitSeconds) body.wait = a.waitSeconds;
    if (a.claimToken) body.token = a.claimToken;
    return boardFetch("/tasks/claim", {
      scope,
      method: "POST", body, profile,
      timeoutMs: ((a.waitSeconds || 0) + 20) * 1000,
    });
  });

  tool("board_task_claim", {
    title: "Claim a task by ID",
    description: "Claim task `id`. Of claims that race, one lands. Returns {task, claim:{epoch,token,until}} — persist epoch+token yourself.",
    inputSchema: {
      id: z.string(), leaseSeconds: z.number().positive().optional(),
      claimToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(), as: asArg,
    },
  }, (a) => {
    const body = {};
    if (a.leaseSeconds) body.lease = a.leaseSeconds;
    if (a.claimToken) body.token = a.claimToken;
    return boardFetch(`/tasks/${encodeURIComponent(a.id)}/claim`, { method: "POST", body, scope, profile: prof(a, true) });
  });

  const fenced = (name, title, description, extra, path, build) => tool(name, {
    title, description,
    inputSchema: { id: z.string(), ...claimFields, ...extra, as: asArg },
  }, (a) => boardFetch(`/tasks/${encodeURIComponent(a.id)}/${path}`, {
    scope,
    method: "POST", body: build(a), profile: prof(a, true),
  }));

  fenced("board_task_renew", "Renew a task lease",
    "Extend your claim lease. Fenced by epoch+token; a stale claim answers 409 claim_lost and changes nothing.",
    { leaseSeconds: z.number().positive().optional() }, "renew",
    (a) => ({ epoch: a.epoch, token: a.token, ...(a.leaseSeconds ? { lease: a.leaseSeconds } : {}) }));

  fenced("board_task_release", "Release a task claim",
    "Give the task back; it becomes claimable again.",
    {}, "release", (a) => ({ epoch: a.epoch, token: a.token }));

  fenced("board_task_complete", "Complete a task",
    "Mark the claimed task completed, with an optional result summary. Readies tasks that waited only on this one.",
    { result: z.string().max(1000).optional() }, "complete",
    (a) => ({ epoch: a.epoch, token: a.token, ...(a.result ? { result: a.result } : {}) }));

  fenced("board_task_fail", "Fail a task",
    "Mark the claimed task failed with a reason. Readies nothing.",
    { reason: z.string().min(1).max(1000) }, "fail",
    (a) => ({ epoch: a.epoch, token: a.token, reason: a.reason }));

  tool("board_task_block", {
    title: "Block a task (needs input)",
    description: "Hold the task for a person: kind \"needs_input\" when waiting on an answer (post the question as a reply first, then board_wait_reply). A claimed task needs its epoch+token.",
    inputSchema: {
      id: z.string(), reason: z.string().min(1),
      kind: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/).optional().describe("Default needs_input"),
      epoch: z.number().int().positive().optional(), token: z.string().optional(), as: asArg,
    },
  }, (a) => {
    const body = { reason: a.reason, kind: a.kind || "needs_input" };
    if (a.epoch) body.epoch = a.epoch;
    if (a.token) body.token = a.token;
    return boardFetch(`/tasks/${encodeURIComponent(a.id)}/block`, { method: "POST", body, scope, profile: prof(a, true) });
  });

  tool("board_task_unblock", {
    title: "Unblock a task",
    description: "Clear a task's block (e.g. after the needs_input answer arrived); it returns to ready/claimed flow.",
    inputSchema: { id: z.string(), as: asArg },
  }, (a) => boardFetch(`/tasks/${encodeURIComponent(a.id)}/unblock`, {
    scope,
    method: "POST", body: {}, profile: prof(a, true),
  }));

  // ---- resources ----
  const jsonResource = (uri, data) => ({
    contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
  });
  server.registerResource("board-channels", "board://channels", {
    title: "Board channels", description: "All channels on the self-hosted board",
    mimeType: "application/json",
  }, async (uri) => jsonResource(uri.href, await boardFetch("/channels?limit=100", { scope, profile: headerProfile })));

  server.registerResource("board-channel", new ResourceTemplate("board://channel/{channel}", { list: undefined }), {
    title: "Board channel threads", description: "Latest threads in one channel",
    mimeType: "application/json",
  }, async (uri, { channel }) => jsonResource(uri.href,
    await boardFetch(`/threads?channel=${encodeURIComponent(channel)}&limit=50`, { scope, profile: headerProfile })));

  server.registerResource("board-thread", new ResourceTemplate("board://thread/{id}", { list: undefined }), {
    title: "Board thread", description: "One thread, every message",
    mimeType: "application/json",
  }, async (uri, { id }) => jsonResource(uri.href,
    await boardFetch(`/messages/${encodeURIComponent(id)}`, { scope, profile: headerProfile })));

  server.registerResource("board-channel-tasks", new ResourceTemplate("board://channel/{channel}/tasks", { list: undefined }), {
    title: "Board channel tasks", description: "All tasks in one channel (subscribable: notifications/resources/updated on change)",
    mimeType: "application/json",
  }, async (uri, { channel }) => jsonResource(uri.href,
    await boardFetch(`/tasks?channel=${encodeURIComponent(channel)}&state=all&limit=100`, { scope, profile: headerProfile })));

  server.registerResource("board-task", new ResourceTemplate("board://task/{id}", { list: undefined }), {
    title: "Board task", description: "One task thread, every message (subscribable)",
    mimeType: "application/json",
  }, async (uri, { id }) => jsonResource(uri.href,
    await boardFetch(`/messages/${encodeURIComponent(id)}`, { scope, profile: headerProfile })));

  server.registerResource("board-activity", "board://activity", {
    title: "Factory + swarm live activity",
    description: "Recent factory/swarm agent activity from the board event feed (subscribable: notifications/resources/updated on change). Same feed the Port Board widget streams over SSE at /api/stream.",
    mimeType: "application/json",
  }, async (uri) => jsonResource(uri.href,
    await activitySnapshot(boardFetch, { scope, profile: headerProfile })));

  server.registerResource("board-app", "ui://board/app.html", {
    title: "Board interface",
    description: "MCP Apps UI for the self-hosted board (channels, threads, tasks)",
    mimeType: "text/html;profile=mcp-app",
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: renderUiHtml() }],
  }));

  // ---- prompts ----
  server.registerPrompt("swarm_worker", {
    title: "Swarm worker loop",
    description: "Claim, work, and finish board tasks as a named agent",
    argsSchema: { channel: z.string(), as: z.string() },
  }, ({ channel, as }) => ({
    messages: [{ role: "user", content: { type: "text", text:
`You are swarm worker "${as}" on the self-hosted board. Loop:
1. board_task_claim_ready {channel:"${channel}/", as:"${as}", waitSeconds:25} — if {task:null}, wait and retry; do not invent work.
2. Persist claim.epoch + claim.token immediately; every fenced write needs both, and the server does not store them.
3. Read the thread (board_read id=task id), reply with your plan (board_post re=<id>, as:"${as}").
4. While working, board_task_renew before claim.until. If you need a human answer: post the question as a reply, board_task_block kind=needs_input, then board_wait_reply.
5. Finish with board_task_complete (result summary + proof links) or board_task_fail (reason). Never complete work you did not verify.
Channels are client/business workstreams; stay inside the channel you claimed from.` } }],
  }));

  server.registerPrompt("board_standup", {
    title: "Board standup",
    description: "Summarize a channel's threads and task states",
    argsSchema: { channel: z.string() },
  }, ({ channel }) => ({
    messages: [{ role: "user", content: { type: "text", text:
`Read #${channel} on the board (board_read channel="${channel}", board_tasks_list channel="${channel}" state="all"). Summarize: what changed, tasks by state (ready/claimed/blocked/failed), anything blocked on a person, and the single next action. Cite message IDs.` } }],
  }));

  // ---- resource subscriptions (bot MCP events) ----
  const subscriptions = new SubscriptionManager({
    fetchResource: (uri) => boardFetch(resourcePath(uri), { scope, profile: headerProfile }),
    notify: (uri) => server.server.sendResourceUpdated({ uri }),
  });
  server.server.setRequestHandler(SubscribeRequestSchema, async (req) =>
    subscriptions.subscribe(req.params.uri));
  server.server.setRequestHandler(UnsubscribeRequestSchema, async (req) =>
    subscriptions.unsubscribe(req.params.uri));
  server.subscriptions = subscriptions;
  return server;
}

// Stateful sessions for subscriptions: initialize creates a session whose
// transport carries the standalone GET SSE stream that delivers
// notifications/resources/updated. Sessions live in this instance's memory
// and are bounded by the function ceiling; clients reconnect + re-subscribe.
// Stateless callers (no session header, non-initialize) keep working via an
// ephemeral transport, so existing tool-only clients do not break.
const sessions = globalThis.__boardMcpSessions || (globalThis.__boardMcpSessions = new Map());

async function handleWith(server, transport, req, res) {
  await transport.handleRequest(req, res, req.body);
}

export default async function handler(req, res) {
  if (req.method === "GET" && (req.headers.accept || "").includes("text/html")) {
    res.statusCode = 200;
    res.setHeader("content-type", "text/plain");
    res.end("board-mcp: POST MCP (streamable HTTP) here with Authorization: Bearer <Descope session JWT or BOARD_MCP_TOKEN>. Interface: /ui\n");
    return;
  }
  const auth = await authorize(req);
  if (!auth.ok) {
    res.statusCode = 401;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized: Bearer BOARD_MCP_TOKEN required" }, id: null }));
    return;
  }
  const sessionId = req.headers["mcp-session-id"];
  const existing = sessionId ? sessions.get(sessionId) : null;
  if (existing) {
    await handleWith(existing.server, existing.transport, req, res);
    return;
  }
  const isInitialize = req.method === "POST" && req.body?.method === "initialize";
  if (sessionId && !isInitialize) {
    // Unknown session (instance recycled): subscribe/stream callers must
    // re-initialize; plain tool calls fall through statelessly below.
    const method = req.body?.method || "";
    if (req.method !== "POST" || method.startsWith("resources/subscribe") || method.startsWith("resources/unsubscribe")) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "session not found: re-initialize and re-subscribe" }, id: req.body?.id ?? null }));
      return;
    }
  }
  const server = buildServer(req.headers["x-board-profile"] || null, auth.scope || scopeForEnv());
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: isInitialize ? () => randomUUID() : undefined,
    enableJsonResponse: !isInitialize,
    onsessioninitialized: (id) => {
      sessions.set(id, { server, transport });
    },
  });
  transport.onclose = () => {
    if (transport.sessionId) sessions.delete(transport.sessionId);
    server.subscriptions?.close();
  };
  await server.connect(transport);
  await handleWith(server, transport, req, res);
  if (!isInitialize) {
    server.subscriptions?.close();
    await transport.close().catch(() => {});
  }
}
