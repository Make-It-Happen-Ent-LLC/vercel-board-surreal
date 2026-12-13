// Empties the rows of the board's own tables (from sql/surreal/schema.surql, all board_), keeps the schema. --dry only counts.
import { Surreal } from 'surrealdb'
import { readFileSync } from 'node:fs'
const schema = readFileSync(new URL('../../packages/board/sql/surreal/schema.surql', import.meta.url), 'utf8')
const ours = [...new Set([...schema.matchAll(/DEFINE TABLE (?:IF NOT EXISTS |OVERWRITE )?(board_[a-z0-9_]+)/gi)].map((m) => m[1]))]
const { SURREAL_URL: url, SURREAL_NS: namespace, SURREAL_DB: database, SURREAL_USER: username, SURREAL_PASS: password } = process.env
const db = new Surreal(); await db.connect(url, { namespace, database, authentication: { namespace, database, username, password } })
const count = async () => (await db.query('RETURN math::sum([' + ours.map((t) => 'count(SELECT id FROM ' + t + ')').join(',') + '])').collect())[0]
const info = (await db.query('INFO FOR DB').collect())[0]
const present = Object.keys(info.tables ?? {})
console.log('board tables defined', ours.filter((t) => present.includes(t)).length + '/' + ours.length, '| rows before', await count())
if (!process.argv.includes('--dry')) for (const t of ours) for (let i = 0; ; i++) { try { await db.query('DELETE ' + t).collect(); break } catch (e) { if (i > 20) throw e; await new Promise((r) => setTimeout(r, 300)) } }
console.log('rows after', await count()); await db.close(); process.exit(0)
