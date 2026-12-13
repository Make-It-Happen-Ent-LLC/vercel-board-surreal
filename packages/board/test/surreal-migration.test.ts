import { expect,it } from 'vitest'
import { freshPoolWithTables } from './postgres-harness.ts'
import { postgresStore } from '../src/store/postgres.ts'
import { openSurreal } from '../src/backend-surreal/connection.ts'
import { surrealA2 } from '../src/backend-surreal/a2-surreal.ts'
import { migrateSql, readPostgres } from '../src/backend-surreal/migrate.ts'
it('copies persisted events, causal completions, claims, snapshots and pending work from Postgres',async()=>{
 const pool=await freshPoolWithTables()
 const source=postgresStore(pool)
 const db=await openSurreal({url:'mem://'},'migration')
 const target=surrealA2(db)
 const session='test'
 const consumers=[{name:'consumer',log:{lane:'all',types:null,backfill:true}}]
 try{
  const events=[{id:'first',type:'test',payload:{nested:[null,'x']}}]
  await source.log.append(session,events,{consumers})
  const claim=await source.log.claimAvailable({sessionId:session,holder:'worker',ttlMs:60000,consumers})
  expect(claim.outcome).toBe('claimed')
  const completion={sessionId:session,consumer:'consumer',lane:'all',index:1,attempt:1,events:[{id:'child',type:'test',payload:{}}],consumers}
  await source.log.completeAttempt(completion)
  await source.log.claimAvailable({sessionId:session,holder:'second',ttlMs:60000,consumers})
  await source.log.putSnapshots(session,'reducer',[{index:1,state:{count:1}}])
  await source.log.append('other',Array.from({length:100},(_,i)=>({id:'event'+i,type:'test',payload:{i}})))
  const result=await migrateSql(await readPostgres(pool),db)
  expect(result.events).toBe(102)
  expect(await target.read(session)).toEqual(await source.log.read(session))
  expect(await target.cursors(session)).toEqual(await source.log.cursors(session))
  expect(await target.readState(session,'reducer')).toEqual(await source.log.readState(session,'reducer'))
  expect(await target.completeAttempt(completion)).toEqual(await source.log.completeAttempt(completion))
  expect(await target.read('other')).toEqual(await source.log.read('other'))
  await expect(migrateSql(await readPostgres(pool),db)).rejects.toThrow(/not empty/)
 }finally{await target.close();await db.close();await source.close()}
},180000)

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sqlite } from '../src/store/sqlite.ts'
import { readSqlite } from '../src/backend-surreal/migrate.ts'
import { surrealTables } from '../src/store/surreal-tables.ts'
import { mount, board } from './harness.ts'
import { surreal } from '../src/backend-surreal/index.ts'
it('migrates a real SQLite board, preserving thread and grant views across a persistent database reopen',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'surreal-migrate-'))
 const path=join(dir,'source.db')
 const url='surrealkv://'+join(dir,'destination')
 const source=sqlite({path})
 const original=mount({store:source})
 const root=await original.post('ops','original root')
 await original.reply(root.id,'reply with 100% literal search')
 await original.createGrant({principals:[{kind:'project',project:'prj_migration',environments:['production']}],can:{ops:['read']}})
 const expected=await original.thread(root.id)
 const grants=await original.grants()
 const before=await source.tables.position()
 await source.close()
 try {
  const db=await openSurreal({url},null)
  try{
   const result=await migrateSql(await readSqlite(path),db)
   expect(result.boardPosition).toBe(before)
   expect(await surrealTables(db).position()).toBe(before)
  }finally{await db.close()}
  const backend=surreal({url,dir})
  const migrated=board({backend})
  try{
   expect(await migrated.thread(root.id)).toEqual(expected)
   expect(await migrated.grants()).toEqual(grants)
   await migrated.reply(root.id,'post-migration reply')
   expect((await migrated.thread(root.id)).replies.map(r=>r.text)).toEqual(['reply with 100% literal search','post-migration reply'])
  }finally{await backend.close()}
 }finally{await rm(dir,{recursive:true,force:true})}
},180000)

it('migrates over 10,000 raw events without changing their IDs or dates',async()=>{
 const pool=await freshPoolWithTables()
 const source=postgresStore(pool)
 const db=await openSurreal({url:'mem://'},'large')
 const target=surrealA2(db)
 try{
  for(let i=0;i<10020;i+=300)await source.log.append('bulk',Array.from({length:Math.min(300,10020-i)},(_,j)=>({id:'evt-'+(i+j),type:'data',payload:{n:i+j}})))
  const result=await migrateSql(await readPostgres(pool),db)
  expect(result.events).toBe(10020)
  expect(await target.read('bulk')).toEqual(await source.log.read('bulk'))
 }finally{await target.close();await db.close();await source.close()}
},240000)

import { vi } from 'vitest'
import { fakeQueue,backgroundWork } from './queue.ts'
import { fsBlob } from '../src/server/blob.ts'
it('reconstructs pending schedule and task lease jobs, and preserves an attachment in an offline SQLite migration',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'surreal-timers-'))
 const path=join(dir,'source.db')
 const source=sqlite({path})
 const queue=fakeQueue()
 const bg=backgroundWork()
 const files=fsBlob(join(dir,'files'))
 const original=mount({store:source,scheduler:queue.scheduler,blob:files})
 let rootId:string, scheduleId:string, attachmentId:string
 try {
   const file=await original.upload({data:new TextEncoder().encode('offline attachment'),name:'proof.txt',type:'text/plain'})
   attachmentId=file.id
   const root=await original.post('ops',{text:'root',attachments:[file]})
   rootId=root.id
   const scheduled=await original.schedule({re:root.id},{text:'scheduled after migration',at:new Date(Date.now()+2000).toISOString()})
   scheduleId=scheduled.id
   const task=await original.tasks.create('ops','active task')
   await original.tasks.claim(task.task.id,{lease:30})
   await bg.settled()
   expect(queue.timers.some(t=>t.contract==='board-schedules')).toBe(true)
   expect(queue.timers.some(t=>t.contract==='board-leases')).toBe(true)
 }finally{await bg.settled();bg.stop();await source.close()}
 const url='surrealkv://'+join(dir,'target')
 try{
   const db=await openSurreal({url},null)
   try{
     const result=await migrateSql(await readSqlite(path),db,{blobs:{source:join(dir,'files'),destination:join(dir,'copied-files')}})
     expect(result.blobs?.files).toBeGreaterThanOrEqual(4)
     expect(result.recoveredJobs).toBeGreaterThanOrEqual(2)
     const [jobs]=await db.query<[{payload:string}[]]>('SELECT payload FROM board_jobs;')
     const tasks=jobs.map(j=>JSON.parse(j.payload))
     expect(tasks.some(t=>t.contract==='board-schedules'&&t.kind==='append')).toBe(true)
     expect(tasks.some(t=>t.contract==='board-leases'&&t.kind==='append')).toBe(true)
   }finally{await db.close()}
   const backend=surreal({url,blob:fsBlob(join(dir,'copied-files'))})
   const migrated=board({backend})
   try{
    const response=await migrated.download(attachmentId!)
    expect(await response.text()).toBe('offline attachment')
    await vi.waitFor(async()=>{
     expect((await migrated.thread(rootId!)).replies.map(r=>r.text)).toEqual(['scheduled after migration'])
     expect((await migrated.schedules({all:true})).find(s=>s.id===scheduleId!)?.state).toBe('done')
    },{timeout:60000,interval:100})
    expect((await migrated.thread(rootId!)).replies).toHaveLength(1)
   }finally{await backend.close()}
 }finally{await rm(dir,{recursive:true,force:true})}
},120000)

import { copyLocalBlobs } from '../src/backend-surreal/blob-migration.ts'
it('copies local blob bytes and metadata, verifies hashes, and refuses to overwrite different bytes',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'surreal-blob-copy-'))
 const source=fsBlob(join(dir,'source')),dest=fsBlob(join(dir,'dest'))
 try{
  await source.put('board/attachments/file',new TextEncoder().encode('proof'),'text/plain')
  const result=await copyLocalBlobs(join(dir,'source'),join(dir,'dest'))
  expect(result.files).toBe(2)
  expect(await dest.get('board/attachments/file')).toEqual(await source.get('board/attachments/file'))
  expect(await copyLocalBlobs(join(dir,'source'),join(dir,'dest'))).toEqual(result)
  await dest.put('board/attachments/file',new TextEncoder().encode('different'),'text/plain')
  await expect(copyLocalBlobs(join(dir,'source'),join(dir,'dest'))).rejects.toThrow(/conflict/)
  expect(new TextDecoder().decode((await dest.get('board/attachments/file'))!.data as Uint8Array)).toBe('different')
 }finally{await rm(dir,{recursive:true,force:true})}
})
