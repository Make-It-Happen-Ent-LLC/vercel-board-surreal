import { expect,it } from 'vitest'
import { board } from './harness.ts'
import { surreal } from '../src/backend-surreal/index.ts'
import { openSurreal } from '../src/backend-surreal/connection.ts'
import { surrealA2 } from '../src/backend-surreal/a2-surreal.ts'
it('commits a 100-task dependency chain and replays the same batch, then fences 25 simultaneous claims',async()=>{
 const url=process.env.SURREAL_TEST_URL??'mem://'
 const name='load-'+crypto.randomUUID()
 const backend=surreal({url})
 const team=board({backend,name})
 try{
  const plan=Array.from({length:100},(_,i)=>({key:'step-'+i,text:'step '+i,...(i?{needs:[{key:'step-'+(i-1)}]}:{})}))
  const first=await team.tasks.createMany('work',plan,{id:'load-plan'})
  expect(first).toHaveLength(100)
  expect(first[0]!.task?.state).toBe('ready')
  expect(first.slice(1).every(t=>t.task?.state==='waiting')).toBe(true)
  const replay=await team.tasks.createMany('work',plan,{id:'load-plan'})
  expect(replay.map(t=>t.id)).toEqual(first.map(t=>t.id))
  await expect(team.tasks.createMany('work',[{text:'different'}],{id:'load-plan'})).rejects.toMatchObject({status:409,code:'duplicate_id'})
  const results=await Promise.allSettled(Array.from({length:25},(_,i)=>team.as('worker-'+i).tasks.claim(first[0]!.id)))
  const winners=results.filter(r=>r.status==='fulfilled')
  expect(winners).toHaveLength(1)
  expect(results.filter(r=>r.status==='rejected').map(r=>r.reason.status)).toEqual(Array(24).fill(409))
  if(winners[0]?.status==='fulfilled')await winners[0].value.complete('done')
  expect((await team.thread(first[1]!.id)).message.task?.state).toBe('ready')
 }finally{await backend.close()}
},180000)
it('commits the maximum event batch through the production A2 adapter, not the prototype',async()=>{
 const db=await openSurreal({url:process.env.SURREAL_TEST_URL??'mem://'},'a2-batch-'+crypto.randomUUID())
 const a=surrealA2(db)
 try{
  const batch=Array.from({length:301},(_,i)=>({id:'event-'+i,type:'test',payload:{i}}))
  const first=await a.append('board',batch,{ifLastIndex:0})
  expect(first.events.map(e=>e.index)).toEqual(Array.from({length:301},(_,i)=>i+1))
  expect(await a.append('board',batch,{ifLastIndex:0})).toEqual(first)
  expect(await a.read('board')).toEqual(first.events)
 }finally{await a.close();await db.close()}
},120000)
