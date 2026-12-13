import { createHash } from 'node:crypto'
import { serialize } from 'node:v8'
import { RecordId, type Surreal } from 'surrealdb'
import type { StoredEvent } from 'experimental-a2/server'
import type { PgPool } from '../store/postgres-db.ts'
import { surrealTables } from '../store/surreal-tables.ts'
import type { BoardEvent } from '../contract/events.ts'
import { A2_SCHEMA, surrealA2 } from './a2-surreal.ts'
import { emptyState } from './a2-transition.ts'
import { recoverJobs } from './recover-jobs.ts'
import { copyLocalBlobs } from './blob-migration.ts'
import { withConflictRetry } from '../store/surreal-retry.ts'

type Row = Record<string, unknown>
const names = ['a2_events','a2_cursors','a2_lane_events','a2_snapshots','a2_snapshot_history','a2_snapshot_pins','a2_clears','a2_presence'] as const
type Name = typeof names[number]
export type SqlSnapshot = Record<Name,Row[]>
export async function readPostgres(pool: PgPool): Promise<SqlSnapshot> {
  const c=await pool.connect()
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const rows={} as SqlSnapshot
    for(const table of names)rows[table]=(await c.query('SELECT * FROM '+table)).rows
    await c.query('COMMIT')
    return rows
  } catch(e) { await c.query('ROLLBACK').catch(()=>{});throw e }
  finally { c.release() }
}
export async function readSqlite(path: string): Promise<SqlSnapshot> {
  const { DatabaseSync }=await import('node:sqlite')
  const db=new DatabaseSync(path,{readOnly:true})
  const jsonFields=new Set(['payload','cause','types','returned_event_ids','state','value'])
  try {
    db.exec('BEGIN')
    const out={} as SqlSnapshot
    for(const table of names)out[table]=db.prepare('SELECT * FROM '+table).all().map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,jsonFields.has(k)&&typeof v==='string'?JSON.parse(v):v])))
    db.exec('COMMIT')
    return out
  } finally {db.close()}
}
type State=ReturnType<typeof emptyState>
type Cursor=NonNullable<ReturnType<State['cursors']['get']>> extends Map<string,infer C>?C:never
const str=(v:unknown)=>String(v)
const num=(v:unknown)=>{const n=Number(v);if(!Number.isSafeInteger(n))throw new Error('Invalid integer in SQL snapshot');return n}
const nullable=(v:unknown)=>v==null?null:num(v)
const date=(v:unknown)=>v==null?null:new Date(num(v))
const text=(v:unknown)=>v==null?null:str(v)
const enc=(v:unknown)=>serialize(v).toString('base64')
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x)).digest('hex')
const zero=()=>({firstClaimedAt:null,lastClaimedAt:null,attemptCount:0,claimHolder:null,claimExpiresAt:null,failureCount:0,lastFailedAt:null,lastFailedAttempt:null,lastError:null,failedAt:null})
const stateKey=(session:string,reducer:string)=>session+'\u0000'+reducer
const pinKey=(session:string,consumer:string,cursor:string,index:number)=>session+'\u0000'+consumer+'\u0000'+cursor+'\u0000'+index

/** Offline, read-only source import. Refuse to merge into an existing destination. */
export async function migrateSql(source:SqlSnapshot,db:Surreal,options:{blobs?:{source:string;destination:string}}={}) {
  await withConflictRetry(()=>Promise.resolve(db.query(A2_SCHEMA)),20)
  await withConflictRetry(()=>Promise.resolve(db.query('DEFINE TABLE IF NOT EXISTS board_migration SCHEMAFULL; DEFINE FIELD IF NOT EXISTS status ON board_migration TYPE string; DEFINE FIELD IF NOT EXISTS digest ON board_migration TYPE string;')),20)
  const fingerprint=digest(source)
  await withConflictRetry(()=>Promise.resolve(db.query(`
BEGIN TRANSACTION;
IF (SELECT VALUE id FROM board_a2_sessions LIMIT 1) != [] OR (SELECT VALUE id FROM board_a2_events LIMIT 1) != [] OR (SELECT VALUE id FROM board_migration LIMIT 1) != [] { THROW 'migration target is not empty'; };
CREATE board_migration:import SET status='importing', digest=$fingerprint;
COMMIT TRANSACTION;`,{fingerprint})),20)
  const sessions=new Map<string,State>()
  const stateFor=(id:string)=>{let s=sessions.get(id);if(!s){s=emptyState();sessions.set(id,s)}return s}
  const clears=new Map(source.a2_clears.map(r=>[str(r.session_id),num(r.clear_index)]))
  const groups=new Map<string,StoredEvent[]>()
  for(const r of source.a2_events){
    const sessionId=str(r.session_id)
    const list=groups.get(sessionId)??[]
    list.push({sessionId,index:num(r.idx),id:str(r.event_id),type:str(r.event_type),payload:r.payload,createdAt:date(r.created_at)!,cause:(r.cause??null) as StoredEvent['cause']})
    groups.set(sessionId,list)
  }
  for(const [id,events] of groups){
    events.sort((a,b)=>a.index-b.index)
    const clearIndex=clears.get(id)??0
    const offset=events[0]!.index-1
    if(events.some((e,i)=>e.index!==offset+i+1)||offset>Math.max(0,clearIndex-1))throw new Error('Noncontiguous source log: '+id+'; retain source and repair before migration')
    stateFor(id).sessions.set(id,{rows:[],byEventId:new Map(),offset,clearIndex})
  }
  for(const id of clears.keys())if(!groups.has(id))throw new Error('Missing clear marker: '+id)
  const latest=new Map<string,Row>()
  for(const r of source.a2_cursors){
    const key=JSON.stringify([r.session_id,r.consumer,r.cursor_key])
    const old=latest.get(key)
    if(!old||num(r.epoch??0)>num(old.epoch??0))latest.set(key,r)
  }
  for(const r of latest.values()){
    const id=str(r.session_id),consumer=str(r.consumer),lane=text(r.lane),key=str(r.cursor_key),kind=str(r.kind) as Cursor['kind']
    const clear=clears.get(id)??0
    let position=num(r.position),head=nullable(r.head)
    const reset=kind==='log'&&num(r.epoch??(clear+1))<=clear
    if(reset){position=Math.max(position,clear);head=null}
    if(kind!=='log'&&((head!==null&&head<=clear)||(head===null&&position<=clear)))continue
    const completions=new Map<number,{attempt:number;returnedEventIds:string[]}>()
    if(!reset&&r.completed_idx!=null&&r.completed_attempt!=null)completions.set(num(r.completed_idx),{attempt:num(r.completed_attempt),returnedEventIds:(r.returned_event_ids??[]) as string[]})
    const laneRows=kind==='lane'?source.a2_lane_events.filter(x=>x.session_id===r.session_id&&x.consumer===r.consumer&&x.lane===r.lane&&num(x.idx)>clear).sort((a,b)=>num(a.idx)-num(b.idx)):[]
    for(const x of laneRows)if(x.completed_attempt!=null)completions.set(num(x.idx),{attempt:num(x.completed_attempt),returnedEventIds:(x.returned_event_ids??[]) as string[]})
    const queue=laneRows.map(x=>num(x.idx))
    const queued=head===null?queue.length:queue.indexOf(head)
    if(kind==='lane'&&queued<0)throw new Error('Missing lane head: '+id)
    const cursor:Cursor={consumer,lane,kind,position,head,queue,queued:Math.max(queued,0),completions,types:(r.types??null) as string[]|null,dispatch:reset?zero():{
      firstClaimedAt:date(r.first_claimed_at),lastClaimedAt:date(r.last_claimed_at),attemptCount:num(r.attempt_count),claimHolder:text(r.claim_holder),claimExpiresAt:date(r.claim_expires_at),failureCount:num(r.failure_count),lastFailedAt:date(r.last_failed_at),lastFailedAttempt:nullable(r.last_failed_attempt),lastError:text(r.last_error),failedAt:date(r.failed_at)
    }}
    const s=stateFor(id);const map=s.cursors.get(id)??new Map();map.set(consumer+'\u0000'+key,cursor);s.cursors.set(id,map)
  }
  for(const r of source.a2_snapshots){const id=str(r.session_id);stateFor(id).snapshots.set(stateKey(id,str(r.reducer_name)),{index:num(r.up_to_index),state:r.state,updatedAt:date(r.updated_at)!})}
  for(const r of source.a2_snapshot_history){const id=str(r.session_id);stateFor(id).historicalSnapshots.set(stateKey(id,str(r.reducer_name))+'\u0000'+num(r.up_to_index),{index:num(r.up_to_index),state:r.state,updatedAt:date(r.updated_at)!})}
  for(const r of source.a2_snapshot_pins){
    const id=str(r.session_id),s=stateFor(id)
    const pin=pinKey(id,str(r.consumer),str(r.cursor_key),num(r.event_index))
    const checkpoint=stateKey(id,str(r.reducer_name))+'\u0000'+num(r.up_to_index)
    const set=s.snapshotPins.get(pin)??new Set();set.add(checkpoint);s.snapshotPins.set(pin,set)
    s.snapshotPinCounts.set(checkpoint,(s.snapshotPinCounts.get(checkpoint)??0)+1)
  }
  for(const r of source.a2_presence){
    const ns=str(r.ns),s=stateFor('presence:'+ns),p=str(r.participant)
    const participants=s.presenceRows.get(ns)??new Map(),fields=participants.get(p)??new Map()
    fields.set(str(r.field),{value:r.value,seen:num(r.seen),at:date(r.at)!,expiresAt:date(r.expires_at)!})
    participants.set(p,fields);s.presenceRows.set(ns,participants)
  }
  for(const [id,state] of sessions){
    const events=groups.get(id)??[]
    for(let i=0;i<events.length;i+=500){
      const batch=events.slice(i,i+500).map(e=>({id:new RecordId('board_a2_events',[id,e.index]),data:enc(e),session_id:id,event_id:e.id,event_index:e.index,event_type:e.type}))
      await withConflictRetry(()=>Promise.resolve(db.query('BEGIN TRANSACTION; FOR $e IN $batch { CREATE $e.id CONTENT $e; }; COMMIT TRANSACTION;',{batch})),20)
    }
    await withConflictRetry(()=>Promise.resolve(db.create(new RecordId('board_a2_sessions',id)).content({revision:1,state:enc(state),clear_index:state.sessions.get(id)?.clearIndex??0})),20)
  }
  const tables=surrealTables(db)
  const board=groups.get('board\u001fboard')??[]
  for(const e of board){if(e.type==='a2.cleared')throw new Error('Board log clear needs explicit projection migration');await tables.apply({...e,sessionId:'board'} as BoardEvent)}
  const target=surrealA2(db)
  try{
    for(const [id,events] of groups){
      const active=events.filter(e=>e.index>=(clears.get(id)??0))
      if(digest(await target.read(id))!==digest(active))throw new Error('Event digest mismatch: '+id)
    }
    if(await tables.position()!==(board.at(-1)?.index??0))throw new Error('Projection position mismatch')
    const recoveredJobs=await recoverJobs(db,target,sessions.keys())
    const blobs=options.blobs?await copyLocalBlobs(options.blobs.source,options.blobs.destination):undefined
    await withConflictRetry(()=>Promise.resolve(db.query("UPDATE board_migration:import SET status='verified'")),20)
    return {events:source.a2_events.length,sessions:sessions.size,boardPosition:await tables.position(),digest:fingerprint,recoveredJobs,...(blobs?{blobs}:{})}
  }finally{await target.close()}
}
