// Restore the jobs derived from durable Board state, not opaque provider queue records.
import { createServer,type A2Store } from 'experimental-a2/server'
import type { Surreal } from 'surrealdb'
import { leasesContract,LEASES_SESSION,schedulesContract,SCHEDULES_SESSION,type ScheduleEvent } from '../contract/contract.ts'
import { foldMessages,type MessagesState } from '../contract/folds.ts'
import type { BoardEvent } from '../contract/events.ts'
import { foldSchedules,MAX_HOP_MS,type SchedulesState } from '../server/schedules.ts'
import { surrealScheduler } from './scheduler.ts'

const contracts=new Set(['board','board-access','board-registry','board-schemas','board-inbox','board-watch','board-schedules','board-leases'])

/** The source is offline. Persist timers and wakes before making the destination available. */
export async function recoverJobs(db:Surreal,store:A2Store,sessions:Iterable<string>,now=Date.now()) {
  const scheduler=surrealScheduler(db)
  let recovered=0
  try {
    const scheduleEvents=await store.read(schedulesContract.name+'\u001f'+SCHEDULES_SESSION)
    const schedules=scheduleEvents.reduce((state,event)=>foldSchedules(state,event as unknown as ScheduleEvent),{byId:{},takeover:null} as SchedulesState)
    const scheduleServer=createServer({contract:schedulesContract,store,scheduler})
    // Timers are routed to the new deployment. Board's own idempotency and lane
    // consumer fence make overlapping source-era deliveries harmless.
    const sends=process.env.VERCEL_DEPLOYMENT_ID?SCHEDULES_SESSION+':'+process.env.VERCEL_DEPLOYMENT_ID:SCHEDULES_SESSION
    for(const schedule of Object.values(schedules.byId)){
      if(schedule.next===null)continue
      const at=schedule.next
      await scheduleServer.session(sends).schedule('migration-'+schedule.id+'-'+schedule.sent,{at:new Date(Math.max(Date.now(),Math.min(at,now+MAX_HOP_MS)))},{type:'schedule.due',payload:{id:schedule.id,n:schedule.sent,at}})
      recovered++
    }
    const messages=(await store.read('board\u001fboard')).reduce((state,event)=>foldMessages(state,event as BoardEvent),{byId:{},replies:{}} as MessagesState)
    const leaseServer=createServer({contract:leasesContract,store,scheduler})
    for(const message of Object.values(messages.byId)){
      const task=message.task
      if(!task||task.state!=='claimed'||!task.claim||message.deleted)continue
      const at=Date.parse(task.claim.until)
      await leaseServer.session(LEASES_SESSION).schedule('migration-lease-'+message.id+'-'+task.epoch+'-'+at,{at:new Date(Math.max(Date.now(),at))},{type:'lease.due',payload:{id:message.id,epoch:task.epoch,at}})
      recovered++
    }
    for(const raw of sessions){
      const split=raw.indexOf('\u001f')
      if(split<1)continue
      const contract=raw.slice(0,split)
      if(!contracts.has(contract))continue
      const cursors=(await store.cursors(raw)).filter(c=>c.head!==null&&c.failedAt===null)
      if(!cursors.length)continue
      const dueAt=Math.min(...cursors.map(c=>Math.max(now,c.claimExpiresAt?.getTime()??now)))
      await scheduler.schedule({version:1,kind:'drain',contract,sessionId:raw.slice(split+1),dueAt})
      recovered++
    }
    return recovered
  }finally{scheduler.stop();await scheduler.settled()}
}
