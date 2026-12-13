import { describe, expect, it } from 'vitest'
import { openSurreal } from '../src/backend-surreal/connection.ts'
import { surrealA2 } from '../src/backend-surreal/a2-surreal.ts'
const url=process.env.SURREAL_TEST_URL
describe.skipIf(!url)('Surreal across real database connections',()=>{
  it('fences competing writers, persists causal work and tails through independent transports',async()=>{
    const name='cross-'+crypto.randomUUID()
    const da=await openSurreal({url},name)
    const db=await openSurreal({url:url!.replace(/^ws/,'http')},name)
    const a=surrealA2(da), b=surrealA2(db)
    const session='board'
    const stream=a.stream(session)[Symbol.asyncIterator]()
    const consumers=[{name:'consumer',log:{lane:'all',types:null,backfill:true}}]
    try{
      const watching=stream.next()
      const results=await Promise.allSettled(Array.from({length:25},(_,i)=>(i%2?a:b).append(session,[{id:'id'+i,type:'test',payload:{i}}],{ifLastIndex:0,consumers})))
      expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
      if(results.some(r=>r.status==='rejected'&&r.reason.code!=='LAST_INDEX_MISMATCH'))console.error(results.filter(r=>r.status==='rejected').map(r=>({code:r.reason.code,message:r.reason.message})))
      expect(results.filter(r=>r.status==='rejected').map(r=>r.reason.code)).toEqual(Array(24).fill('LAST_INDEX_MISMATCH'))
      expect((await watching).value?.index).toBe(1)
      const claim=await b.claimAvailable({sessionId:session,holder:'first',ttlMs:10000,consumers})
      expect(claim.outcome).toBe('claimed')
      await b.close(); await db.close()
      const reopened=await openSurreal({url},name)
      const c=surrealA2(reopened)
      try {
        expect((await c.cursors(session))[0]?.claimHolder).toBe('first')
        const pending=stream.next()
        expect((await c.completeAttempt({sessionId:session,consumer:'consumer',lane:'all',index:1,attempt:1,events:[{id:'child',type:'test',payload:{}}],consumers})).outcome).toBe('completed')
        expect((await pending).value?.id).toBe('child')
        expect((await a.read(session)).map(e=>e.index)).toEqual([1,2])
        const otherDb=await openSurreal({url},name+'-other')
        const other=surrealA2(otherDb)
        try {expect(await other.read(session)).toEqual([])} finally {await other.close();await otherDb.close()}
      } finally {await c.close();await reopened.close()}
    } finally {await stream.return?.();await a.close();await da.close();await b.close();await db.close().catch(()=>{})}
  },30000)
})

import { createServer, connect, type Socket } from 'node:net'
it.skipIf(!url)('catches up a live stream after its TCP connection is severed',async()=>{
 const endpoint=new URL(url!)
 const sockets=new Set<Socket>()
 let paused=false
 const proxy=createServer(client=>{
  if(paused){client.destroy();return}
  const target=connect(Number(endpoint.port),endpoint.hostname)
  sockets.add(client);sockets.add(target)
  client.on('error',()=>target.destroy());target.on('error',()=>client.destroy())
  client.on('close',()=>{sockets.delete(client);target.destroy()})
  target.on('close',()=>{sockets.delete(target);client.destroy()})
  client.pipe(target).pipe(client)
 })
 await new Promise<void>(resolve=>proxy.listen(0,'127.0.0.1',resolve))
 const addr=proxy.address()
 if(!addr||typeof addr==='string')throw new Error('proxy not listening')
 const name='reconnect-'+crypto.randomUUID()
 const readerDb=await openSurreal({url:'ws://127.0.0.1:'+addr.port},name)
 const writerDb=await openSurreal({url:url!},name)
 const reader=surrealA2(readerDb),writer=surrealA2(writerDb)
 const iterator=reader.stream('board')[Symbol.asyncIterator]()
 try{
  await writer.append('board',[{id:'one',type:'test',payload:{}}])
  expect((await iterator.next()).value?.id).toBe('one')
  const pending=iterator.next()
  void pending.catch(()=>{})
  paused=true
  for(const s of sockets)s.destroy()
  await writer.append('board',[{id:'two',type:'test',payload:{}},{id:'three',type:'test',payload:{}}])
  paused=false
  expect((await pending).value?.id).toBe('two')
  expect((await iterator.next()).value?.id).toBe('three')
 }finally{
  await iterator.return?.()
  await reader.close();await writer.close()
  await readerDb.close();await writerDb.close()
  for(const s of sockets)s.destroy()
  await new Promise<void>(resolve=>proxy.close(()=>resolve()))
 }
},120000)
