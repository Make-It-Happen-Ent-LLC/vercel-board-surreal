// @vercel/board/backend-surreal: the original Board A2 engine backed by SurrealDB.
import { join } from 'node:path'
import { a2 } from '../server/a2.ts'
import type { Backend, BoardBinding, Caller, ProtocolMethods, Trust } from '../server/backend.ts'
import { fsBlob, memoryBlob, type BlobStore } from '../server/blob.ts'
import { HttpError } from '../server/errors.ts'
import { METHODS } from '../server/routing.ts'
import { surrealScheduler } from './scheduler.ts'
import { attachScheduler, engineScheduler, type Scheduler } from '../scheduler/vercel.ts'
import { surrealTables } from '../store/surreal-tables.ts'
import { surrealA2 } from './a2-surreal.ts'
import { lifecycle } from './lifecycle.ts'
import { databaseFor, openSurreal, type SurrealConnectionOptions } from './connection.ts'

export type { BlobStore, Scheduler }
export type SurrealOptions = SurrealConnectionOptions & { blob?: BlobStore; blobs?: BlobStore; scheduler?: Scheduler; dir?: string }
export type SurrealBackend = Backend & { close(): Promise<void> }
export function surreal(options: SurrealOptions = {}): SurrealBackend {
  const lifetime = lifecycle()
  let binding: BoardBinding | null = null
  let opening: Promise<{ backend: ReturnType<typeof a2>; close(): Promise<void> }> | null = null
  function open() {
    if (!binding) throw new Error("surreal: pass this backend to board({ backend }) first")
    const bound = binding
    opening ??= (async () => {
      let db
      try { db = await openSurreal(options,bound.name) }
      catch (error) { throw new HttpError(500,'no_store','surreal: '+String((error as Error).message).split('\n')[0]) }
      try {
        const [migration] = await db.query<[{status:string}|undefined]>('SELECT * FROM ONLY board_migration:import;')
        if(migration && migration.status!=='verified')throw new Error('offline migration has not passed verification')
      } catch(error) { await db.close();throw new HttpError(500,'no_store',String((error as Error).message)) }
      const log = surrealA2(db)
      const tables = surrealTables(db)
      const own = options.scheduler ? null : surrealScheduler(db,{run:f=>lifetime.run(f)})
      const blob = options.blob ?? options.blobs ?? (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID ? (await import('../blob/vercel.ts')).vercelBlob({ prefix: (options.database ?? process.env.SURREAL_DB ?? databaseFor('board', bound.name)) }) : undefined) ?? ((options.url ?? process.env.SURREAL_URL ?? 'mem://') === 'mem://'
        ? memoryBlob() : fsBlob(join(options.dir ?? '.board', (options.database ?? process.env.SURREAL_DB ?? databaseFor('board', bound.name)))))
      const store = {log,tables,async close(){await log.close();await tables.close();await db.close()}}
      const backend = a2({ store, scheduler: own ?? engineScheduler(options.scheduler!), blob })
      backend.bind(bound)
      return { backend, async close(){own?.stop();await own?.settled();await lifetime.settle();await store.close()} }
    })()
    opening.catch(()=>{opening=null})
    return opening
  }
  const asked = async <T>(ask:(backend:ReturnType<typeof a2>)=>T|Promise<T>):Promise<T> => lifetime.run(async () => ask((await open()).backend))
  if(options.scheduler) attachScheduler(options.scheduler, request=>asked(b=>b.scheduler(request)))
  const methods = Object.fromEntries(METHODS.map(name=>[name,(caller:Caller,input:never,signal:AbortSignal)=>asked(b=>(b[name] as (...args:unknown[])=>unknown)(caller,input,signal))])) as unknown as ProtocolMethods
  return {
    ...methods, routes:[], keeps:true,
    trust:{grants:()=>asked(b=>b.trust.grants())} satisfies Trust,
    bind(given){if(binding)throw new Error('surreal: create one backend per board()');binding=given},
    async close(){const opened=opening;opening=null;await (await opened?.catch(()=>null))?.close()},
  }
}
