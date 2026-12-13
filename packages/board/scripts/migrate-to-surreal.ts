#!/usr/bin/env node
/** Offline migration or rollback. Neither direction overwrites a database. */
import { parseArgs } from 'node:util'
import { writeFile } from 'node:fs/promises'
import { writeSync } from 'node:fs'
import { migrateSql, readPostgres, readSqlite } from '../src/backend-surreal/migrate.ts'
import { openSurreal } from '../src/backend-surreal/connection.ts'
import { exportSurreal,restorePostgres,restoreSqlite } from '../src/backend-surreal/rollback.ts'
import { copyLocalBlobs } from '../src/backend-surreal/blob-migration.ts'
import type { PgPool } from '../src/store/postgres-db.ts'
async function main(){
 const {values}=parseArgs({options:{
   sqlite:{type:'string'},postgres:{type:'boolean'},name:{type:'string'},'offline-confirmed':{type:'boolean'},
   'from-surreal':{type:'boolean'},'jobs-out':{type:'string'},'source-blob-dir':{type:'string'},'target-blob-dir':{type:'string'}
 }})
 if(!values['offline-confirmed'] || Boolean(values.sqlite)===Boolean(values.postgres))throw new Error('Usage: board-migrate-surreal (--sqlite PATH | --postgres) --offline-confirmed [--name NAME] [--from-surreal --jobs-out PATH] [--source-blob-dir PATH --target-blob-dir PATH]; set SURREAL_URL, SURREAL_NS, SURREAL_DB and DATABASE_URL in environment')
 if(!process.env.SURREAL_URL||process.env.SURREAL_URL==='mem://')throw new Error('Set a persistent SURREAL_URL')
 if(values.postgres&&!process.env.DATABASE_URL)throw new Error('Set DATABASE_URL')
 if(Boolean(values['source-blob-dir'])!==Boolean(values['target-blob-dir']))throw new Error('Provide both blob directories, or retain the original shared blob store')
 if(values['jobs-out']&&!values['from-surreal'])throw new Error('--jobs-out is for rollback from SurrealDB')
 const blobs=values['source-blob-dir']?{source:values['source-blob-dir'],destination:values['target-blob-dir']!}:undefined
 const pool=values.postgres?new (await import('pg')).default.Pool({connectionString:process.env.DATABASE_URL}):null
 try{
  const db=await openSurreal({},values.name??null,{initialize:!values['from-surreal']})
  try{
   if(values['from-surreal']){
    const bundle=await exportSurreal(db)
    if(bundle.pendingJobs.length&&!values['jobs-out'])throw new Error('Pending scheduler jobs exist: provide --jobs-out to retain them for offline reconciliation')
    if(values['jobs-out'])await writeFile(values['jobs-out'],JSON.stringify({sourceDigest:bundle.digest,pendingJobs:bundle.pendingJobs},null,2)+'\n',{flag:'wx',mode:0o600})
    const copied=blobs?await copyLocalBlobs(blobs.source,blobs.destination):undefined
    const result=pool?await restorePostgres(bundle,pool as unknown as PgPool):await restoreSqlite(bundle,values.sqlite!)
    writeSync(1,JSON.stringify({...result,...(copied?{blobs:copied}:{}),...(values['jobs-out']?{jobsManifest:values['jobs-out']}: {})},null,2)+'\n')
   }else{
    const source=pool?await readPostgres(pool as unknown as PgPool):await readSqlite(values.sqlite!)
    writeSync(1,JSON.stringify(await migrateSql(source,db,{...(blobs?{blobs}:{})}),null,2)+'\n')
   }
  }finally{await db.close()}
 }finally{await pool?.end()}
}

// The embedded SurrealKV native runtime can keep its process alive even after
// all connections are closed. This is a one-shot CLI: flush output synchronously
// and exit only after main() has awaited every resource cleanup.
try { await main(); process.exit(0) }
catch(error) { writeSync(2,String((error as Error).message??error)+'\n'); process.exit(1) }
