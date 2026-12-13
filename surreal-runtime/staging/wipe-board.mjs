// Removes ONLY board_* tables and fn::board_* functions from the target (SURREAL_* env). Prints names, never secrets.
import { Surreal } from 'surrealdb'
const { SURREAL_URL: url, SURREAL_NS: namespace, SURREAL_DB: database, SURREAL_USER: username, SURREAL_PASS: password } = process.env
const db = new Surreal(); await db.connect(url, { namespace, database, authentication: { namespace, database, username, password } })
const [info] = await db.query('INFO FOR DB').collect()
const tables = Object.keys(info.tables ?? {}).filter((t) => t.startsWith('board_'))
const fns = Object.keys(info.functions ?? {}).filter((f) => f.startsWith('board_'))
if (process.argv[2] === '--dry') { console.log('would remove', tables.length, 'board_ tables,', fns.length, 'fn::board_ functions; other tables untouched:', Object.keys(info.tables ?? {}).length - tables.length); process.exit(0) }
for (const t of tables) await db.query('REMOVE TABLE IF EXISTS ' + t).collect()
for (const f of fns) await db.query('REMOVE FUNCTION IF EXISTS fn::' + f).collect()
console.log('removed', tables.length, 'board_ tables,', fns.length, 'functions')
await db.close(); process.exit(0)
