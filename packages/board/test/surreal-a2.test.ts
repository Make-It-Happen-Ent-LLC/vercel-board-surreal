import { describe, expect, it } from 'vitest'
import { openSurreal } from '../src/backend-surreal/connection.ts'
import { surrealA2 } from '../src/backend-surreal/a2-surreal.ts'
describe('Surreal A2 adapter', () => {
  it('persists causal attempts, idempotency and snapshots across store instances', async () => {
    const db = await openSurreal({ url: 'mem://' }, 'a2')
    try {
      const a = surrealA2(db), b = surrealA2(db)
      const consumers = [{ name: 'consumer', log: { lane: 'all', types: null, backfill: true } }]
      const input = [{ id: 'one', type: 'test', payload: { x: 1 } }]
      const first = await a.append('board', input, { ifLastIndex: 0, consumers })
      expect(await b.append('board', input, { ifLastIndex: 0, consumers })).toEqual(first)
      const claim = await b.claimAvailable({ sessionId: 'board', holder: 'b', ttlMs: 10000, consumers })
      expect(claim.outcome).toBe('claimed')
      if (claim.outcome !== 'claimed') throw new Error('no claim')
      const event = claim.events[0]!
      expect(event.attemptCount).toBe(1)
      expect((await a.claimAvailable({ sessionId: 'board', holder: 'a', ttlMs: 10000, consumers })).outcome).toBe('busy')
      await a.putSnapshots('board', 'fold', [{ index: 1, state: { x: 1 } }])
      expect((await b.readState('board', 'fold')).snapshot).toEqual({ index: 1, state: { x: 1 } })
      const completion = await a.completeAttempt({ sessionId: 'board', consumer: 'consumer', lane: 'all', index: 1, attempt: 1, events: [{ id: 'child', type: 'test', payload: {} }], consumers })
      expect(completion.outcome).toBe('completed')
      expect((await b.read('board')).map(e => e.id)).toEqual(['one', 'child'])
      expect((await b.completeAttempt({ sessionId: 'board', consumer: 'consumer', lane: 'all', index: 1, attempt: 1, events: [{ id: 'child', type: 'test', payload: {} }], consumers })).outcome).toBe('completed')
      expect(await b.read('other')).toEqual([])
    } finally { await db.close() }
  })
  it('serializes competing conditional appends', async () => {
    const db = await openSurreal({ url: 'mem://' }, 'a2-race')
    try {
      const stores = [surrealA2(db), surrealA2(db)]
      const results = await Promise.allSettled(Array.from({length:25}, (_, i) => stores[i%2]!.append('board', [{id:'id'+i, type:'test', payload:{}}], {ifLastIndex:0})))
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter(r => r.status === 'rejected').map(r => r.reason.code)).toEqual(Array(24).fill('LAST_INDEX_MISMATCH'))
      expect(await stores[0]!.read('board')).toHaveLength(1)
    } finally { await db.close() }
  })
})

it('refreshes a warm history across another writer, clear, reclaim and reuse of an event ID',async()=>{
 const db=await openSurreal({url:'mem://'},'history-cache')
 const a=surrealA2(db), b=surrealA2(db)
 try{
  const first=Array.from({length:600},(_,i)=>({id:'e'+i,type:'test',payload:{i}}))
  await a.append('session',first)
  expect(await a.read('session',{afterIndex:595,throughIndex:598})).toHaveLength(3)
  await b.append('session',[{id:'new',type:'test',payload:{}}])
  expect((await a.read('session',{afterIndex:600})).map(e=>e.id)).toEqual(['new'])
  await b.clear!({sessionId:'session',ifLastIndex:601})
  while(!(await b.reclaim!('session')).done){}
  await b.append('session',[{id:'e0',type:'test',payload:{reused:true}}])
  const rows=await a.read('session')
  expect(rows.map(e=>e.index)).toEqual([602,603])
  expect(rows[1]?.payload).toEqual({reused:true})
  expect((await a.readState('session','none')).events.map(e=>e.index)).toEqual([602,603])
  await a.append('session',[{id:'last',type:'test',payload:{}}],{ifLastIndex:603})
  expect((await b.read('session')).map(e=>e.index)).toEqual([602,603,604])
 }finally{await a.close();await b.close();await db.close()}
},120000)

it('starts a fresh stream at the clear marker even before old events are reclaimed',async()=>{
 const db=await openSurreal({url:'mem://'},'stream-clear')
 const a=surrealA2(db)
 try{
  await a.append('session',[{id:'old',type:'test',payload:{}}])
  await a.clear!({sessionId:'session',ifLastIndex:1})
  await a.append('session',[{id:'fresh',type:'test',payload:{}}])
  const stream=a.stream('session')[Symbol.asyncIterator]()
  try{
   expect((await stream.next()).value?.index).toBe(2)
   expect((await stream.next()).value?.id).toBe('fresh')
  }finally{await stream.return?.()}
 }finally{await a.close();await db.close()}
})
