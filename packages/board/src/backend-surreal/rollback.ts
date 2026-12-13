import { deserialize } from 'node:v8'
import { createHash,randomUUID } from 'node:crypto'
import { link,open,rm } from 'node:fs/promises'
import { DatabaseSync,type SQLInputValue } from 'node:sqlite'
import type { StoredEvent,SchedulerTask } from 'experimental-a2/server'
import type { RecordId,Surreal } from 'surrealdb'
import type { PgPool } from '../store/postgres-db.ts'
import { postgresStore } from '../store/postgres.ts'
import { sqlite } from '../store/sqlite.ts'
import type { BoardStore } from '../store/types.ts'
import type { BoardEvent } from '../contract/events.ts'
import { emptyState } from './a2-transition.ts'
import { readPostgres,readSqlite,type SqlSnapshot } from './migrate.ts'

type Row=Record<string,unknown>
type State=ReturnType<typeof emptyState>
const tables=['a2_events','a2_cursors','a2_lane_events','a2_snapshots','a2_snapshot_history','a2_snapshot_pins','a2_clears','a2_presence'] as const
const jsonFields=new Set(['payload','cause','types','returned_event_ids','state','value'])
const requiredJson=new Set(['payload','state','value'])
const millis=(date:Date|null)=>date?.getTime()??null
const quote=(column:string)=>'"'+column.replaceAll('"','""')+'"'
const decode=<T>(data:string)=>deserialize(Buffer.from(data,'base64')) as T
const stable=(value:unknown)=>JSON.stringify(value,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v)
const hash=(value:unknown)=>createHash('sha256').update(stable(value)).digest('hex')
const ordered=(rows:Row[])=>rows.map(row=>stable(row)).sort()
const numbers=new Set(['idx','created_at','position','head','epoch','attempt_count','first_claimed_at','last_claimed_at','claim_expires_at','failure_count','last_failed_at','last_failed_attempt','failed_at','completed_idx','completed_attempt','up_to_index','updated_at','event_index','clear_index','seen','at','expires_at'])
const normalized=(snapshot:SqlSnapshot)=>Object.fromEntries(tables.map(table=>[table,ordered(snapshot[table].map(row=>Object.fromEntries(Object.entries(row).filter(([key])=>key!=='epoch').map(([key,value])=>[key,value==null?value:numbers.has(key)?Number(value):key==='done'?Boolean(value):value]))))]))
const fullDigest=(snapshot:SqlSnapshot,jobs:unknown)=>hash({snapshot:normalized(snapshot),jobs})
const date=(n:unknown)=>new Date(Number(n))
export type RollbackBundle={
 snapshot:SqlSnapshot
 pendingJobs:{task:SchedulerTask;availableAt:number;attempts:number;error?:string}[]
 digest:string
}

/** Read the offline source in one database snapshot; no source writes. */
export async function exportSurreal(db:Surreal):Promise<RollbackBundle>{
 const [info]=await db.query<[{tables:Record<string,unknown>}]>('INFO FOR DB;')
 if(Object.hasOwn(info.tables,'board_migration')){
  const [guard]=await db.query<[{status:string}|undefined]>('SELECT * FROM ONLY board_migration:import;')
  if(guard&&guard.status!=='verified')throw new Error('Cannot export an incomplete migration')
 }
 const jobs=Object.hasOwn(info.tables,'board_jobs')
 const results=await db.query('BEGIN TRANSACTION; SELECT id,state FROM board_a2_sessions; SELECT data FROM board_a2_events; '+(jobs?'SELECT payload,due_at,lease_until,attempts,error FROM board_jobs WHERE status="pending"; ':'')+'COMMIT TRANSACTION;')
 const snapshot=Object.fromEntries(tables.map(t=>[t,[] as Row[]])) as SqlSnapshot
 const states=results[1] as {id:RecordId;state:string}[]
 const events=(results[2] as {data:string}[]).map(r=>decode<StoredEvent>(r.data)).sort((a,b)=>a.sessionId.localeCompare(b.sessionId)||a.index-b.index)
 for(const e of events)snapshot.a2_events.push({session_id:e.sessionId,idx:e.index,event_type:e.type,payload:e.payload,event_id:e.id,created_at:e.createdAt.getTime(),cause:e.cause})
 for(const record of states){
  const raw=String(record.id.id)
  const state=decode<State>(record.state)
  const log=state.sessions.get(raw),clear=log?.clearIndex??0
  if(clear)snapshot.a2_clears.push({session_id:raw,clear_index:clear})
  for(const [session,cursors] of state.cursors){
   for(const [key,c] of cursors){
    const cursorKey=key.slice(c.consumer.length+1)
    const latest=[...c.completions.entries()].sort(([a],[b])=>b-a)[0]
    // SQL stores one active epoch per cursor. A stale pre-clear epoch is not
    // observable; a live cursor's current epoch must be after the clear marker.
    const epoch=Math.max(clear+1,c.kind==='event'?(c.head??c.position):c.kind==='lane'?(c.queue[0]??c.position):clear+1)
    const d=c.dispatch
    snapshot.a2_cursors.push({
     session_id:session,consumer:c.consumer,cursor_key:cursorKey,epoch,lane:c.lane,kind:c.kind,position:c.position,head:c.head,types:c.types,
     attempt_count:d.attemptCount,first_claimed_at:millis(d.firstClaimedAt),last_claimed_at:millis(d.lastClaimedAt),claim_holder:d.claimHolder,claim_expires_at:millis(d.claimExpiresAt),
     failure_count:d.failureCount,last_failed_at:millis(d.lastFailedAt),last_failed_attempt:d.lastFailedAttempt,last_error:d.lastError,failed_at:millis(d.failedAt),
     completed_idx:latest?.[0]??null,completed_attempt:latest?.[1].attempt??null,returned_event_ids:latest?.[1].returnedEventIds??null
    })
    if(c.kind==='lane'){
     if(c.lane===null)throw new Error('Invalid lane cursor')
     for(const [i,idx] of c.queue.entries()){
      const completion=c.completions.get(idx)
      snapshot.a2_lane_events.push({session_id:session,consumer:c.consumer,lane:c.lane,idx,done:i<c.queued,completed_attempt:completion?.attempt??null,returned_event_ids:completion?.returnedEventIds??null})
     }
    }
   }
  }
  const prefix=raw+'\u0000'
  for(const [key,s] of state.snapshots){
   if(!key.startsWith(prefix))throw new Error('Unexpected snapshot session')
   snapshot.a2_snapshots.push({session_id:raw,reducer_name:key.slice(prefix.length),up_to_index:s.index,state:s.state,updated_at:s.updatedAt.getTime()})
  }
  for(const [key,s] of state.historicalSnapshots){
   if(!key.startsWith(prefix))throw new Error('Unexpected historical snapshot session')
   const reducer=key.slice(prefix.length,key.lastIndexOf('\u0000'))
   snapshot.a2_snapshot_history.push({session_id:raw,reducer_name:reducer,up_to_index:s.index,state:s.state,updated_at:s.updatedAt.getTime()})
  }
  for(const [key,pins] of state.snapshotPins){
   const tail=key.slice(prefix.length),first=tail.indexOf('\u0000'),last=tail.lastIndexOf('\u0000')
   if(!key.startsWith(prefix)||first===last)throw new Error('Invalid snapshot pin')
   for(const pin of pins){
    if(!pin.startsWith(prefix))throw new Error('Unexpected checkpoint session')
    snapshot.a2_snapshot_pins.push({session_id:raw,consumer:tail.slice(0,first),cursor_key:tail.slice(first+1,last),event_index:Number(tail.slice(last+1)),reducer_name:pin.slice(prefix.length,pin.lastIndexOf('\u0000')),up_to_index:Number(pin.slice(pin.lastIndexOf('\u0000')+1))})
   }
  }
  for(const [ns,participants] of state.presenceRows)for(const [participant,fields] of participants)for(const [field,p] of fields){
   snapshot.a2_presence.push({ns,participant,field,value:p.value,seen:p.seen,at:p.at.getTime(),expires_at:p.expiresAt.getTime()})
  }
 }
 const pendingJobs=jobs?(results[3] as {payload:string;due_at:number;lease_until:number;attempts:number;error?:string}[]).map(j=>({task:JSON.parse(j.payload) as SchedulerTask,availableAt:Math.max(j.due_at,j.lease_until),attempts:j.attempts,...(j.error?{error:j.error}:{})})):[]
 return {snapshot,pendingJobs,digest:fullDigest(snapshot,pendingJobs)}
}

function value(column:string,v:unknown,sqliteMode:boolean):unknown{
 if(jsonFields.has(column))return v==null&&!requiredJson.has(column)?null:JSON.stringify(v)
 if(sqliteMode&&typeof v==='boolean')return v?1:0
 return v
}
function validateBundle(bundle:RollbackBundle){
 if(bundle.digest!==fullDigest(bundle.snapshot,bundle.pendingJobs))throw new Error('Rollback bundle digest mismatch')
 if(bundle.snapshot.a2_clears.some(r=>r.session_id==='board\u001fboard'))throw new Error('Cleared Board history needs explicit projection migration')
}
function boardEvent(r:Row):BoardEvent{
 return {id:String(r.event_id),index:Number(r.idx),type:r.event_type,payload:r.payload,createdAt:date(r.created_at),sessionId:'board'} as BoardEvent
}
async function projectAndVerify(bundle:RollbackBundle,store:BoardStore,read:()=>Promise<SqlSnapshot>){
 const board=bundle.snapshot.a2_events.filter(r=>r.session_id==='board\u001fboard').sort((a,b)=>Number(a.idx)-Number(b.idx))
 for(const row of board)await store.tables.apply(boardEvent(row))
 const expected=Number(board.at(-1)?.idx??0)
 if(await store.tables.position()!==expected)throw new Error('Rollback projection position mismatch')
 const actual=await read()
 if(fullDigest(actual,bundle.pendingJobs)!==bundle.digest)throw new Error('Rollback state digest mismatch')
 return {events:actual.a2_events.length,boardPosition:expected,pendingJobs:bundle.pendingJobs.length,digest:bundle.digest}
}

/** Publish a new SQLite file only after verifying it; never overwrite a file. */
export async function restoreSqlite(bundle:RollbackBundle,path:string){
 validateBundle(bundle)
 const temp=path+'.import-'+randomUUID()
 const handle=await open(temp,'wx',0o600);await handle.close()
 try{
  const init=sqlite({path:temp});await init.close()
  const db=new DatabaseSync(temp)
  try{
   db.exec('BEGIN IMMEDIATE')
   for(const table of tables){
    const rows=bundle.snapshot[table]
    if(!rows.length)continue
    const columns=Object.keys(rows[0]!).filter(k=>k!=='epoch')
    const statement=db.prepare('INSERT INTO '+table+' ('+columns.map(quote).join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')')
    for(const row of rows)statement.run(...columns.map(k=>value(k,row[k],true) as SQLInputValue))
   }
   db.exec('COMMIT')
  }catch(e){db.exec('ROLLBACK');throw e}finally{db.close()}
  const store=sqlite({path:temp})
  let result
  try{result=await projectAndVerify(bundle,store,()=>readSqlite(temp))}finally{await store.close()}
  // A hard link publishes the completed file atomically and fails if path exists.
  await link(temp,path)
  return result
 }finally{await Promise.all([temp,temp+'-wal',temp+'-shm'].map(p=>rm(p,{force:true})))}
}

/** Restore to a pre-provisioned, empty SQL database, with both backends stopped. */
export async function restorePostgres(bundle:RollbackBundle,pool:PgPool){
 validateBundle(bundle)
 const client=await pool.connect()
 try{
  await client.query('BEGIN')
  for(const table of [...tables,'board_messages','board_positions','board_versions','board_sync_threads']){
   const {rows}=await client.query('SELECT 1 FROM '+table+' LIMIT 1')
   if(rows.length)throw new Error('Rollback target is not empty: '+table)
  }
  for(const table of tables){
   const rows=bundle.snapshot[table]
   if(!rows.length)continue
   const columns=Object.keys(rows[0]!)
   for(let i=0;i<rows.length;i+=250){
    const batch=rows.slice(i,i+250)
    const args=batch.flatMap(row=>columns.map(k=>value(k,row[k],false)))
    const placeholders=batch.map((_,j)=>'('+columns.map((_,k)=>'$'+(j*columns.length+k+1)).join(',')+')')
    await client.query('INSERT INTO '+table+' ('+columns.map(quote).join(',')+') VALUES '+placeholders.join(','),args)
   }
  }
  await client.query('COMMIT')
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
 const store=postgresStore(pool)
 try{return await projectAndVerify(bundle,store,()=>readPostgres(pool))}finally{await store.close()}
}
