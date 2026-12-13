// Transition logic adapted from experimental-a2 0.24.0 store-memory.ts (MIT).
// Storage, concurrency and notification boundaries are supplied by a2-surreal.ts.
// https://github.com/vercel-labs/a2/blob/main/packages/a2/src/store-memory.ts
import { A2Error } from 'experimental-a2'
import type { A2Store, AppendEvent, Clock, Event, EventCause, IdSource, PresencePatch, PresenceRow, StoredEvent, StoreStateRead } from 'experimental-a2/server'
type StoredCursor = Awaited<ReturnType<A2Store['cursors']>>[number]
type HeadEvent = Extract<Awaited<ReturnType<A2Store['claimAvailable']>>, {outcome:'claimed'}>['events'][number]
type HeadDispatch = Omit<HeadEvent, keyof StoredEvent | 'clearIndex'>
type HeadRef = Pick<HeadDispatch,'consumer'|'lane'> & { index: number }
type StoreConsumer = NonNullable<NonNullable<Parameters<A2Store['append']>[2]>['consumers']>[number]
const SYSTEM_CLOCK: Clock = { now: () => new Date() }
const RANDOM_IDS: IdSource = () => crypto.randomUUID()
const CLEAR_EVENT_TYPE = 'a2.cleared'
const sessionClearedError = (message: string) => new A2Error('SESSION_CLEARED', message)
const nullProtoRecord = <T extends object>(): T => Object.create(null) as T
/** A consumer write whose attempt no longer owns its triggering event. */
export function supersededAttemptError(
  sessionId: string,
  cause: { consumer?: string; index: number; attempt: number },
): A2Error {
  const of =
    cause.consumer === undefined ? '' : ` for consumer '${cause.consumer}'`
  return new A2Error(
    'SUPERSEDED_ATTEMPT',
    `attempt ${cause.attempt} no longer owns event ${cause.index}${of} in session '${sessionId}'`,
  )
}

/** A conditional append whose `ifLastIndex` is not the session's head. */
export function lastIndexMismatchError(
  sessionId: string,
  ifLastIndex: number,
  head: number,
): A2Error {
  return new A2Error(
    'LAST_INDEX_MISMATCH',
    `session '${sessionId}' is at index ${head}, not ${ifLastIndex}`,
    { details: { index: head } },
  )
}

/** A conditional append's condition and the head its store found. */
export type ConditionalHead = {
  sessionId: string
  ifLastIndex: number
  head: number
}

/**
 * A batch whose ids conflict with committed events. In a conditional append
 * whose head moved, the condition failed first, as when another writer's
 * batch took those ids, so the conflict reports the head instead.
 */
export function duplicateBatchError(
  message: string,
  conditional: ConditionalHead | undefined,
): A2Error {
  return conditional && conditional.head !== conditional.ifLastIndex
    ? lastIndexMismatchError(
        conditional.sessionId,
        conditional.ifLastIndex,
        conditional.head,
      )
    : new A2Error('PARTIAL_DUPLICATE_BATCH', message)
}


const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, candidate: unknown) => {
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate)
    ) {
      return candidate
    }
    return Object.fromEntries(
      Object.entries(candidate).toSorted(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    )
  }) ?? 'null'

export const idempotentReplay = (
  events: readonly AppendEvent[],
  existing: readonly StoredEvent[],
  conditional?: ConditionalHead,
): StoredEvent[] => {
  const byId = new Map(existing.map((event) => [event.id, event]))
  const ordered = events.map((event) =>
    event.id === undefined ? undefined : byId.get(event.id),
  )
  const firstIndex = ordered[0]?.index
  const batchSize = events[0]?.cause?.batchSize

  if (
    firstIndex === undefined ||
    (batchSize !== undefined && batchSize !== events.length) ||
    ordered.some((stored, index) => {
      const event = events[index]!
      return (
        stored === undefined ||
        stored.index !== firstIndex + index ||
        stored.type !== event.type ||
        stored.cause?.batchSize !== event.cause?.batchSize ||
        canonicalJson(stored.payload) !== canonicalJson(event.payload)
      )
    })
  ) {
    throw duplicateBatchError(
      'already-appended events do not match the retried batch',
      conditional,
    )
  }

  return ordered as StoredEvent[]
}
/**
 * A log cursor a store doesn't hold, at `position` with nothing to run:
 * what `wakeLog` returns for a session with nothing after its latest clear,
 * where it writes nothing.
 */
export const idleLogCursor = (
  consumer: string,
  lane: string,
  position: number,
): StoredCursor => ({
  consumer,
  lane,
  position,
  head: null,
  firstClaimedAt: null,
  lastClaimedAt: null,
  attemptCount: 0,
  claimHolder: null,
  claimExpiresAt: null,
  failureCount: 0,
  lastFailedAt: null,
  lastFailedAttempt: null,
  lastError: null,
  failedAt: null,
})

export type MemoryStoreOptions = {
  /** Injectable clock — every stored timestamp comes from here. */
  clock?: Clock
  /** Injectable id source for generated event ids. */
  ids?: IdSource
}

type Row = {
  id: string
  type: string
  payload: unknown
  index: number
  sessionId: string
  createdAt: Date
  cause: EventCause | null
}

type Dispatch = Omit<HeadDispatch, 'consumer' | 'lane'>

type Completion = { attempt: number; returnedEventIds: string[] }

/**
 * One (consumer, lane) record. A log cursor reads the whole log by type, a
 * lane cursor queues its lane's events, and a concurrent cursor (lane null)
 * covers one event.
 */
type Cursor = {
  consumer: string
  lane: string | null
  kind: 'log' | 'lane' | 'event'
  position: number
  head: number | null
  dispatch: Dispatch
  /** Lane cursors: the lane's event indexes in log order. */
  queue: number[]
  /** Lane cursors: where the head sits in `queue`. */
  queued: number
  /** Completions by head index; a log cursor keeps only its latest. */
  completions: Map<number, Completion>
  /** Log cursors: the types it takes, null for every type. */
  types: readonly string[] | null
}

/** A null `value` is a tombstone: it keeps a delete's `at` until it expires. */
type PresenceEntry = {
  value: unknown
  seen: number
  at: Date
  expiresAt: Date
}

/** Contiguous rows; `reclaim` removes from the front below `clearIndex`. */
type SessionLog = {
  rows: Row[]
  /** Index of the event before `rows[0]`. */
  offset: number
  /** Latest clear marker, or 0. */
  clearIndex: number
  /** The session's unique index on event ids, like the SQL schemas'. */
  byEventId: Map<string, Row>
}

const RECLAIM_BATCH = 256

const headOf = (log: SessionLog | undefined): number =>
  log ? log.offset + log.rows.length : 0

const freshDispatch = (): Dispatch => ({
  firstClaimedAt: null,
  lastClaimedAt: null,
  attemptCount: 0,
  claimHolder: null,
  claimExpiresAt: null,
  failureCount: 0,
  lastFailedAt: null,
  lastFailedAttempt: null,
  lastError: null,
  failedAt: null,
})

const date = (value: Date | null): Date | null =>
  value ? new Date(value) : null

const toStored = (row: Row): StoredEvent => ({
  id: row.id,
  type: row.type,
  payload: structuredClone(row.payload),
  index: row.index,
  sessionId: row.sessionId,
  createdAt: new Date(row.createdAt),
  cause: row.cause ? { ...row.cause } : null,
})

const toEvent = (row: Row): Event => ({
  id: row.id,
  type: row.type,
  payload: structuredClone(row.payload),
  index: row.index,
  sessionId: row.sessionId,
  createdAt: new Date(row.createdAt),
})

const toHead = (cursor: Cursor, row: Row): HeadEvent => ({
  ...toStored(row),
  consumer: cursor.consumer,
  lane: cursor.lane,
  firstClaimedAt: date(cursor.dispatch.firstClaimedAt),
  lastClaimedAt: date(cursor.dispatch.lastClaimedAt),
  attemptCount: cursor.dispatch.attemptCount,
  claimHolder: cursor.dispatch.claimHolder,
  claimExpiresAt: date(cursor.dispatch.claimExpiresAt),
  failureCount: cursor.dispatch.failureCount,
  lastFailedAt: date(cursor.dispatch.lastFailedAt),
  lastFailedAttempt: cursor.dispatch.lastFailedAttempt,
  lastError: cursor.dispatch.lastError,
  failedAt: date(cursor.dispatch.failedAt),
})

const toCursor = (cursor: Cursor): StoredCursor => ({
  consumer: cursor.consumer,
  lane: cursor.lane,
  position: cursor.position,
  head: cursor.head,
  firstClaimedAt: date(cursor.dispatch.firstClaimedAt),
  lastClaimedAt: date(cursor.dispatch.lastClaimedAt),
  attemptCount: cursor.dispatch.attemptCount,
  claimHolder: cursor.dispatch.claimHolder,
  claimExpiresAt: date(cursor.dispatch.claimExpiresAt),
  failureCount: cursor.dispatch.failureCount,
  lastFailedAt: date(cursor.dispatch.lastFailedAt),
  lastFailedAttempt: cursor.dispatch.lastFailedAttempt,
  lastError: cursor.dispatch.lastError,
  failedAt: date(cursor.dispatch.failedAt),
})

const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

/** Consumer, then lane, with concurrent cursors last by head. */
const byCursor = (a: StoredCursor, b: StoredCursor): number =>
  compareText(a.consumer, b.consumer) ||
  (a.lane === null
    ? b.lane === null
      ? (a.head ?? 0) - (b.head ?? 0)
      : 1
    : b.lane === null
      ? -1
      : compareText(a.lane, b.lane))

const cursorKey = (
  consumer: string,
  lane: string | null,
  index: number,
): string =>
  lane === null ? `${consumer}\u0000#${index}` : `${consumer}\u0000L${lane}`

const takes = (types: readonly string[] | null, type: string): boolean =>
  type !== CLEAR_EVENT_TYPE && (types === null || types.includes(type))

const byHead = (a: HeadEvent, b: HeadEvent): number =>
  a.index - b.index || compareText(a.consumer, b.consumer)

const snapshotKey = (sessionId: string, reducerName: string): string =>
  `${sessionId}\u0000${reducerName}`

const headPinKey = (sessionId: string, ref: HeadRef): string =>
  `${sessionId}\u0000${cursorKey(ref.consumer, ref.lane, ref.index)}\u0000${ref.index}`

/** Whether a cursor belongs to a consumer the caller serves; omitted, every one. */
const servedBy = (
  consumers: readonly StoreConsumer[] | undefined,
): ((cursor: Cursor) => boolean) => {
  if (!consumers) return () => true
  const names = new Set(consumers.map((consumer) => consumer.name))
  return (cursor) => names.has(cursor.consumer)
}

/** A cursor's current head. */
const refOf = (cursor: Cursor): HeadRef => ({
  consumer: cursor.consumer,
  lane: cursor.lane,
  index: cursor.head!,
})

export function transition(options: MemoryStoreOptions = {}, state = emptyState()): A2Store {
  const clock = options.clock ?? SYSTEM_CLOCK
  const generateId = options.ids ?? RANDOM_IDS

  const { sessions, cursors, snapshots, historicalSnapshots, snapshotPins, snapshotPinCounts, presenceRows } = state
  const streamSubscribers = new Map<string, Set<(row: Row) => void>>()
  /** ns → participant → field → latest surviving write. */
  const presenceSubscribers = new Map<
    string,
    Set<(patch: PresencePatch) => void>
  >()

  const notifyStreams = (sessionId: string, rows: Row[]): void => {
    const subs = streamSubscribers.get(sessionId)
    if (!subs) return
    for (const listener of subs) {
      for (const row of rows) listener(row)
    }
  }

  const logOf = (sessionId: string): SessionLog => {
    let log = sessions.get(sessionId)
    if (!log) {
      log = { rows: [], offset: 0, clearIndex: 0, byEventId: new Map() }
      sessions.set(sessionId, log)
    }
    return log
  }

  const rowAt = (sessionId: string, index: number): Row | undefined => {
    const log = sessions.get(sessionId)
    return log && index > log.offset
      ? log.rows[index - log.offset - 1]
      : undefined
  }

  const clearIndexOf = (sessionId: string): number =>
    sessions.get(sessionId)?.clearIndex ?? 0

  /** The session's row owning `id`, ignoring rows below its clear. */
  const ownerOf = (sessionId: string, id: string): Row | undefined => {
    const log = sessions.get(sessionId)
    const row = log?.byEventId.get(id)
    return log && row && row.index >= log.clearIndex ? row : undefined
  }

  const cursorsOf = (sessionId: string): Map<string, Cursor> => {
    let map = cursors.get(sessionId)
    if (!map) {
      map = new Map()
      cursors.set(sessionId, map)
    }
    return map
  }

  const cursorAt = (sessionId: string, ref: HeadRef): Cursor | undefined =>
    cursors.get(sessionId)?.get(cursorKey(ref.consumer, ref.lane, ref.index))

  const checkpointKey = (
    sessionId: string,
    reducerName: string,
    index: number,
  ): string => `${snapshotKey(sessionId, reducerName)}\u0000${index}`

  const releaseSnapshotPins = (sessionId: string, ref: HeadRef): void => {
    const pinKey = headPinKey(sessionId, ref)
    const checkpoints = snapshotPins.get(pinKey)
    if (!checkpoints) return
    for (const key of checkpoints) {
      const next = (snapshotPinCounts.get(key) ?? 1) - 1
      if (next === 0) {
        snapshotPinCounts.delete(key)
        historicalSnapshots.delete(key)
      } else {
        snapshotPinCounts.set(key, next)
      }
    }
    snapshotPins.delete(pinKey)
  }

  /** The next event after `after` that a log cursor takes, or null. */
  const nextLogHead = (
    sessionId: string,
    after: number,
    types: readonly string[] | null,
  ): number | null => {
    const log = sessions.get(sessionId)
    if (!log) return null
    for (
      let offset = Math.max(0, after - log.offset);
      offset < log.rows.length;
      offset += 1
    ) {
      const row = log.rows[offset]!
      if (takes(types, row.type)) return row.index
    }
    return null
  }

  /** Moves a cursor past its head: the next head starts with fresh bookkeeping. */
  const advance = (sessionId: string, cursor: Cursor): void => {
    const done = cursor.head!
    releaseSnapshotPins(sessionId, refOf(cursor))
    cursor.position = done
    cursor.dispatch = freshDispatch()
    if (cursor.kind === 'event') {
      cursor.head = null
    } else if (cursor.kind === 'lane') {
      cursor.queued += 1
      cursor.head = cursor.queue[cursor.queued] ?? null
    } else {
      cursor.head = nextLogHead(sessionId, done, cursor.types)
    }
  }

  const hasPending = (
    sessionId: string,
    consumers: readonly StoreConsumer[] | undefined,
  ): boolean => {
    const served = servedBy(consumers)
    for (const cursor of cursors.get(sessionId)?.values() ?? []) {
      if (
        cursor.head !== null &&
        cursor.dispatch.failedAt === null &&
        served(cursor)
      ) {
        return true
      }
    }
    return false
  }

  /** The attempt-currency fence shared by consumer appends and clears. */
  const assertCurrentCause = (sessionId: string, cause: EventCause): void => {
    if (cause.index <= clearIndexOf(sessionId)) {
      throw supersededAttemptError(sessionId, cause)
    }
    const cursor = cursorAt(sessionId, cause)
    if (
      !cursor ||
      cursor.head !== cause.index ||
      cursor.dispatch.attemptCount !== cause.attempt ||
      cursor.dispatch.failedAt !== null
    ) {
      throw supersededAttemptError(sessionId, cause)
    }
  }

  const deadLetter = (sessionId: string, cursor: Cursor, now: Date): void => {
    cursor.dispatch.failedAt = new Date(now)
    releaseSnapshotPins(sessionId, refOf(cursor))
  }

  const claim = ({
    sessionId,
    cursor,
    holder,
    now,
    expiresAt,
    maxFailures,
  }: {
    sessionId: string
    cursor: Cursor
    holder: string
    now: Date
    expiresAt: Date
    maxFailures: number | undefined
  }): HeadEvent => {
    const dispatch = cursor.dispatch
    const row = rowAt(sessionId, cursor.head!)!
    // A claim still held here lapsed: its attempt never finished.
    if (dispatch.claimHolder !== null) {
      dispatch.failureCount += 1
      if (maxFailures !== undefined && dispatch.failureCount >= maxFailures) {
        // Advancing the attempt fences the lapsed one; nothing runs.
        dispatch.attemptCount += 1
        dispatch.claimHolder = null
        dispatch.claimExpiresAt = null
        deadLetter(sessionId, cursor, now)
        return toHead(cursor, row)
      }
    }
    dispatch.attemptCount += 1
    dispatch.firstClaimedAt ??= new Date(now)
    dispatch.lastClaimedAt = new Date(now)
    dispatch.claimHolder = holder
    dispatch.claimExpiresAt = new Date(expiresAt)
    return toHead(cursor, row)
  }

  const checkBatchIds = (
    sessionId: string,
    events: readonly (AppendEvent & { id?: string })[],
  ): Row[] => {
    const supplied = events.filter(
      (candidate): candidate is AppendEvent & { id: string } =>
        candidate.id !== undefined,
    )
    const suppliedIds = new Set(supplied.map((candidate) => candidate.id))
    if (suppliedIds.size !== supplied.length) {
      throw new A2Error(
        'PARTIAL_DUPLICATE_BATCH',
        'batch contains the same event id more than once',
      )
    }
    return supplied
      .map((candidate) => ownerOf(sessionId, candidate.id))
      .filter((row): row is Row => row !== undefined)
  }

  /** Records the types a declared log consumer takes on its cursor. */
  const refreshLogTypes = (
    sessionId: string,
    consumers: readonly StoreConsumer[] | undefined,
  ): void => {
    const map = cursors.get(sessionId)
    if (!map) return
    for (const consumer of consumers ?? []) {
      if (!consumer.log) continue
      const cursor = map.get(cursorKey(consumer.name, consumer.log.lane, 0))
      if (cursor?.kind === 'log') cursor.types = consumer.log.types
    }
  }

  /** Starts the cursor work an inserted batch carries. */
  const enqueue = (
    sessionId: string,
    rows: readonly Row[],
    events: readonly AppendEvent[],
    base: number,
    consumers: readonly StoreConsumer[] | undefined,
  ): void => {
    const map = cursorsOf(sessionId)
    rows.forEach((row, offset) => {
      for (const target of events[offset]!.targets ?? []) {
        const key = cursorKey(target.consumer, target.lane, row.index)
        if (target.lane === null) {
          map.set(key, {
            consumer: target.consumer,
            lane: null,
            kind: 'event',
            position: row.index - 1,
            head: row.index,
            dispatch: freshDispatch(),
            queue: [],
            queued: 0,
            completions: new Map(),
            types: null,
          })
          continue
        }
        let cursor = map.get(key)
        if (!cursor) {
          cursor = {
            consumer: target.consumer,
            lane: target.lane,
            kind: 'lane',
            position: clearIndexOf(sessionId),
            head: null,
            dispatch: freshDispatch(),
            queue: [],
            queued: 0,
            completions: new Map(),
            types: null,
          }
          map.set(key, cursor)
        }
        cursor.queue.push(row.index)
        cursor.head ??= row.index
      }
    })
    const clearIndex = clearIndexOf(sessionId)
    for (const consumer of consumers ?? []) {
      const log = consumer.log
      if (!log) continue
      const first = rows.find((row) => takes(log.types, row.type))
      if (!first) continue
      const key = cursorKey(consumer.name, log.lane, 0)
      const cursor = map.get(key)
      if (!cursor) {
        const position = log.backfill ? clearIndex : base
        map.set(key, {
          consumer: consumer.name,
          lane: log.lane,
          kind: 'log',
          position,
          head: log.backfill
            ? nextLogHead(sessionId, position, log.types)
            : first.index,
          dispatch: freshDispatch(),
          queue: [],
          queued: 0,
          completions: new Map(),
          types: log.types,
        })
      } else {
        cursor.types = log.types
        // Not `first`: a deployment that doesn't serve this consumer may
        // have appended events it takes since it went idle.
        cursor.head ??= nextLogHead(sessionId, cursor.position, log.types)
      }
    }
  }

  const insert = (
    sessionId: string,
    events: readonly AppendEvent[],
    now: Date,
    consumers: readonly StoreConsumer[] | undefined,
    cause?: EventCause,
  ): Row[] => {
    const log = logOf(sessionId)
    const base = headOf(log)
    const inserted = events.map((candidate, offset): Row => ({
      id: candidate.id ?? generateId(),
      type: candidate.type,
      payload: structuredClone(candidate.payload),
      index: base + 1 + offset,
      sessionId,
      createdAt: new Date(now),
      cause: cause
        ? { ...cause }
        : candidate.cause
          ? { ...candidate.cause }
          : null,
    }))
    for (const row of inserted) {
      if (ownerOf(sessionId, row.id)) {
        throw new A2Error(
          'PARTIAL_DUPLICATE_BATCH',
          `event id '${row.id}' already exists`,
        )
      }
    }
    for (const row of inserted) {
      log.rows.push(row)
      log.byEventId.set(row.id, row)
    }
    enqueue(sessionId, inserted, events, base, consumers)
    return inserted
  }

  /** Every cached fold of this session below its clear, head or historical. */
  const dropCheckpointsBelow = (
    sessionId: string,
    clearIndex: number,
  ): void => {
    const prefix = `${sessionId}\u0000`
    for (const [key, snapshot] of snapshots) {
      if (!key.startsWith(prefix) || snapshot.index >= clearIndex) continue
      snapshots.delete(key)
      snapshotPinCounts.delete(`${key}\u0000${snapshot.index}`)
    }
    for (const [key, snapshot] of historicalSnapshots) {
      if (!key.startsWith(prefix) || snapshot.index >= clearIndex) continue
      historicalSnapshots.delete(key)
      snapshotPinCounts.delete(key)
    }
  }

  const readStateOf = (
    sessionId: string,
    reducerName: string,
    throughIndex?: number,
    snapshotThroughIndex?: number,
  ): StoreStateRead => {
    const key = snapshotKey(sessionId, reducerName)
    const clearIndex = clearIndexOf(sessionId)
    const snapshotFrontier = snapshotThroughIndex ?? throughIndex
    const stored = snapshots.get(key)
    const head = stored && stored.index >= clearIndex ? stored : undefined
    let candidate =
      head && (snapshotFrontier === undefined || head.index <= snapshotFrontier)
        ? head
        : null
    if (snapshotFrontier !== undefined) {
      const prefix = `${key}\u0000`
      for (const [historicalKey, snapshot] of historicalSnapshots) {
        if (
          historicalKey.startsWith(prefix) &&
          snapshot.index >= clearIndex &&
          snapshot.index <= snapshotFrontier &&
          (!candidate || snapshot.index > candidate.index)
        ) {
          candidate = snapshot
        }
      }
    }
    const snapshot = candidate
      ? { index: candidate.index, state: structuredClone(candidate.state) }
      : null
    const afterIndex = Math.max(snapshot?.index ?? 0, clearIndex - 1)
    return {
      headIndex: head?.index ?? null,
      snapshot,
      events: (sessions.get(sessionId)?.rows ?? [])
        .filter(
          (row) =>
            row.index > afterIndex &&
            (throughIndex === undefined || row.index <= throughIndex),
        )
        .map(toEvent),
      ...(clearIndex > 0 ? { clearIndex } : {}),
    }
  }

  /** The dead-lettered head a redrive names, or undefined. */
  const deadHeadOf = (
    sessionId: string,
    consumer: string,
    index: number,
  ): Cursor | undefined => {
    if (index <= clearIndexOf(sessionId)) return undefined
    for (const cursor of cursors.get(sessionId)?.values() ?? []) {
      if (
        cursor.consumer === consumer &&
        cursor.head === index &&
        cursor.dispatch.failedAt !== null
      ) {
        return cursor
      }
    }
    return undefined
  }

  return {
    async append(sessionId, events, appendOptions) {
      const consumers = appendOptions?.consumers
      if (events.length === 0) {
        return { events: [], hasPending: hasPending(sessionId, consumers) }
      }

      const ifLastIndex = appendOptions?.ifLastIndex
      const conditional =
        ifLastIndex === undefined
          ? undefined
          : { sessionId, ifLastIndex, head: headOf(sessions.get(sessionId)) }

      // Batch-scoped idempotency (a2-implementation.md §3): all ids
      // already present → lost-ack retry, return the original rows;
      // some present → the caller mixed sent and fresh events.
      const existing = checkBatchIds(sessionId, events)
      if (existing.length > 0) {
        if (existing.length === events.length) {
          return {
            events: idempotentReplay(
              events,
              existing.map(toStored),
              conditional,
            ),
            hasPending: hasPending(sessionId, consumers),
          }
        }
        throw duplicateBatchError(
          `batch mixes ${existing.length} already-appended and ${events.length - existing.length} fresh events`,
          conditional,
        )
      }

      const originIndex = appendOptions?.originIndex
      if (originIndex !== undefined && originIndex <= clearIndexOf(sessionId)) {
        throw sessionClearedError(
          `scheduled work from event ${originIndex} was cleared in session '${sessionId}'`,
        )
      }
      // Attempt-currency fence: a fresh consumer append commits only while
      // its causal attempt still owns the cursor's head (store.ts `append`).
      for (const event of events) {
        if (event.cause) assertCurrentCause(sessionId, event.cause)
      }
      if (conditional && conditional.head !== conditional.ifLastIndex) {
        throw lastIndexMismatchError(
          sessionId,
          conditional.ifLastIndex,
          conditional.head,
        )
      }

      const inserted = insert(sessionId, events, clock.now(), consumers)
      notifyStreams(sessionId, inserted)
      return {
        events: inserted.map(toStored),
        hasPending: hasPending(sessionId, consumers),
      }
    },

    async clear({ sessionId, ifLastIndex, cause }) {
      if (cause) assertCurrentCause(sessionId, cause)
      const log = sessions.get(sessionId)
      const head = headOf(log)
      const clearIndex = log?.clearIndex ?? 0
      if (ifLastIndex !== undefined && clearIndex === ifLastIndex + 1) {
        return { cleared: true, index: head, clearIndex }
      }
      if (ifLastIndex !== undefined && ifLastIndex !== head) {
        return { cleared: false, index: head, clearIndex }
      }
      if (head === 0 || clearIndex === head) {
        return { cleared: true, index: head, clearIndex }
      }
      const [marker] = insert(
        sessionId,
        [{ type: CLEAR_EVENT_TYPE, payload: null }],
        clock.now(),
        undefined,
      )
      logOf(sessionId).clearIndex = marker!.index
      // Every event is at or below the marker: no head survives, and log
      // cursors count from the marker.
      const map = cursors.get(sessionId)
      for (const [key, cursor] of map ?? []) {
        if (cursor.head !== null) releaseSnapshotPins(sessionId, refOf(cursor))
        if (cursor.kind !== 'log') {
          map!.delete(key)
          continue
        }
        cursor.position = marker!.index
        cursor.head = null
        cursor.dispatch = freshDispatch()
        cursor.completions.clear()
      }
      notifyStreams(sessionId, [marker!])
      return { cleared: true, index: marker!.index, clearIndex: marker!.index }
    },

    async reclaim(sessionId) {
      const log = sessions.get(sessionId)
      if (!log || log.offset >= log.clearIndex - 1) {
        return { deleted: 0, done: true }
      }
      const removed = log.rows.splice(
        0,
        Math.min(RECLAIM_BATCH, log.clearIndex - 1 - log.offset),
      )
      log.offset += removed.length
      for (const row of removed) {
        // A reused id belongs to its new row now.
        if (log.byEventId.get(row.id) === row) log.byEventId.delete(row.id)
      }
      const done = log.offset === log.clearIndex - 1
      // Writes below the marker are dropped, so one sweep at the end suffices.
      if (done) dropCheckpointsBelow(sessionId, log.clearIndex)
      return { deleted: removed.length, done }
    },

    async wakeLog({ sessionId, consumer }) {
      const { log } = consumer
      const key = cursorKey(consumer.name, log.lane, 0)
      const head = headOf(sessions.get(sessionId))
      let cursor = cursors.get(sessionId)?.get(key)
      if (!cursor) {
        const marker = clearIndexOf(sessionId)
        if (head === marker) {
          return {
            cursor: idleLogCursor(consumer.name, log.lane, marker),
            head,
          }
        }
        const position = log.backfill ? marker : head
        cursor = {
          consumer: consumer.name,
          lane: log.lane,
          kind: 'log',
          position,
          head: log.backfill
            ? nextLogHead(sessionId, position, log.types)
            : null,
          dispatch: freshDispatch(),
          queue: [],
          queued: 0,
          completions: new Map(),
          types: log.types,
        }
        cursorsOf(sessionId).set(key, cursor)
      } else {
        cursor.types = log.types
        cursor.head ??= nextLogHead(sessionId, cursor.position, log.types)
      }
      return { cursor: toCursor(cursor), head }
    },

    async cursors(sessionId) {
      return [...(cursors.get(sessionId)?.values() ?? [])]
        .filter((cursor) => cursor.kind !== 'event' || cursor.head !== null)
        .map(toCursor)
        .toSorted(byCursor)
    },

    async read(sessionId, opts) {
      const log = sessions.get(sessionId)
      if (!log) return []
      const head = headOf(log)
      const after = Math.max(
        opts?.afterIndex ?? 0,
        log.clearIndex - 1,
        log.offset,
      )
      const through = Math.min(opts?.throughIndex ?? head, head)
      if (through <= after) return []
      return log.rows
        .slice(after - log.offset, through - log.offset)
        .map(toStored)
    },

    async claimAvailable({
      sessionId,
      holder,
      ttlMs,
      expiresAtMs,
      exclude,
      consumers,
      maxFailures,
      through,
    }) {
      refreshLogTypes(sessionId, consumers)
      const claimedAt = clock.now()
      const now = claimedAt.getTime()
      const expiresAt = new Date(expiresAtMs ?? now + ttlMs)
      const excluded = new Set(
        (exclude ?? []).map((ref) =>
          cursorKey(ref.consumer, ref.lane, ref.index),
        ),
      )
      const served = servedBy(consumers)
      const eligible: Cursor[] = []
      let retryAt: Date | null = null

      for (const [key, cursor] of cursors.get(sessionId) ?? []) {
        if (
          cursor.head === null ||
          (through !== undefined && cursor.head > through) ||
          cursor.dispatch.failedAt !== null ||
          !served(cursor) ||
          excluded.has(key)
        ) {
          continue
        }
        const expiry = cursor.dispatch.claimExpiresAt
        if (expiry && expiry.getTime() > now) {
          if (!retryAt || expiry < retryAt) retryAt = new Date(expiry)
          continue
        }
        eligible.push(cursor)
      }

      if (eligible.length === 0) {
        return retryAt ? { outcome: 'busy', retryAt } : { outcome: 'settled' }
      }
      const clearIndex = clearIndexOf(sessionId)
      const claimed = eligible
        .map((cursor) => {
          const head = claim({
            sessionId,
            cursor,
            holder,
            now: claimedAt,
            expiresAt,
            maxFailures,
          })
          if (clearIndex > 0) head.clearIndex = clearIndex
          return head
        })
        .toSorted(byHead)
      return {
        outcome: 'claimed',
        events: claimed,
        head: headOf(sessions.get(sessionId)),
      }
    },

    async renewClaims({ sessionId, holder, claims, ttlMs, expiresAtMs }) {
      const now = clock.now()
      const expiresAt = new Date(expiresAtMs ?? now.getTime() + ttlMs)
      const clearIndex = clearIndexOf(sessionId)
      const renewed: HeadRef[] = []
      const superseded: HeadRef[] = []
      const ordered = claims.toSorted(
        (a, b) => a.index - b.index || compareText(a.consumer, b.consumer),
      )
      for (const { attempt, ...ref } of ordered) {
        if (ref.index <= clearIndex) {
          superseded.push(ref)
          continue
        }
        const cursor = cursorAt(sessionId, ref)
        if (!cursor) continue
        const dispatch = cursor.dispatch
        // An event the cursor has not reached yet holds no claim to renew.
        if (cursor.head !== ref.index && cursor.position < ref.index) continue
        if (cursor.head !== ref.index || dispatch.attemptCount > attempt) {
          superseded.push(ref)
          continue
        }
        if (
          dispatch.failedAt === null &&
          dispatch.claimHolder === holder &&
          dispatch.claimExpiresAt !== null &&
          dispatch.claimExpiresAt > now
        ) {
          dispatch.claimExpiresAt = new Date(expiresAt)
          renewed.push(ref)
        }
      }
      return { renewed, superseded }
    },

    async completeAttempt({
      sessionId,
      consumer,
      lane,
      index,
      attempt,
      events,
      consumers,
    }) {
      if (index <= clearIndexOf(sessionId)) return { outcome: 'superseded' }
      const ref = { consumer, lane, index }
      const cursor = cursorAt(sessionId, ref)
      if (!cursor) {
        if (!rowAt(sessionId, index)) {
          throw new TypeError(
            `no event at index ${index} in session '${sessionId}'`,
          )
        }
        return { outcome: 'superseded' }
      }
      refreshLogTypes(sessionId, consumers)

      if (cursor.head !== index) {
        const completion = cursor.completions.get(index)
        if (!completion || completion.attempt !== attempt) {
          return { outcome: 'superseded' }
        }
        const requestedIds = events.map((event) => event.id)
        if (
          completion.returnedEventIds.length !== requestedIds.length ||
          completion.returnedEventIds.some(
            (id, offset) => id !== requestedIds[offset],
          )
        ) {
          throw new A2Error(
            'PARTIAL_DUPLICATE_BATCH',
            'completed attempt does not match the returned event batch',
          )
        }
        const existing = checkBatchIds(sessionId, events)
        if (
          existing.length !== events.length ||
          existing.some(
            (row) =>
              row.cause?.consumer !== consumer ||
              row.cause.lane !== lane ||
              row.cause.index !== index ||
              row.cause.attempt !== attempt,
          )
        ) {
          throw new A2Error(
            'PARTIAL_DUPLICATE_BATCH',
            'completed attempt does not match the returned event batch',
          )
        }
        return {
          outcome: 'completed',
          events:
            events.length === 0
              ? []
              : idempotentReplay(events, existing.map(toStored)),
        }
      }
      const dispatch = cursor.dispatch
      if (
        dispatch.attemptCount !== attempt ||
        dispatch.failedAt !== null ||
        dispatch.claimHolder === null
      ) {
        return { outcome: 'superseded' }
      }

      const existing = checkBatchIds(sessionId, events)
      if (existing.length > 0) {
        throw new A2Error(
          'PARTIAL_DUPLICATE_BATCH',
          'returned event batch contains already-appended ids',
        )
      }
      const inserted = insert(sessionId, events, clock.now(), consumers, {
        consumer,
        lane,
        index,
        attempt,
      })
      if (cursor.kind === 'log') cursor.completions.clear()
      cursor.completions.set(index, {
        attempt,
        returnedEventIds: events.map((event) => event.id),
      })
      advance(sessionId, cursor)
      notifyStreams(sessionId, inserted)
      return { outcome: 'completed', events: inserted.map(toStored) }
    },

    async failAttempt({
      sessionId,
      consumer,
      lane,
      index,
      attempt,
      error,
      maxFailures,
      retryAfterMs,
    }) {
      if (index <= clearIndexOf(sessionId)) {
        return { outcome: 'superseded', failureCount: 0 }
      }
      const cursor = cursorAt(sessionId, { consumer, lane, index })
      if (!cursor) {
        if (!rowAt(sessionId, index)) {
          throw new TypeError(
            `no event at index ${index} in session '${sessionId}'`,
          )
        }
        return { outcome: 'superseded', failureCount: 0 }
      }
      const dispatch = cursor.dispatch
      if (
        cursor.head !== index ||
        dispatch.attemptCount !== attempt ||
        (dispatch.claimHolder === null &&
          dispatch.lastFailedAttempt !== attempt)
      ) {
        return {
          outcome: 'superseded',
          failureCount: cursor.head === index ? dispatch.failureCount : 0,
        }
      }
      if (
        dispatch.lastFailedAttempt === attempt &&
        dispatch.claimHolder === null
      ) {
        return {
          outcome: dispatch.failedAt ? 'dead_lettered' : 'failed',
          failureCount: dispatch.failureCount,
        }
      }
      if (dispatch.failedAt) {
        return { outcome: 'dead_lettered', failureCount: dispatch.failureCount }
      }
      dispatch.failureCount += 1
      dispatch.lastError = error
      const failedAt = clock.now()
      dispatch.lastFailedAt = new Date(failedAt)
      dispatch.lastFailedAttempt = attempt
      dispatch.claimHolder = null
      dispatch.claimExpiresAt =
        retryAfterMs === undefined || dispatch.failureCount >= maxFailures
          ? null
          : new Date(failedAt.getTime() + retryAfterMs)
      if (dispatch.failureCount >= maxFailures) {
        deadLetter(sessionId, cursor, failedAt)
        return {
          outcome: 'dead_lettered',
          failureCount: dispatch.failureCount,
        }
      }
      return { outcome: 'failed', failureCount: dispatch.failureCount }
    },

    async deadLetters(sessionId) {
      const clearIndex = clearIndexOf(sessionId)
      const dead: HeadEvent[] = []
      for (const cursor of cursors.get(sessionId)?.values() ?? []) {
        if (
          cursor.head === null ||
          cursor.head <= clearIndex ||
          cursor.dispatch.failedAt === null
        ) {
          continue
        }
        dead.push(toHead(cursor, rowAt(sessionId, cursor.head)!))
      }
      return dead.toSorted(byHead)
    },

    async redrive({ sessionId, consumer, index, action, consumers }) {
      const cursor = deadHeadOf(sessionId, consumer, index)
      if (!cursor) {
        return { redriven: false, hasPending: hasPending(sessionId, consumers) }
      }
      refreshLogTypes(sessionId, consumers)
      if (action === 'skip') {
        advance(sessionId, cursor)
      } else {
        cursor.dispatch.failedAt = null
        cursor.dispatch.failureCount = 0
      }
      return { redriven: true, hasPending: hasPending(sessionId, consumers) }
    },

    async readState(sessionId, reducerName, stateOptions) {
      return readStateOf(
        sessionId,
        reducerName,
        stateOptions?.throughIndex,
        stateOptions?.snapshotThroughIndex,
      )
    },

    async readStates(requests, reducerName) {
      return requests.map((request) =>
        readStateOf(
          request.sessionId,
          reducerName,
          request.throughIndex,
          request.snapshotThroughIndex,
        ),
      )
    },

    async putSnapshots(sessionId, reducerName, writes) {
      const key = snapshotKey(sessionId, reducerName)
      const clearIndex = clearIndexOf(sessionId)
      for (const write of writes.toSorted((a, b) => a.index - b.index)) {
        if (write.index < clearIndex) continue
        const checkpoint = checkpointKey(sessionId, reducerName, write.index)
        for (const pin of write.pins ?? []) {
          const cursor = cursorAt(sessionId, pin)
          if (
            !cursor ||
            pin.index <= clearIndex ||
            cursor.head !== pin.index ||
            cursor.dispatch.failedAt !== null
          ) {
            continue
          }
          const pinKey = headPinKey(sessionId, pin)
          let pinned = snapshotPins.get(pinKey)
          if (!pinned) {
            pinned = new Set()
            snapshotPins.set(pinKey, pinned)
          }
          if (!pinned.has(checkpoint)) {
            pinned.add(checkpoint)
            snapshotPinCounts.set(
              checkpoint,
              (snapshotPinCounts.get(checkpoint) ?? 0) + 1,
            )
          }
        }

        const current = snapshots.get(key)
        if (!current || write.index >= current.index) {
          if (
            current &&
            write.index > current.index &&
            current.index >= clearIndex
          ) {
            const currentCheckpoint = checkpointKey(
              sessionId,
              reducerName,
              current.index,
            )
            if ((snapshotPinCounts.get(currentCheckpoint) ?? 0) > 0) {
              historicalSnapshots.set(currentCheckpoint, {
                index: current.index,
                state: structuredClone(current.state),
                updatedAt: new Date(current.updatedAt),
              })
            }
          }
          snapshots.set(key, {
            index: write.index,
            state: structuredClone(write.state),
            updatedAt: clock.now(),
          })
          historicalSnapshots.delete(checkpoint)
        } else if (
          write.index < current.index &&
          (snapshotPinCounts.get(checkpoint) ?? 0) > 0
        ) {
          historicalSnapshots.set(checkpoint, {
            index: write.index,
            state: structuredClone(write.state),
            updatedAt: clock.now(),
          })
        }
      }
    },

    presence: {
      async set(ns, participant, values, meta) {
        let participants = presenceRows.get(ns)
        if (!participants) {
          participants = new Map()
          presenceRows.set(ns, participants)
        }
        let fields = participants.get(participant)
        if (!fields) {
          fields = new Map()
          participants.set(participant, fields)
        }

        // Expiry anchors on the storage's own clock — the sender's
        // `at` orders writes but never extends or shortens a lifetime.
        const now = clock.now()
        const expiresAtMs = now.getTime() + meta.ttlMs
        // Field-keyed and caller-named — null-prototype, like every
        // presence map (see `nullProtoRecord`).
        const applied: Record<string, unknown> = nullProtoRecord()
        let appliedCount = 0
        for (const [field, value] of Object.entries(values)) {
          // Field-wise LWW by `at` against unexpired values and
          // tombstones alike; ties go to the incoming write, so
          // same-stamp sets keep set-then-read intuition.
          const existing = fields.get(field)
          if (existing && existing.expiresAt > now && existing.at > meta.at)
            continue
          fields.set(field, {
            value: structuredClone(value),
            seen: meta.seen,
            at: new Date(meta.at),
            expiresAt: new Date(expiresAtMs),
          })
          applied[field] = structuredClone(value)
          appliedCount += 1
        }
        if (fields.size === 0) participants.delete(participant)
        if (participants.size === 0) presenceRows.delete(ns)

        // Only applied fields broadcast — a losing write repaints nothing,
        // so subscribers stay consistent with what read() returns.
        if (appliedCount === 0) return
        const subs = presenceSubscribers.get(ns)
        if (!subs) return
        const patch: PresencePatch = {
          participant,
          values: applied,
          seen: meta.seen,
          at: new Date(meta.at),
        }
        for (const listener of subs) listener(patch)
      },

      async read(ns) {
        const participants = presenceRows.get(ns)
        if (!participants) return []
        const now = clock.now()
        const rows: PresenceRow[] = []
        for (const [participant, fields] of participants) {
          for (const [field, entry] of fields) {
            // Expiry is enforced lazily on read — no timers; a silent
            // participant's rows vanish the next time anyone looks.
            if (entry.expiresAt <= now) {
              fields.delete(field)
              continue
            }
            if (entry.value === null) continue
            rows.push({
              participant,
              field,
              value: structuredClone(entry.value),
              seen: entry.seen,
              at: new Date(entry.at),
              expiresAt: new Date(entry.expiresAt),
            })
          }
          if (fields.size === 0) participants.delete(participant)
        }
        if (participants.size === 0) presenceRows.delete(ns)
        return rows
      },

      subscribe(ns, onPatch) {
        let subs = presenceSubscribers.get(ns)
        if (!subs) {
          subs = new Set()
          presenceSubscribers.set(ns, subs)
        }
        subs.add(onPatch)
        return () => {
          subs.delete(onPatch)
          if (subs.size === 0) presenceSubscribers.delete(ns)
        }
      },
    },

    stream(sessionId, opts) {
      const startAfter = opts?.startAfter ?? 0
      return {
        [Symbol.asyncIterator](): AsyncIterator<Event> {
          let last = Math.max(startAfter, clearIndexOf(sessionId) - 1)
          let wake: (() => void) | null = null
          let closed = false

          const onRow = (): void => {
            wake?.()
          }
          let subs = streamSubscribers.get(sessionId)
          if (!subs) {
            subs = new Set()
            streamSubscribers.set(sessionId, subs)
          }
          subs.add(onRow)
          const stop = (): void => {
            if (closed) return
            closed = true
            subs.delete(onRow)
            if (subs.size === 0) streamSubscribers.delete(sessionId)
            wake?.()
          }

          return {
            async next(): Promise<IteratorResult<Event>> {
              try {
                for (;;) {
                  if (closed) return { value: undefined, done: true }
                  const log = sessions.get(sessionId)
                  // Rows reclaimed behind a running stream are skipped.
                  const row = log?.rows[Math.max(0, last - log.offset)]
                  if (row) {
                    const value = toStored(row)
                    last = row.index
                    return { value, done: false }
                  }
                  // oxlint-disable-next-line no-await-in-loop -- wait-for-wake
                  await new Promise<void>((resolve) => {
                    wake = resolve
                  })
                  wake = null
                }
              } catch (error) {
                stop()
                throw error
              }
            },
            async return(): Promise<IteratorResult<Event>> {
              stop()
              return { value: undefined, done: true }
            },
          }
        },
      }
    },
  }
}

export function emptyState() {
  const sessions = new Map<string, SessionLog>()
  /** Session id → cursor key → cursor. */
  const cursors = new Map<string, Map<string, Cursor>>()
  /** Keyed by `${sessionId}\u0000${reducerName}` — a pure cache. */
  const snapshots = new Map<
    string,
    { index: number; state: unknown; updatedAt: Date }
  >()
  const historicalSnapshots = new Map<
    string,
    { index: number; state: unknown; updatedAt: Date }
  >()
  const snapshotPins = new Map<string, Set<string>>()
  const snapshotPinCounts = new Map<string, number>()
  const presenceRows = new Map<
    string,
    Map<string, Map<string, PresenceEntry>>
  >()
  return { sessions, cursors, snapshots, historicalSnapshots, snapshotPins, snapshotPinCounts, presenceRows }
}
