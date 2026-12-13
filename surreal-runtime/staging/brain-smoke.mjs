// Fresh board on the target in SURREAL_* env (fleet/brain): applies the board_ schema, smoke-tests a post, a reply,
// two tasks with a dependency and a claim/complete, then deletes the smoke rows (schema stays, empty). Touches board_* only.
import { Surreal } from 'surrealdb'
import { readFileSync } from 'node:fs'
const PB = new URL('../../packages/board/', import.meta.url)
const { board } = await import(new URL('dist/index.node.mjs', PB))
const { surreal } = await import(new URL('dist/backend-surreal.mjs', PB))
const { SURREAL_URL: url, SURREAL_NS: namespace, SURREAL_DB: database, SURREAL_USER: username, SURREAL_PASS: password } = process.env
const raw = new Surreal(); await raw.connect(url, { namespace, database, authentication: { namespace, database, username, password } })
const info = async () => (await raw.query('INFO FOR DB').collect())[0]
const before = await info()
const others = (i) => Object.keys(i.tables ?? {}).filter((t) => !t.startsWith('board_')).sort().join(',')
const boardTables = (i) => Object.keys(i.tables ?? {}).filter((t) => t.startsWith('board_'))
console.log('before: board_ tables', boardTables(before).length, '| other tables', Object.keys(before.tables ?? {}).length - boardTables(before).length)
// schema: every statement must define a board_ name
const schema = readFileSync(new URL('sql/surreal/schema.surql', PB), 'utf8')
const bad = schema.split(';').map((s) => s.trim()).filter((s) => /^DEFINE (TABLE|INDEX|FUNCTION|EVENT|ANALYZER|ACCESS|PARAM)/i.test(s) && !/(TABLE|INDEX|FUNCTION|EVENT)( IF NOT EXISTS| OVERWRITE)? (fn::)?board_/i.test(s))
if (bad.length) { console.log('refusing: non-board_ definitions', bad); process.exit(1) }
await raw.query(schema).collect()
const oursPre = [...schema.matchAll(/DEFINE TABLE (?:IF NOT EXISTS |OVERWRITE )?(board_[a-z0-9_]+)/gi)].map((m) => m[1])
for (const t of oursPre) for (let i = 0; ; i++) { try { await raw.query('DELETE ' + t).collect(); break } catch (e) { if (i > 20) throw e; await new Promise((r) => setTimeout(r, 300)) } } // start empty: leftovers of an interrupted smoke run
const backend = surreal({ dir: new URL('../data/brain-blobs', import.meta.url).pathname })
const team = board({ backend })
const root = await team.post('smoke', 'board smoke on fleet/brain')
await team.reply(root.id, 'smoke reply')
const { task: a } = await team.tasks.create('smoke', { text: 'smoke task a' })
const { task: b } = await team.tasks.create('smoke', { text: 'smoke task b', needs: [a.id] })
const claim = await team.tasks.claim(a.id, { lease: 60 })
await team.tasks.held(a.id, claim).complete('smoke done')
const thread = await team.thread(root.id).catch(() => null)
const tasks = await team.tasks.list({ channel: 'smoke', state: 'all' })
const states = Object.fromEntries(tasks.tasks.map((t) => { const m = t.root ?? t; return [m.id, m.labels?.['board.task'] ?? m.task?.state ?? t.state] }))
const [tl] = await raw.query("SELECT VALUE labels[WHERE key = 'board.task'][0].val FROM board_messages WHERE labels[WHERE key = 'board.task'] != []").collect()
console.log('task states:', JSON.stringify(tl))
console.log('smoke: thread replies', thread?.replies?.length ?? thread?.messages?.length ?? '?', '| tasks', JSON.stringify(states))
const [counts] = await raw.query('RETURN { messages: count(SELECT id FROM board_messages), actors: count(SELECT id FROM board_actors), events: count(SELECT id FROM board_a2_events) }').collect()
console.log('rows written:', JSON.stringify(counts))
await backend.close?.(); await new Promise((r) => setTimeout(r, 1500))
// clean up: delete the smoke rows, keep the empty schema
const ours = [...schema.matchAll(/DEFINE TABLE (?:IF NOT EXISTS |OVERWRITE )?(board_[a-z0-9_]+)/gi)].map((m) => m[1])
console.log('pre-existing board_ tables:', boardTables(before).join(',') || '(none)')
for (const t of ours) for (let i = 0; ; i++) { try { await raw.query('DELETE ' + t).collect(); break } catch (e) { if (i > 20) throw e; await new Promise((r) => setTimeout(r, 300)) } }
const after = await info()
const [left] = await raw.query('RETURN math::sum([' + ours.map((t) => 'count(SELECT id FROM ' + t + ')').join(',') + '])').collect()
console.log('after cleanup: board_ tables', boardTables(after).length, '| rows left in board_ tables', left, '| other tables unchanged:', others(before) === others(after))
await raw.close(); process.exit(0)
