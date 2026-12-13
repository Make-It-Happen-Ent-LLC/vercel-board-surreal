import { createHash,randomUUID } from 'node:crypto'
import { RecordId,type Surreal } from 'surrealdb'
import { deliverSchedulerAppend,deliverSchedulerClear,type A2Scheduler,type SchedulerTask,type DrainableServer } from 'experimental-a2/server'
import { withConflictRetry } from '../store/surreal-retry.ts'

const SCHEMA=`
DEFINE TABLE IF NOT EXISTS board_jobs SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS payload ON board_jobs TYPE string;
DEFINE FIELD IF NOT EXISTS due_at ON board_jobs TYPE int;
DEFINE FIELD IF NOT EXISTS status ON board_jobs TYPE string;
DEFINE FIELD IF NOT EXISTS holder ON board_jobs TYPE option<string>;
DEFINE FIELD IF NOT EXISTS lease_until ON board_jobs TYPE int DEFAULT 0;
DEFINE FIELD IF NOT EXISTS attempts ON board_jobs TYPE int DEFAULT 0;
DEFINE FIELD IF NOT EXISTS error ON board_jobs TYPE option<string>;
DEFINE INDEX IF NOT EXISTS board_jobs_due ON board_jobs FIELDS status,due_at;
`
const readyByDb=new WeakMap<Surreal,Promise<unknown>>()
type Job={id:RecordId;payload:string;due_at:number;status:string;holder?:string;lease_until:number;attempts:number}
export type SurrealScheduler=A2Scheduler & {stop():void;settled():Promise<void>}
const keyOf=(t:SchedulerTask)=>new RecordId('board_jobs',createHash('sha256').update(JSON.stringify(t.kind==='drain'?[t.kind,t.contract,t.sessionId,t.dueAt]:[t.kind,t.contract,t.sessionId,t.id])).digest('hex'))

/** Durable queue with at-least-once delivery; upstream A2 owns idempotency and attempt fences. */
export function surrealScheduler(db:Surreal,{pollMs=50,leaseMs=30000,run=(f:()=>Promise<void>)=>f()}: {pollMs?:number;leaseMs?:number;run?:(f:()=>Promise<void>)=>Promise<void>}={}):SurrealScheduler {
  let ready=readyByDb.get(db)
  if(!ready){ready=withConflictRetry(() => Promise.resolve(db.query(SCHEMA)),20);readyByDb.set(db,ready);ready.catch(()=>readyByDb.delete(db))}
  let servers:readonly DrainableServer[]=[]
  let stopped=false
  let timer:ReturnType<typeof setTimeout>|undefined
  let active:Promise<void>|undefined
  const holder=randomUUID()
  async function deliver(task:SchedulerTask){
    const server=servers.find(s=>s.contract.name===task.contract)
    if(!server)throw new Error('Unknown scheduler contract '+task.contract)
    if(task.kind==='drain')await server.drain(task.sessionId)
    else if(task.kind==='append')await deliverSchedulerAppend(server,task)
    else await deliverSchedulerClear(server,task)
  }
  async function processOne(job:Job){
    const token=holder+':'+randomUUID()
    const claim=await withConflictRetry(async()=>{
      const r=await db.query(`BEGIN TRANSACTION;
LET $j=SELECT * FROM ONLY $rid;
IF $j.status='pending' AND $j.due_at <= $now AND $j.lease_until <= $now {
 UPDATE $rid SET holder=$claim_token,lease_until=$now+$lease,attempts+=1;
};
COMMIT TRANSACTION;
SELECT * FROM ONLY $rid;`,{rid:job.id,now:Date.now(),lease:leaseMs,claim_token:token})
      return r.at(-1) as Job|undefined
    })
    if(claim?.holder!==token)return
    let error:string|undefined
    let pending:Promise<unknown>=Promise.resolve()
    const heartbeat=setInterval(()=>{
      pending=pending.then(()=>db.query('UPDATE $rid SET lease_until=$until WHERE holder=$claim_token AND status="pending";',{rid:job.id,until:Date.now()+leaseMs,claim_token:token})).catch(e=>console.error('[board] scheduler lease renewal failed',e))
    },Math.max(10,Math.floor(leaseMs/3)))
    heartbeat.unref?.()
    try{await run(()=>deliver(JSON.parse(job.payload) as SchedulerTask))}
    catch(e){error=String((e as Error).message??e)}
    finally{clearInterval(heartbeat);await pending}
    if(error)await withConflictRetry(()=>Promise.resolve(db.query('UPDATE $rid SET holder=NONE,lease_until=0,due_at=$due,error=$error WHERE holder=$claim_token;', {rid:job.id,claim_token:token,due:Date.now()+Math.min(60000,1000*2**Math.min(claim.attempts,6)),error})))
    else await withConflictRetry(()=>Promise.resolve(db.query('UPDATE $rid SET holder=NONE,lease_until=0,status="done",error=NONE WHERE holder=$claim_token;',{rid:job.id,claim_token:token})))
  }
  async function tick(){
    await ready
    const [jobs]=await db.query<[Job[]]>('SELECT * FROM board_jobs WHERE status="pending" AND due_at <= $now AND lease_until <= $now ORDER BY due_at ASC LIMIT 16;', {now:Date.now()})
    for(const job of jobs){if(stopped)break;await processOne(job)}
  }
  function arm(delay=pollMs){
    if(stopped||!servers.length||timer||active)return
    timer=setTimeout(()=>{
      timer=undefined
      active=tick().catch(e=>console.error('[board] Surreal scheduler tick failed',e)).finally(()=>{active=undefined;arm()})
    },delay);timer.unref?.()
  }
  return {
    async schedule(task){
      await ready
      const rid=keyOf(task)
      await withConflictRetry(()=>Promise.resolve(db.query(`BEGIN TRANSACTION;
LET $job=SELECT * FROM ONLY $rid;
IF $job=NONE { CREATE $rid SET payload=$payload,due_at=$due,status='pending',lease_until=0,attempts=0; };
COMMIT TRANSACTION;`,{rid,payload:JSON.stringify(task),due:task.dueAt})))
      arm(0)
    },
    handler(...mounted){servers=mounted;arm(0);return async()=>new Response(null,{status:204})},
    stop(){stopped=true;if(timer)clearTimeout(timer);timer=undefined},
    async settled(){await active},
  }
}
