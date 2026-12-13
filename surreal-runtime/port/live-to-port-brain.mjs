// LIVE SELECT -> Port sync for the board on SurrealDB (prior schema: board_messages, board_actors).
// Watches new and changed rows and turns each one into an idempotent Port entity upsert (stable identifiers).
// Every upsert is appended to an outbox file (one JSON per line). When PORT_CLIENT_ID and PORT_CLIENT_SECRET are in
// the env, it also sends them to the Port API itself; otherwise the outbox is the hand-off (e.g. pushed via the Port MCP).
// Usage:  . staging/env.sh <surreal env file>; node port/live-to-port-brain.mjs [--smoke]
//   --smoke  posts one message on channel "port-smoke", waits for its LIVE notifications, writes the outbox, exits.
import { Surreal, Table } from 'surrealdb'
import { appendFileSync, mkdirSync } from 'node:fs'
const PB = new URL('../../packages/board/', import.meta.url)
const OUT = new URL('../data/port-outbox.jsonl', import.meta.url).pathname
mkdirSync(new URL('../data/', import.meta.url).pathname, { recursive: true })
const BOARD = process.env.BOARD_PORT_KEY ?? process.env.SURREAL_DB ?? 'general'
const clean = (s) => String(s).replace(/[^A-Za-z0-9@_.+:\/=-]/g, '-')
export const ident = {
  message: (mid) => 'board-' + clean(BOARD) + '-msg-' + mid,
  task: (mid) => 'board-' + clean(BOARD) + '-task-' + mid,
  channel: (c) => 'board-' + clean(BOARD) + '-ch-' + clean(c),
  actor: (a) => 'board-actor-' + clean(a),
}
const taskState = (row) => (row.labels ?? []).find((l) => l.key === 'board.task')?.val
export function toPort(row, table) {
  const surreal_id = String(row.id)
  if (table === 'board_actors') return [{ blueprint: 'board_actor', entity: { identifier: row.port_entity_id ?? ident.actor(row.actor_id), title: row.actor_id, properties: { actor_id: row.actor_id, principal: row.principal, ...(row.profile ? { profile: row.profile } : {}), surreal_id } } }]
  const data = (() => { try { return JSON.parse(row.data) } catch { return {} } })()
  const text = data.text ?? data.body ?? ''
  const channel = { blueprint: 'board_channel', entity: { identifier: ident.channel(row.channel), title: row.channel, properties: { path: row.channel, board: BOARD } } }
  const author = row.by_actor ? { author: ident.actor(row.by_actor) } : {}
  const state = taskState(row)
  if (state) return [channel, { blueprint: 'board_task', entity: { identifier: row.port_entity_id ?? ident.task(row.mid), title: text.split('\n')[0].slice(0, 120) || '#' + row.mid, properties: { board_mid: row.mid, state, surreal_id }, relations: { channel: ident.channel(row.channel), ...(row.by_actor ? { owner: ident.actor(row.by_actor) } : {}) } } }]
  return [channel, { blueprint: 'board_message', entity: { identifier: row.port_entity_id ?? ident.message(row.mid), title: text.split('\n')[0].slice(0, 120) || '#' + row.mid, properties: { board_mid: row.mid, text, surreal_id }, relations: { channel: ident.channel(row.channel), ...author, ...(row.root_id && row.root_id !== row.mid ? { thread_root: ident.message(row.root_id) } : {}) } } }]
}
let token = null
async function sendToPort(u) {
  const { PORT_CLIENT_ID: clientId, PORT_CLIENT_SECRET: clientSecret } = process.env
  if (!clientId || !clientSecret) return false
  const api = process.env.PORT_API_URL ?? 'https://api.port.io'
  if (!token) token = (await (await fetch(api + '/v1/auth/access_token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId, clientSecret }) })).json()).accessToken
  const r = await fetch(api + '/v1/blueprints/' + u.blueprint + '/entities?upsert=true&merge=true', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(u.entity) })
  if (!r.ok) console.error('port upsert failed', u.blueprint, u.entity.identifier, r.status)
  return r.ok
}
const sent = new Map()
async function emit(u) {
  const key = u.blueprint + '/' + u.entity.identifier, body = JSON.stringify(u.entity)
  if (sent.get(key) === body) return // unchanged: skip (no Port churn)
  sent.set(key, body)
  appendFileSync(OUT, JSON.stringify(u) + '\n')
  await sendToPort(u)
}
const { SURREAL_URL: url, SURREAL_NS: namespace, SURREAL_DB: database, SURREAL_USER: username, SURREAL_PASS: password } = process.env
const db = new Surreal()
await db.connect(url, { namespace, database, authentication: { namespace, database, username, password } })
const subs = []
for (const t of ['board_messages', 'board_actors']) {
  const live = await db.live(new Table(t))
  live.subscribe((msg) => { if (msg.action === 'CREATE' || msg.action === 'UPDATE') for (const u of toPort(msg.value, t)) emit(u) })
  subs.push(live)
}
console.log('watching board_messages + board_actors; outbox', OUT)
if (process.argv.includes('--smoke')) {
  const { board } = await import(new URL('dist/index.node.mjs', PB))
  const { surreal } = await import(new URL('dist/backend-surreal.mjs', PB))
  const backend = surreal({ dir: new URL('../data/brain-blobs', import.meta.url).pathname })
  const team = board({ backend })
  const m = await team.post('port-smoke', 'port sync smoke record')
  await new Promise((r) => setTimeout(r, 2500))
  console.log('smoke message id', m.id, '| upserts queued', sent.size)
  await backend.close?.()
  for (const l of subs) await l.kill?.()
  await db.close(); process.exit(0)
}
