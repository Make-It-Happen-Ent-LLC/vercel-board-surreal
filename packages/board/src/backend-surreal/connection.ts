import { createHash } from 'node:crypto'
import { Surreal } from 'surrealdb'
import { withConflictRetry } from '../store/surreal-retry.ts'

export type SurrealConnectionOptions = {
  url?: string
  namespace?: string
  database?: string
  username?: string
  password?: string
  token?: string
  authLevel?: string
}

/** Names are case-insensitive at the Board boundary; null is a distinct default. */
export function databaseFor(base: string, name: string | null): string {
  if (!/^[A-Za-z0-9_]+$/.test(base)) throw new Error('Invalid Surreal database base')
  const normalized = name?.toLowerCase()
  const suffix = normalized === undefined ? 'default' :
    'named_' + (normalized.replace(/[^a-z0-9_]/g, '_').slice(0, 24) || 'board') +
    '_' + createHash('sha256').update(normalized).digest('hex').slice(0, 32)
  return base + '_' + suffix
}

/** Migration admission guard, initialized even for a newly created board. */
const schema = `
DEFINE TABLE IF NOT EXISTS board_migration SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS status ON board_migration TYPE string;
DEFINE FIELD IF NOT EXISTS digest ON board_migration TYPE string;

`

export async function openSurreal(options: SurrealConnectionOptions, name: string | null, { initialize = true }: { initialize?: boolean } = {}): Promise<Surreal> {
  const url = options.url ?? process.env.SURREAL_URL ?? 'mem://'
  const namespace = options.namespace ?? process.env.SURREAL_NS ?? 'board'
  const configured = options.database ?? process.env.SURREAL_DB
  const database = configured !== undefined ? configured : databaseFor('board', name)
  const token = options.token ?? process.env.SURREAL_TOKEN
  const username = options.username ?? process.env.SURREAL_USER
  const password = options.password ?? process.env.SURREAL_PASS
  /** SURREAL_AUTH_LEVEL: root (default), namespace, or database (db/ns accepted), for a user scoped to one database. */
  const level = (options.authLevel ?? process.env.SURREAL_AUTH_LEVEL ?? 'root').toLowerCase()
  const authLevel = level === 'db' || level === 'database' ? 'database' : level === 'ns' || level === 'namespace' ? 'namespace' : 'root'
  const embedded = /^(mem|surrealkv|rocksdb):\/\//.test(url)
  const db = embedded ? new Surreal({ engines: (await import('@surrealdb/node')).createNodeEngines() }) : new Surreal()
  try {
    await db.connect(url, { namespace, database, ...(token ? { authentication: token } :
      username !== undefined && password !== undefined ? { authentication: authLevel === 'database' ? { namespace, database, username, password } : authLevel === 'namespace' ? { namespace, username, password } : { username, password } } : {}) })
    if(initialize)await withConflictRetry(() => Promise.resolve(db.query(schema)),20)
    return db
  } catch (error) {
    await db.close().catch(() => {})
    throw error
  }
}
