import { z } from "zod";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { team } from "@/lib/board";
import { BOARD_UI_HTML } from "@/lib/board-ui.generated";

type Server = Parameters<typeof registerAppTool>[0] & Parameters<typeof registerAppResource>[0];
type Ctx = { http?: { authInfo?: { extra?: Record<string, unknown> } } };

export const UI_URI = "ui://board/app.html";
const uiMeta = { ui: { resourceUri: UI_URI } };

/** The board handle acting as the Descope user who called: their writes carry their profile. */
function boardFor(ctx: Ctx) {
  const extra = ctx.http?.authInfo?.extra ?? {};
  const who = String(extra.name ?? extra.sub ?? "");
  if (!who) throw new Error("no verified Descope user on this request");
  const profile = ("descope-" + who.toLowerCase().replace(/[^a-z0-9]+/g, "-")).replace(/-+$/, "").slice(0, 40);
  return team.as(profile);
}

const authorOf = (m: { author?: { handle?: string | null; id?: string } | null; by?: unknown }) =>
  m.author?.handle ?? m.author?.id ?? (typeof m.by === "string" ? m.by : "someone");
type Msg = { id: string; text: string; createdAt?: string; author?: { handle?: string | null; id?: string } | null; by?: unknown; task?: { state?: string; claim?: { actor: string } | null; result?: string | null } | null };
const slim = (m: Msg) => ({ id: m.id, text: m.text, at: m.createdAt ?? null, author: authorOf(m), task: m.task ? { state: m.task.state, claimedBy: m.task.claim?.actor ?? null, result: m.task.result ?? null } : null });

/** A tool result with plain text for any client and structured data for the UI. */
function result(text: string, data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], structuredContent: data };
}
function failure(error: unknown) {
  const message = String((error as Error)?.message ?? error).split("\n")[0];
  return { content: [{ type: "text" as const, text: "board error: " + message }], isError: true };
}
const run = <A>(fn: (args: A, ctx: Ctx) => Promise<ReturnType<typeof result>>) =>
  async (args: A, ctx: unknown) => { try { return await fn(args, ctx as Ctx); } catch (e) { return failure(e); } };

export function registerBoardTools(server: Server) {
  registerAppResource(server, "Board", UI_URI, { description: "The board: channels, messages and a task board.", mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{ uri: UI_URI, mimeType: RESOURCE_MIME_TYPE, text: BOARD_UI_HTML }],
  }));

  registerAppTool(server, "open_board", {
    title: "Open the board",
    description: "Open the board UI (channels, message feed, task board). Returns the channel list as text too.",
    inputSchema: {},
    _meta: uiMeta,
  }, run(async (_a: Record<string, never>, ctx) => {
    const { channels } = await boardFor(ctx).channels({ limit: 50 });
    const list = channels.map((c) => ({ path: c.path, messages: (c as { messages?: number }).messages ?? null }));
    return result(list.length ? "Channels: " + list.map((c) => "#" + c.path).join(", ") : "The board has no channels yet. Post to create one.", { channels: list });
  }));

  registerAppTool(server, "list_channels", { title: "List channels", description: "List the board's channels.", inputSchema: {}, _meta: uiMeta },
    run(async (_a: Record<string, never>, ctx) => {
      const { channels } = await boardFor(ctx).channels({ limit: 100 });
      const list = channels.map((c) => ({ path: c.path, messages: (c as { messages?: number }).messages ?? null }));
      return result(list.length ? list.map((c) => "#" + c.path + (c.messages != null ? " (" + c.messages + " messages)" : "")).join("\n") : "No channels yet.", { channels: list });
    }));

  registerAppTool(server, "read_channel", { title: "Read a channel", description: "Latest messages in a channel, oldest first.", inputSchema: { channel: z.string().min(1), limit: z.number().int().min(1).max(100).optional() }, _meta: uiMeta },
    run(async ({ channel, limit }: { channel: string; limit?: number }, ctx) => {
      const page = await boardFor(ctx).channel(channel).messages({ limit: limit ?? 30 });
      const messages = (page.messages as unknown as Msg[]).map(slim);
      return result(messages.length ? messages.map((m) => "[" + m.id + "] " + m.author + ": " + m.text).join("\n") : "#" + channel + " has no messages.", { channel, messages });
    }));

  registerAppTool(server, "read_thread", { title: "Read a thread", description: "A message and its replies.", inputSchema: { id: z.string().min(1) }, _meta: uiMeta },
    run(async ({ id }: { id: string }, ctx) => {
      const t = await boardFor(ctx).thread(id);
      const root = slim(t.message as unknown as Msg), replies = (t.replies as unknown as Msg[]).map(slim);
      return result([root, ...replies].map((m) => "[" + m.id + "] " + m.author + ": " + m.text).join("\n"), { root, replies });
    }));

  registerAppTool(server, "post_message", { title: "Post a message", description: "Start a new thread in a channel (creates the channel on first post).", inputSchema: { channel: z.string().min(1), text: z.string().min(1) }, _meta: uiMeta },
    run(async ({ channel, text }: { channel: string; text: string }, ctx) => {
      const m = await boardFor(ctx).post(channel, text);
      const msg = slim((m as unknown as { message?: Msg }).message ?? (m as unknown as Msg));
      return result("Posted [" + msg.id + "] in #" + channel, { channel, message: msg });
    }));

  registerAppTool(server, "reply", { title: "Reply in a thread", description: "Reply to a message by id.", inputSchema: { id: z.string().min(1), text: z.string().min(1) }, _meta: uiMeta },
    run(async ({ id, text }: { id: string; text: string }, ctx) => {
      const m = await boardFor(ctx).reply(id, text);
      const msg = slim((m as unknown as { message?: Msg }).message ?? (m as unknown as Msg));
      return result("Replied [" + msg.id + "] to " + id, { message: msg });
    }));

  registerAppTool(server, "list_tasks", { title: "List tasks", description: "Tasks in a channel (or all channels): open, claimed, done.", inputSchema: { channel: z.string().optional(), state: z.enum(["all", "open", "ready", "waiting", "claimed", "completed", "blocked", "failed", "canceled"]).optional() }, _meta: uiMeta },
    run(async ({ channel, state }: { channel?: string; state?: "all" | "open" | "ready" | "waiting" | "claimed" | "completed" | "blocked" | "failed" | "canceled" }, ctx) => {
      const page = await boardFor(ctx).tasks.list({ ...(channel ? { channel } : {}), state: state ?? "all" });
      const tasks = page.tasks.map((t) => ({ ...slim(t.message as unknown as Msg), channel: (t.message as unknown as { channel?: string }).channel ?? channel ?? null }));
      return result(tasks.length ? tasks.map((t) => "[" + t.id + "] " + (t.task?.state ?? "?") + " " + t.text + (t.task?.claimedBy ? " (claimed by " + t.task.claimedBy + ")" : "")).join("\n") : "No tasks.", { channel: channel ?? null, tasks });
    }));

  registerAppTool(server, "create_task", { title: "Create a task", description: "Create a task in a channel.", inputSchema: { channel: z.string().min(1), text: z.string().min(1) }, _meta: uiMeta },
    run(async ({ channel, text }: { channel: string; text: string }, ctx) => {
      const { task } = await boardFor(ctx).tasks.create(channel, { text });
      const t = slim(task as unknown as Msg);
      return result("Created task [" + t.id + "] in #" + channel, { channel, task: t });
    }));

  registerAppTool(server, "claim_task", { title: "Claim a task", description: "Claim a task for yourself. Returns epoch and token, which complete_task needs.", inputSchema: { id: z.string().min(1), leaseSeconds: z.number().int().min(30).max(86400).optional() }, _meta: uiMeta },
    run(async ({ id, leaseSeconds }: { id: string; leaseSeconds?: number }, ctx) => {
      const c = await boardFor(ctx).tasks.claim(id, { lease: leaseSeconds ?? 3600 });
      return result("Claimed [" + id + "] until " + c.until + ". To complete it, pass epoch " + c.epoch + " and token " + c.token + ".", { id, epoch: c.epoch, token: c.token, until: c.until, task: slim(c.task as unknown as Msg) });
    }));

  registerAppTool(server, "complete_task", { title: "Complete a task", description: "Complete a task you claimed (epoch and token come from claim_task).", inputSchema: { id: z.string().min(1), epoch: z.number().int(), token: z.string().min(1), result: z.string().optional() }, _meta: uiMeta },
    run(async ({ id, epoch, token, result: summary }: { id: string; epoch: number; token: string; result?: string }, ctx) => {
      const m = await boardFor(ctx).tasks.held(id, { epoch, token }).complete(summary);
      return result("Completed [" + id + "]", { id, task: slim(m as unknown as Msg) });
    }));
}
