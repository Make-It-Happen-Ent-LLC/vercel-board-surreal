import { expect,it } from 'vitest'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freshPoolWithTables } from './postgres-harness.ts'
import { postgresStore } from '../src/store/postgres.ts'
import { sqlite } from '../src/store/sqlite.ts'
import { openSurreal } from '../src/backend-surreal/connection.ts'
import { surrealA2 } from '../src/backend-surreal/a2-surreal.ts'
import { migrateSql,readSqlite } from '../src/backend-surreal/migrate.ts'
import { exportSurreal,restoreSqlite,restorePostgres } from '../src/backend-surreal/rollback.ts'
import { mount,board } from './harness.ts'
import { surreal } from '../src/backend-surreal/index.ts'

it('reverses a migrated board including writes made after the first cutover',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'surreal-rollback-'))
 const path=join(dir,'original.db'),dest=join(dir,'rollback.db')
 const source=sqlite({path})
 const original=mount({store:source})
 const root=await original.post('ops','original root')
 await source.close()
 const url='surrealkv://'+join(dir,'target')
 try {
  let db=await openSurreal({url},null)
  try{await migrateSql(await readSqlite(path),db)}finally{await db.close()}
  const backend=surreal({url,dir})
  const current=board({backend})
  let expected:Awaited<ReturnType<typeof current.thread>>
  try{await current.reply(root.id,'new write after migration');expected=await current.thread(root.id)}finally{await backend.close()}
  db=await openSurreal({url},null)
  try {
   const exported=await exportSurreal(db)
   await restoreSqlite(exported,dest)
   await expect(restoreSqlite(exported,dest)).rejects.toThrow()
  }finally{await db.close()}
  const rollback=sqlite({path:dest})
  try{expect(await mount({store:rollback}).thread(root.id)).toEqual(expected!)}finally{await rollback.close()}
  const untouched=sqlite({path})
  try{expect((await mount({store:untouched}).thread(root.id)).replies).toEqual([])}finally{await untouched.close()}
 }finally{await rm(dir,{recursive:true,force:true})}
},180000)

it('restores live A2 cursor, completion and snapshot semantics into a fresh Postgres database',async()=>{
 const db=await openSurreal({url:'mem://'},'rollback-postgres')
 const log=surrealA2(db)
 const pool=await freshPoolWithTables()
 const target=postgresStore(pool)
 const session='rollback-test'
 const consumers=[{name:'worker',log:{lane:'all',types:null,backfill:true}}]
 try{
  await log.append(session,[{id:'first',type:'data',payload:{a:[null,1]}}],{consumers})
  await log.claimAvailable({sessionId:session,holder:'worker',ttlMs:60000,consumers})
  const completion={sessionId:session,consumer:'worker',lane:'all',index:1,attempt:1,events:[{id:'child',type:'data',payload:{}}],consumers}
  await log.completeAttempt(completion)
  await log.claimAvailable({sessionId:session,holder:'second',ttlMs:60000,consumers})
  await log.putSnapshots(session,'fold',[{index:1,state:{count:1}}])
  const exported=await exportSurreal(db)
  await restorePostgres(exported,pool)
  expect(await target.log.read(session)).toEqual(await log.read(session))
  expect(await target.log.cursors(session)).toEqual(await log.cursors(session))
  expect(await target.log.readState(session,'fold')).toEqual(await log.readState(session,'fold'))
  expect(await target.log.completeAttempt(completion)).toEqual(await log.completeAttempt(completion))
  await expect(restorePostgres(exported,pool)).rejects.toThrow(/not empty/)
 }finally{await target.close();await pool.end();await log.close();await db.close()}
},180000)

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
it('the migration CLI exits cleanly after persistent forward and reverse imports',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'surreal-rollback-cli-'))
 const source=join(dir,'source.db'),target=join(dir,'rollback.db')
 const initial=sqlite({path:source})
 const root=await mount({store:initial}).post('ops','CLI source')
 await initial.close()
 const env={...process.env,SURREAL_URL:'surrealkv://'+join(dir,'surreal')}
 const command=join(import.meta.dirname,'../scripts/migrate-to-surreal.ts')
 try{
  const run=promisify(execFile)
  const forward=await run(process.execPath,[command,'--sqlite',source,'--offline-confirmed'],{env,timeout:120000})
  expect(JSON.parse(forward.stdout).boardPosition).toBeGreaterThan(0)
  const backend=surreal({url:env.SURREAL_URL,dir})
  try{await board({backend}).reply(root.id,'new after CLI migration')}finally{await backend.close()}
  const reverse=await run(process.execPath,[command,'--from-surreal','--sqlite',target,'--offline-confirmed','--jobs-out',join(dir,'jobs.json')],{env,timeout:120000})
  expect(JSON.parse(reverse.stdout).boardPosition).toBeGreaterThan(JSON.parse(forward.stdout).boardPosition)
  const restored=sqlite({path:target})
  try{expect((await mount({store:restored}).thread(root.id)).replies.map(r=>r.text)).toEqual(['new after CLI migration'])}finally{await restored.close()}
 }finally{await rm(dir,{recursive:true,force:true})}
},180000)
