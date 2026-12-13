import { RecordId, type Surreal } from 'surrealdb'
import type { BoardEvent } from '../contract/events.ts'
import { externalMessageKey } from '../contract/external.ts'
import type { ExternalCopy, Message, SyncedThread } from '../contract/folds.ts'
import { mentionTerms } from '../contract/mentions.ts'
import { setOwn } from '../contract/own.ts'
import { concernedMessageId, project, projectSync, syncReads, type Summary } from './project.ts'
import type { MessageTables, Page, ThreadSummary, ThreadsPage } from './types.ts'
import { clean, filterQuery } from './surreal-filter.ts'
import { withConflictRetry } from './surreal-retry.ts'

const schema = `
DEFINE TABLE IF NOT EXISTS board_projection SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS position ON board_projection TYPE int;
DEFINE TABLE IF NOT EXISTS board_messages SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS mid ON board_messages TYPE int;
DEFINE FIELD IF NOT EXISTS event_id ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS root_id ON board_messages TYPE int;
DEFINE FIELD IF NOT EXISTS channel ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS data ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS root_ref ON board_messages TYPE record<board_messages>;
DEFINE FIELD IF NOT EXISTS summary_ref ON board_messages TYPE record<board_thread_summaries>;
DEFINE FIELD IF NOT EXISTS by_actor ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS by_principal ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS mentions ON board_messages TYPE array<string>;
DEFINE FIELD IF NOT EXISTS from_key ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS text_lower ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS labels ON board_messages TYPE array<object>;
DEFINE FIELD IF NOT EXISTS labels.* ON board_messages TYPE object FLEXIBLE;
DEFINE FIELD IF NOT EXISTS labels.*.key ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS labels.*.val ON board_messages TYPE string;
DEFINE FIELD IF NOT EXISTS attachment_ids ON board_messages TYPE array<string>;
DEFINE FIELD IF NOT EXISTS by_profile ON board_messages TYPE option<string>;
DEFINE FIELD IF NOT EXISTS author ON board_messages TYPE option<record<board_actors>>;
DEFINE FIELD IF NOT EXISTS port_entity_id ON board_messages TYPE option<string>;
DEFINE TABLE IF NOT EXISTS board_actors SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS actor_id ON board_actors TYPE string;
DEFINE FIELD IF NOT EXISTS principal ON board_actors TYPE string;
DEFINE FIELD IF NOT EXISTS profile ON board_actors TYPE option<string>;
DEFINE FIELD IF NOT EXISTS port_entity_id ON board_actors TYPE option<string>;
DEFINE INDEX IF NOT EXISTS board_actor_principal ON board_actors FIELDS principal;
DEFINE TABLE IF NOT EXISTS board_tracker_links SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS message ON board_tracker_links TYPE record<board_messages>;
DEFINE FIELD IF NOT EXISTS tracker ON board_tracker_links TYPE string ASSERT $value = 'port';
DEFINE FIELD IF NOT EXISTS port_blueprint ON board_tracker_links TYPE string;
DEFINE FIELD IF NOT EXISTS port_entity_id ON board_tracker_links TYPE option<string>;
DEFINE INDEX IF NOT EXISTS board_message_actor ON board_messages FIELDS by_actor,mid;
DEFINE INDEX IF NOT EXISTS board_message_principal ON board_messages FIELDS by_principal,mid;
DEFINE INDEX IF NOT EXISTS board_message_event ON board_messages FIELDS event_id UNIQUE;
DEFINE INDEX IF NOT EXISTS board_message_root ON board_messages FIELDS root_id,mid;
DEFINE INDEX IF NOT EXISTS board_message_channel ON board_messages FIELDS channel,mid;
DEFINE TABLE IF NOT EXISTS board_versions SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS mid ON board_versions TYPE int;
DEFINE FIELD IF NOT EXISTS version ON board_versions TYPE int;
DEFINE FIELD IF NOT EXISTS data ON board_versions TYPE string;
DEFINE INDEX IF NOT EXISTS board_version_message ON board_versions FIELDS mid,version;
DEFINE TABLE IF NOT EXISTS board_thread_summaries SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS replies ON board_thread_summaries TYPE int;
DEFINE FIELD IF NOT EXISTS at ON board_thread_summaries TYPE int;
DEFINE FIELD IF NOT EXISTS root_id ON board_thread_summaries TYPE int;
DEFINE FIELD IF NOT EXISTS root_ref ON board_thread_summaries TYPE record<board_messages>;
DEFINE FIELD IF NOT EXISTS last_ref ON board_thread_summaries TYPE record<board_messages>;
DEFINE INDEX IF NOT EXISTS board_thread_activity ON board_thread_summaries FIELDS at,root_id;
DEFINE TABLE IF NOT EXISTS board_sync_threads SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS data ON board_sync_threads TYPE string;
DEFINE TABLE IF NOT EXISTS board_external_threads SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS external ON board_external_threads TYPE string;
DEFINE FIELD IF NOT EXISTS thread ON board_external_threads TYPE string;
DEFINE TABLE IF NOT EXISTS board_copies SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS mid ON board_copies TYPE int;
DEFINE FIELD IF NOT EXISTS target ON board_copies TYPE string;
DEFINE FIELD IF NOT EXISTS data ON board_copies TYPE string;
DEFINE INDEX IF NOT EXISTS board_copy_message ON board_copies FIELDS mid;
DEFINE TABLE IF NOT EXISTS board_external_messages SCHEMAFULL;
DEFINE FIELD IF NOT EXISTS mid ON board_external_messages TYPE int;
`
type DataRow = { data: string }
type MessageRow = DataRow & { mid: number; event_id: string }
const json = JSON.stringify
const parse = <T>(r?: DataRow | null): T | undefined => r ? JSON.parse(r.data) as T : undefined
const pk = (table: string, id: string | number | (string|number)[]) => new RecordId(table,id)
const posKey = pk('board_projection','tables')
const schemaReady = new WeakMap<Surreal,Promise<unknown>>()

export function surrealTables(db: Surreal): MessageTables {
  let ready = schemaReady.get(db)
  if (!ready) { ready = withConflictRetry(() => Promise.resolve(db.query(schema)),20); schemaReady.set(db,ready); ready.catch(()=>schemaReady.delete(db)) }
  const query = async <T>(q: string, vars: Record<string,unknown> = {}): Promise<T> => { await ready; const [r] = await db.query<[T]>(q,vars); return r }
  const get = <T>(id: RecordId) => query<T|undefined>('SELECT * FROM ONLY $rid;', {rid:id})
  const position = async () => (await get<{position:number}>(posKey))?.position ?? 0
  const row = (id: number) => get<MessageRow>(pk('board_messages',id))
  const message = async (id: number) => parse<Message>(await row(id)) ?? null
  const syncOf = async (thread: string) => parse<SyncedThread>(await get<DataRow>(pk('board_sync_threads',clean(thread)))) ?? null
  const threadOf = async (external: string) => (await get<{thread:string}>(pk('board_external_threads',clean(external))))?.thread ?? null
  const thread = async (root: number) => (await query<MessageRow[]>('SELECT * FROM board_messages WHERE root_id = $root ORDER BY mid ASC;', {root})).map(r=>parse<Message>(r)!)
  async function commit(event: BoardEvent, next: boolean): Promise<boolean> {
    return withConflictRetry(async () => {
      const initial = await get<{position:number}>(posKey)
      const pos = initial?.position ?? 0
      if (pos >= event.index || (next && (!initial || pos !== event.index-1))) return false
      const id = concernedMessageId(event)
      const current = id === null || event.type === 'message.posted' ? undefined : await row(id)
      const beforeMessage = parse<Message>(current)
      const rootId = event.type === 'message.posted' ? event.payload.re : beforeMessage?.re ?? null
      const root = rootId === null ? undefined : await get<Summary>(pk('board_thread_summaries',rootId))
      const previousLast = event.type === 'message.deleted' && root && root.at === id && rootId !== null ?
        (await thread(rootId)).filter(m=>m.id!==id && m.re!==null && !m.deleted).at(-1)?.id ?? null : undefined
      const change = project({message:beforeMessage,root,previousLast},event)
      const reads = syncReads(event)
      const sync = projectSync({
        thread: reads.thread === null ? undefined : (await syncOf(reads.thread)) ?? undefined,
        copy: reads.copy === null ? undefined : parse<ExternalCopy>(await get<DataRow>(pk('board_copies',[reads.copy[0],clean(reads.copy[1])]))),
        owner: reads.external === undefined ? undefined : (await threadOf(reads.external)) ?? undefined,
      },event)
      const writes: {rid:RecordId; data:Record<string,unknown>}[] = []
      const put = (table:string,id:string|number|(string|number)[],data:Record<string,unknown>) => writes.push({rid:pk(table,id),data})
      if (change.message) {
        const m=change.message.after
        put('board_messages',m.id,{mid:m.id,event_id:change.message.created ? clean(event.id) : current!.event_id,root_id:m.re??m.id,channel:m.channel,data:json(m),root_ref:pk('board_messages',m.re??m.id),summary_ref:pk('board_thread_summaries',m.re??m.id),by_actor:clean(m.by.actor),by_principal:clean(m.by.principal),by_profile:m.by.profile===null?undefined:clean(m.by.profile),author:pk('board_actors',clean(m.by.actor)),mentions:mentionTerms(m.text).filter(t=>t.length<=500).map(clean),from_key:m.from??'board',text_lower:clean(m.text.toLowerCase()),labels:Object.entries(m.labels).map(([key,val])=>({key,val:clean(val)})),attachment_ids:m.attachments.map(a=>clean(a.id))})
        put('board_actors',clean(m.by.actor),{actor_id:clean(m.by.actor),principal:clean(m.by.principal),profile:m.by.profile===null?undefined:clean(m.by.profile)})
        put('board_versions',event.index,{mid:m.id,version:event.index,data:json(m)})
      }
      if (change.summary) put('board_thread_summaries',change.summary.root,{replies:change.summary.replies,at:change.summary.at,root_id:change.summary.root,root_ref:pk('board_messages',change.summary.root),last_ref:pk('board_messages',change.summary.at)})
      if (sync.thread) put('board_sync_threads',clean(sync.thread.key),{data:json(sync.thread.data)})
      for (const [external,owner] of sync.externalThreads) put('board_external_threads',clean(external),{external:clean(external),thread:clean(owner)})
      for (const [mid,target,copy] of sync.copies) put('board_copies',[mid,clean(target)],{mid,target:clean(target),data:json(copy)})
      for (const [k,mid] of sync.externalMessages) put('board_external_messages',clean(k),{mid})
      await db.query(`
BEGIN TRANSACTION;
LET $old = SELECT * FROM ONLY $rid;
LET $current = IF $old = NONE { 0 } ELSE { $old.position };
IF $current != $previous { THROW 'A2_TRANSACTION_CONFLICT'; };
FOR $w IN $writes { UPSERT $w.rid MERGE $w.data; };
UPSERT $rid SET position = $next;
COMMIT TRANSACTION;`, {rid:posKey,previous:pos,next:event.index,writes})
      return true
    },20)
  }
  async function snapshot<T>(sql: string, vars: Record<string,unknown>) {
    await ready
    const r = await db.query('BEGIN TRANSACTION; SELECT * FROM ONLY $position_id; '+sql+'; COMMIT TRANSACTION;', {...vars,position_id:posKey})
    return {position:(r[1] as {position:number}|undefined)?.position??0, rows:r[2] as T[]}
  }
  const pageClause = (p:Page) => [...(p.before===undefined?[]:['mid < $before']),...(p.after===undefined?[]:['mid > $after'])]
  type SummaryRow = { root_id:number; at:number; replies:number; root_data:string; last_data:string }
  const summary = (r:SummaryRow):ThreadSummary => ({root:JSON.parse(r.root_data),replies:r.replies,last:r.at===r.root_id?null:JSON.parse(r.last_data)})
  return {
    position, apply: async event=>{await commit(event,false)}, applyNext:event=>commit(event,true),
    message, thread,
    async byEventId(eventId) { return parse<Message>((await query<MessageRow[]>('SELECT * FROM board_messages WHERE event_id = $eid LIMIT 1;', {eid:clean(eventId)}))[0])??null },
    async messagesAt(ids,index) {
      const out=new Map<number,Message>()
      if(!ids.length)return out
      const rows=await query<(DataRow&{mid:number;version:number})[]>('SELECT * FROM board_versions WHERE mid IN $ids AND version <= $at ORDER BY version ASC;', {ids:[...new Set(ids)],at:index})
      for(const r of rows)out.set(r.mid,parse<Message>(r)!)
      return out
    },
    async messages(f,p) {
      const filter=filterQuery(f,{before:p.before,after:p.after,limit:p.limit})
      const v=await snapshot<MessageRow>('SELECT * FROM board_messages'+filter.where(pageClause(p))+' ORDER BY mid '+(p.after===undefined?'DESC':'ASC')+' LIMIT $limit',filter.vars)
      const rows=p.after===undefined?v.rows.reverse():v.rows
      return {position:v.position,messages:rows.map(r=>parse<Message>(r)!)}
    },
    // SurrealDB 3.0 can push LIMIT into an ordered index before applying
    // residual predicates. Force a correct database-side filter/sort for summary pages.
    async roots(f,p) {
      const filter=filterQuery(f,{before:p.before,after:p.after,limit:p.limit})
      const sql='SELECT mid AS root_id, summary_ref.at AS at, summary_ref.replies AS replies, data AS root_data, summary_ref.last_ref.data AS last_data FROM board_messages WITH NOINDEX'+filter.where(['mid = root_id',...pageClause(p)])+' ORDER BY root_id '+(p.after===undefined?'DESC':'ASC')+' LIMIT $limit'
      const v=await snapshot<SummaryRow>(sql,filter.vars)
      return {position:v.position,threads:(p.after===undefined?v.rows.reverse():v.rows).map(summary)}
    },
    async threads(f,p:ThreadsPage) {
      const filter=filterQuery(f,{after:p.after,before_at:p.before?.at,before_id:p.before?.id,limit:p.limit+(p.after===undefined?1:0)})
      const conditions=['root_id IN (SELECT VALUE root_id FROM board_messages'+filter.where()+')']
      if(p.after!==undefined)conditions.push('at > $after')
      if(p.before!==undefined)conditions.push('(at < $before_at OR (at = $before_at AND root_id < $before_id))')
      const sql='SELECT root_id,at,replies,root_ref.data AS root_data,last_ref.data AS last_data FROM board_thread_summaries WITH NOINDEX WHERE '+conditions.join(' AND ')+' ORDER BY at '+(p.after===undefined?'DESC':'ASC')+',root_id '+(p.after===undefined?'DESC':'ASC')+' LIMIT $limit'
      const v=await snapshot<SummaryRow>(sql,filter.vars)
      if(p.after!==undefined)return {position:v.position,threads:v.rows.map(summary)}
      const shown=v.rows.slice(0,p.limit)
      const oldest=shown.at(-1)
      return {position:v.position,threads:shown.reverse().map(summary),older:v.rows.length>p.limit&&oldest?{at:oldest.at,id:oldest.root_id}:null}
    },
    syncOf,threadOf,
    async copiesOf(ids) {
      const out=new Map<number,Record<string,ExternalCopy>>()
      if(!ids.length)return out
      for(const r of await query<(DataRow&{mid:number;target:string})[]>('SELECT * FROM board_copies WHERE mid IN $ids;', {ids:[...new Set(ids)]})) {
        const copy=out.get(r.mid)??{};setOwn(copy,r.target,parse<ExternalCopy>(r)!);out.set(r.mid,copy)
      }
      return out
    },
    async messageOf(external,platform) {return (await get<{mid:number}>(pk('board_external_messages',clean(externalMessageKey(external,platform)))))?.mid??null},
    async externalThreads(){return (await query<{external:string}[]>('SELECT external FROM board_external_threads;')).map(r=>r.external)},
    async withAttachment(attachment){return (await query<MessageRow[]>('SELECT * FROM board_messages WHERE $att IN attachment_ids ORDER BY mid ASC;', {att:clean(attachment)})).map(r=>parse<Message>(r)!)},
    async close(){},
  }
}
