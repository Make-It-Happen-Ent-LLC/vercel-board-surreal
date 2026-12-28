// Caller scope: production callers may write anywhere their grant allows;
// preview callers (preview deployment or BOARD_MCP_TOKEN_PREVIEW) read
// everywhere but write only under preview/ channels. The board intersects
// x-board-can with the project grant, so this only ever narrows.
export function scopeForEnv(env = process.env) {
  return env.VERCEL_ENV === "preview" ? "preview" : "production";
}
export function canForScope(scope) {
  return scope === "preview"
    ? "*=read;preview/=read,post,label,react"
    : "*=read,post,label,react";
}
