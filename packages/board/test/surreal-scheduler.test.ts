import { expect,it,vi } from 'vitest'
import { openSurreal } from '../src/backend-surreal/connection.ts'
import { surrealScheduler } from '../src/backend-surreal/scheduler.ts'
it('persists future work through scheduler restart and deduplicates delivery across workers',async()=>{
 const db=await openSurreal({url:'mem://'},'scheduler')
 const called=vi.fn(async()=>({settled:true}))
 const first=surrealScheduler(db,{pollMs:10})
 first.handler({contract:{name:'test'},drain:called})
 const task={version:1 as const,kind:'drain' as const,contract:'test',sessionId:'board',dueAt:Date.now()+200}
 await first.schedule(task)
 first.stop();await first.settled()
 const a=surrealScheduler(db,{pollMs:10}),b=surrealScheduler(db,{pollMs:10})
 try{
  a.handler({contract:{name:'test'},drain:called});b.handler({contract:{name:'test'},drain:called})
  await Promise.all([a.schedule(task),b.schedule(task)])
  await vi.waitFor(()=>expect(called).toHaveBeenCalledTimes(1),{timeout:30000})
  await new Promise(r=>setTimeout(r,150))
  expect(called).toHaveBeenCalledTimes(1)
 }finally{a.stop();b.stop();await Promise.all([a.settled(),b.settled()]);await db.close()}
},10000)

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
it.skipIf(!process.env.SURREAL_TEST_URL)('reclaims a durable scheduler job after a process is killed while holding its lease',async()=>{
 const url=process.env.SURREAL_TEST_URL!
 const name='killed-'+crypto.randomUUID()
 const module=(path:string)=>JSON.stringify(pathToFileURL(join(import.meta.dirname,'../src/backend-surreal',path)).href)
 const script=`
const {openSurreal}=await import(${module('connection.ts')});
const {surrealScheduler}=await import(${module('scheduler.ts')});
const db=await openSurreal({url:${JSON.stringify(url)}},${JSON.stringify(name)});
const scheduler=surrealScheduler(db,{pollMs:10,leaseMs:500});
const keep=setInterval(()=>{},1000);
scheduler.handler({contract:{name:'test'},drain:async()=>{console.log('CLAIMED');await new Promise(()=>{})}});
await scheduler.schedule({version:1,kind:'drain',contract:'test',sessionId:'board',dueAt:Date.now()});
`
 const child=spawn(process.execPath,['--input-type=module','-e',script],{stdio:['ignore','pipe','pipe']})
 let output=''
 child.stdout.on('data',d=>output+=d)
 child.stderr.on('data',d=>output+=d)
 const exited=once(child,'exit')
 try{
  await vi.waitFor(()=>expect(output).toContain('CLAIMED'),{timeout:30000})
  child.kill('SIGKILL')
  await exited
  const db=await openSurreal({url},name)
  const second=surrealScheduler(db,{pollMs:10,leaseMs:500})
  const called=vi.fn(async()=>({settled:true}))
  try{
   second.handler({contract:{name:'test'},drain:called})
   await vi.waitFor(()=>expect(called).toHaveBeenCalledTimes(1),{timeout:30000})
   await new Promise(r=>setTimeout(r,100))
   const [jobs]=await db.query<[{attempts:number;status:string}[]]>('SELECT attempts,status FROM board_jobs;')
   expect(jobs).toEqual([{attempts:2,status:'done'}])
  }finally{second.stop();await second.settled();await db.close()}
 }finally{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited}}
},120000)
