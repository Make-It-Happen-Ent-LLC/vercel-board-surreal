import { describe, expect, it } from 'vitest'
import { databaseFor, openSurreal } from '../src/backend-surreal/connection.ts'
import { surrealA2 } from '../src/backend-surreal/a2-surreal.ts'
describe('Surreal event storage foundation', () => {
  it('isolates names, including default and explicit local', () => {
    expect(databaseFor('board', null)).not.toBe(databaseFor('board', 'local'))
    expect(databaseFor('board', 'Scratch')).toBe(databaseFor('board', 'scratch'))
    expect(databaseFor('board', 'a/b')).not.toBe(databaseFor('board', 'a-b'))
  })
  it('stores full batches, separates sessions and replays exact duplicates', async () => {
    const db = await openSurreal({ url: 'mem://' }, 'scratch')
    try {
      const log = surrealA2(db)
      expect((await log.read('board')).length).toBe(0)
      const events = Array.from({ length: 301 }, (_, i) => ({ id: 'id-' + i, type: 'test', payload: { nested: { 'a/b': [null, i] } } }))
      const first = await log.append('board', events, {ifLastIndex:0})
      expect(first.events.map(e => e.index)).toEqual(Array.from({ length: 301 }, (_, i) => i + 1))
      expect(await log.append('board', events, {ifLastIndex:0})).toEqual(first)
      expect(await log.read('board', {afterIndex:299,throughIndex:301})).toEqual(first.events.slice(299))
      expect((await log.append('schedules', [events[0]!], {ifLastIndex:0})).events).toHaveLength(1)
      await expect(log.append('board', [{ ...events[0]!, payload: 'different' }])).rejects.toMatchObject({code:'PARTIAL_DUPLICATE_BATCH'})
      await expect(log.append('board', [{ id: 'fresh', type: 'test', payload: {} }], {ifLastIndex:0})).rejects.toMatchObject({code:'LAST_INDEX_MISMATCH'})
      expect((await log.read('board')).length).toBe(301)
    } finally { await db.close() }
  }, 30000)
  it('allows only one of 25 conditional writes', async () => {
    const db = await openSurreal({ url: 'mem://' }, 'race')
    try {
      const log = surrealA2(db)
      const outcomes = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => log.append('board', [{ id: 'claim-' + i, type: 'claim', payload: {} }], {ifLastIndex:0})))
      expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1)
      expect(outcomes.filter(o => o.status === 'rejected').map(o => o.reason.code)).toEqual(Array(24).fill('LAST_INDEX_MISMATCH'))
      expect((await log.read('board')).length).toBe(1)
    } finally { await db.close() }
  }, 30000)
})

if (process.env.SURREAL_TEST_URL) {
  it('persists across independent WebSocket and HTTP clients and isolates named databases', async () => {
    const url = process.env.SURREAL_TEST_URL!
    const name = 'remote-' + crypto.randomUUID()
    const ws = await openSurreal({ url }, name)
    const http = await openSurreal({ url: url.replace(/^ws/, 'http') }, name)
    const other = await openSurreal({ url }, name + '-isolated')
    try {
      const a = surrealA2(ws)
      const b = surrealA2(http)
      const outcomes = await Promise.allSettled(Array.from({ length: 25 }, (_, i) =>
        (i % 2 ? a : b).append('board', [{ id: 'claim-' + i, type: 'claim', payload: { i } }], {ifLastIndex:0})))
      expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1)
      expect(outcomes.filter(o => o.status === 'rejected').map(o => o.reason.code)).toEqual(Array(24).fill('LAST_INDEX_MISMATCH'))
      expect(await a.read('board')).toEqual(await b.read('board'))
      expect((await surrealA2(other).read('board')).length).toBe(0)
      const batch = Array.from({ length: 301 }, (_, i) => ({ id: 'batch-' + i, type: 'test', payload: { i } }))
      const result = await b.append('board', batch, {ifLastIndex:1})
      expect(result.events).toHaveLength(301)
      expect(await a.append('board', batch, {ifLastIndex:1})).toEqual(result)
      expect((await a.read('board')).length).toBe(302)
      await expect(a.append('board', [batch[0]!, { id: 'never-written', type: 'test', payload: {} }])).rejects.toMatchObject({code:'PARTIAL_DUPLICATE_BATCH'})
      expect((await b.read('board')).length).toBe(302)
      expect(await b.read('board', {afterIndex:301})).toEqual(result.events.slice(-1))
    } finally { await Promise.all([ws.close(), http.close(), other.close()]) }
  }, 30000)
}
