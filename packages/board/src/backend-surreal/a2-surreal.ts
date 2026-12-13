import { serialize, deserialize } from 'node:v8'
import { BoundExcluded, BoundIncluded, CallTerminatedError, ConnectionUnavailableError, UnexpectedConnectionError, RecordId, RecordIdRange, Table, type Surreal } from 'surrealdb'
import type { A2Store, Clock, StoredEvent } from 'experimental-a2/server'
import { emptyState, transition } from './a2-transition.ts'
import { withConflictRetry } from '../store/surreal-retry.ts'

type State = ReturnType<typeof emptyState>
type StateRow = { revision: number; state: string; clear_index?: number }
type EventRow = { data: string }
const encode = (v: unknown) => serialize(v).toString('base64')
const decode = <T>(s: string): T => deserialize(Buffer.from(s, 'base64')) as T
const key = (session: string) => new RecordId('board_a2_sessions', session)
const eventRange = (session: string, after = 0, through = Number.MAX_SAFE_INTEGER) =>
  new RecordIdRange('board_a2_events', new BoundExcluded([session, after]), new BoundIncluded([session, through]))

export const A2_SCHEMA = `
DEFINE TABLE IF NOT EXISTS board_a2_sessions SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS revision ON board_a2_sessions TYPE int;
DEFINE FIELD IF NOT EXISTS state ON board_a2_sessions TYPE string;
DEFINE FIELD IF NOT EXISTS clear_index ON board_a2_sessions TYPE option<int>;
DEFINE TABLE IF NOT EXISTS board_a2_events SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS data ON board_a2_events TYPE string;
DEFINE FIELD IF NOT EXISTS session_id ON board_a2_events TYPE string;
DEFINE FIELD IF NOT EXISTS event_id ON board_a2_events TYPE string;
DEFINE FIELD IF NOT EXISTS event_index ON board_a2_events TYPE int;
DEFINE FIELD IF NOT EXISTS event_type ON board_a2_events TYPE string;
DEFINE INDEX IF NOT EXISTS board_a2_event_ids ON board_a2_events FIELDS session_id,event_id;
`

/** Durable A2 adapter. Each operation computes the upstream A2 transition on one
 * consistent session snapshot, then commits the changed state and new immutable
 * event records with one CAS transaction. Competing instances re-read and retry. */
const initialized = new WeakMap<Surreal, Promise<unknown>>()
const writers = new WeakMap<Surreal, Map<string, Promise<void>>>()
async function serializeWrite<T>(db: Surreal, session: string, op: () => Promise<T>): Promise<T> {
  let queue = writers.get(db)
  if (!queue) { queue = new Map(); writers.set(db, queue) }
  const previous = queue.get(session) ?? Promise.resolve()
  let release!: () => void
  const own = new Promise<void>(resolve => { release = resolve })
  queue.set(session, own)
  await previous
  try { return await op() } finally {
    release()
    if (queue.get(session) === own) queue.delete(session)
  }
}
export function surrealA2(db: Surreal, options: { clock?: Clock } = {}): A2Store & { close(): Promise<void> } {
  let ready = initialized.get(db)
  if (!ready) { ready = withConflictRetry(() => Promise.resolve(db.query(A2_SCHEMA)),20); initialized.set(db, ready); ready.catch(() => initialized.delete(db)) }
  let closed = false
  const waiters = new Set<() => void>()
  let generation=0
  const wake = () => { generation++;for (const w of waiters) w() }
  const unsubscribe = db.subscribe('connected', wake)
  let live: Promise<Awaited<ReturnType<typeof db.live>> | null> | undefined
  const startLive = () => live ??= ready.then(async () => {
    try { const sub = await db.live(new Table('board_a2_events')); sub.subscribe(wake); return sub }
    catch { return null } // HTTP and any unavailable live transport use range polling.
  })
  // Immutable event prefixes can be reused between consistent snapshots. Only
  // the database decides the current revision and reclaim frontier. Cache size
  // is bounded; cold sessions use the same authoritative range query.
  const cache = new Map<string, {revision:number; events:StoredEvent[]; bytes:number}>()
  let cacheBytes = 0
  function forget(session:string) {
    cacheBytes -= cache.get(session)?.bytes ?? 0
    cache.delete(session)
  }
  function remember(session:string,revision:number,events:StoredEvent[],bytes:number) {
    if ((cache.get(session)?.revision ?? -1) > revision) return
    forget(session)
    if (events.length > 20_000 || bytes > 32*1024*1024) return
    cache.set(session,{revision,events,bytes})
    cacheBytes += bytes
    while (cache.size > 32 || cacheBytes > 32*1024*1024) forget(cache.keys().next().value!)
  }
  async function load(session: string, cold = false): Promise<{revision:number;state:State;events:StoredEvent[];previousState:string;bytes:number}> {
    await ready
    const prefix = cold ? undefined : cache.get(session)
    const after = prefix?.events.at(-1)?.index ?? 0
    const result = await db.query('BEGIN TRANSACTION; SELECT * FROM ONLY $key; SELECT * FROM $range; COMMIT TRANSACTION;', { key: key(session), range: eventRange(session,after) })
    const row = result[1] as StateRow | undefined
    const revision = row?.revision ?? 0
    const state = row ? decode<State>(row.state) : emptyState()
    const log = state.sessions.get(session)
    const offset = log?.offset ?? 0
    // A restore/replacement under the same connection must not reuse a future
    // prefix. Normal appends and reclamation only move revisions forward.
    if (prefix && revision < prefix.revision) { forget(session); return load(session,true) }
    const suffix = (result[2] as EventRow[]).map(e => decode<StoredEvent>(e.data)).sort((a,b)=>a.index-b.index)
    const events = [...(prefix?.events.filter(e=>e.index>offset) ?? []),...suffix.filter(e=>e.index>offset)]
    if (events.some((e,i)=>e.index!==offset+i+1)) {
      if (prefix) { forget(session);return load(session,true) }
      throw new Error('Noncontiguous A2 session history: '+session)
    }
    const bytes = (prefix?.bytes??0)+(result[2] as EventRow[]).reduce((sum,e)=>sum+e.data.length,0)
    remember(session,revision,events,bytes)
    if (log) { log.rows = [...events]; log.byEventId = new Map(events.map(e => [e.id,e])) }
    return { revision, state, events, previousState: row?.state ?? encode(emptyState()), bytes }
  }
  async function rangeRead(session:string,options?:Parameters<A2Store['read']>[1]) {
    await ready
    const after=Math.max(0,options?.afterIndex??0)
    const through=options?.throughIndex??Number.MAX_SAFE_INTEGER
    if(through<=after)return []
    const result=await db.query('BEGIN TRANSACTION; SELECT * FROM ONLY $key; SELECT * FROM $range; COMMIT TRANSACTION;', {key:key(session),range:eventRange(session,after,through)})
    const row=result[1] as StateRow|undefined
    const clear=row?.clear_index??(row?decode<State>(row.state).sessions.get(session)?.clearIndex??0:0)
    return (result[2] as EventRow[]).map(e=>decode<StoredEvent>(e.data)).filter(e=>e.index>=clear).sort((a,b)=>a.index-b.index)
  }
  async function read<T>(session: string, op: (store: A2Store) => Promise<T>): Promise<T> {
    const { state } = await load(session)
    return op(transition(options, state))
  }
  async function mutate<T>(session: string, op: (store: A2Store) => Promise<T>): Promise<T> {
    return serializeWrite(db, session, () => withConflictRetry(async () => {
      const { state, revision, events, previousState, bytes } = await load(session)
      const store = transition(options, state)
      const result = await op(store)
      const log = state.sessions.get(session)
      const previous = new Set(events.map(e => e.index))
      const current = new Set(log?.rows.map(e => e.index) ?? [])
      const added = (log?.rows ?? []).filter(e => !previous.has(e.index)).map(e => ({
        id: new RecordId('board_a2_events', [session,e.index]),
        data: encode(e), session_id: session, event_index: e.index, event_id: e.id, event_type: e.type,
      }))
      const removed = events.filter(e => !current.has(e.index)).map(e => new RecordId('board_a2_events',[session,e.index]))
      const committed = [...(log?.rows ?? [])]
      if (log) { log.rows = []; log.byEventId = new Map() }
      const encoded = encode(state)
      // A read-only outcome (busy, replay, settled) must not advance the CAS revision.
      if (!added.length && !removed.length && encoded === previousState) return result
      await db.query(`
BEGIN TRANSACTION;
LET $old = SELECT * FROM ONLY $key;
LET $rev = IF $old = NONE { 0 } ELSE { $old.revision };
IF $rev != $revision { THROW 'A2_TRANSACTION_CONFLICT'; };
FOR $e IN $added { CREATE $e.id CONTENT $e; };
FOR $r IN $removed { DELETE $r; };
UPSERT $key SET revision = $revision + 1, state = $state, clear_index=$clear;
COMMIT TRANSACTION;`, { key: key(session), revision, state: encoded, added, removed,clear:log?.clearIndex??0 })
      remember(session,revision+1,committed,bytes+added.reduce((sum,e)=>sum+e.data.length,0))
      if (added.length) wake()
      return result
    }, 20))
  }
  return {
    append: (s,e,o) => mutate(s, a => a.append(s,e,o)),
    clear: o => mutate(o.sessionId,a => a.clear!(o)),
    reclaim: s => mutate(s,a => a.reclaim!(s)),
    deadLetters: s => read(s,a => a.deadLetters!(s)),
    redrive: o => mutate(o.sessionId,a => a.redrive!(o)),
    wakeLog: o => mutate(o.sessionId,a => a.wakeLog(o)),
    cursors: s => read(s,a => a.cursors(s)),
    read: rangeRead,
    claimAvailable: o => mutate(o.sessionId,a => a.claimAvailable(o)),
    renewClaims: o => mutate(o.sessionId,a => a.renewClaims(o)),
    completeAttempt: o => mutate(o.sessionId,a => a.completeAttempt(o)),
    failAttempt: o => mutate(o.sessionId,a => a.failAttempt(o)),
    readState: (s,r,o) => read(s,a => a.readState(s,r,o)),
    readStates: (req,r) => Promise.all(req.map(o => read(o.sessionId,a => a.readState(o.sessionId,r,o)))),
    putSnapshots: (s,r,w) => mutate(s,a => a.putSnapshots(s,r,w)),
    presence: {
      set: (ns,p,v,m) => mutate('presence:'+ns,a => a.presence!.set(ns,p,v,m)),
      read: ns => read('presence:'+ns,a => a.presence!.read(ns)),
    },
    stream(s,o) {
      return { [Symbol.asyncIterator]() {
        let last = o?.startAfter ?? 0, stopped = false, release: (()=>void) | undefined
        let pollDelay=25
        return {
          async next() {
            await ready
            const subscription=await startLive()
            for (;;) {
              if (stopped || closed) return { done:true as const, value:undefined }
              const observed=generation
              try {
                const result = await db.query('BEGIN TRANSACTION; LET $clear = SELECT VALUE clear_index FROM ONLY $key; SELECT * FROM ONLY $key; SELECT * FROM $range WHERE event_index >= ($clear ?? 0) ORDER BY event_index ASC LIMIT 1; COMMIT TRANSACTION;', {key:key(s),range:eventRange(s,last)})
                if (stopped || closed) return {done:true as const,value:undefined}
                const head=result[2] as StateRow|undefined
                const clear=head?.clear_index??(head?decode<State>(head.state).sessions.get(s)?.clearIndex??0:0)
                if(last<clear-1){last=clear-1;continue}
                const rows=result[3] as EventRow[]
                if (rows[0]) { const e=decode<StoredEvent>(rows[0].data); last=e.index;pollDelay=25;return {done:false as const,value:e} }
              } catch (error) {
                if (stopped || closed) return {done:true as const,value:undefined}
                // Live notifications never replace the range cursor. A transient transport
                // interruption leaves the cursor untouched and the next query catches up.
                if (!(error instanceof CallTerminatedError || error instanceof ConnectionUnavailableError || error instanceof UnexpectedConnectionError)) throw error
                if (db.status === 'disconnected') throw error
              }
              if(generation!==observed){pollDelay=25;continue}
              await new Promise<void>(resolve => {
                const finish=()=>{clearTimeout(timer);waiters.delete(finish);release=undefined;resolve()}
                const timer=setTimeout(finish,subscription?100:pollDelay)
                release=finish; waiters.add(finish)
              })
              pollDelay=Math.min(500,pollDelay*2)
            }
          },
          async return() { stopped=true;release?.();return {done:true as const,value:undefined} },
        }
      } }
    },
    async close() { closed=true;cache.clear();cacheBytes=0;unsubscribe();wake();await (await live)?.kill().catch(()=>{}) },
  }
}
