import { expect,it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { board,personToken,testAuth,testLocal } from './harness.ts'
import { serve } from './http.ts'
import { oidcTokens } from '../src/access/index.ts'
import { surreal } from '../src/backend-surreal/index.ts'
it('runs the installed Board CLI conformance against a named scratch board over real HTTP',async()=>{
 const backend=surreal({url:process.env.SURREAL_TEST_URL??'mem://'})
 const hosted=board({backend,name:'scratch',url:undefined,authenticate:oidcTokens({...testAuth,local:testLocal})})
 const server=await serve(hosted.fetch)
 const url=server.origin+'/api/board'
 try{
  const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>! /^(BOARD|VERCEL|ACTIONS_ID_TOKEN)/.test(key))),BOARD_URL:url,BOARD_TOKEN:await personToken('u_julian',url)}
  const result=await promisify(execFile)(process.execPath,[join(import.meta.dirname,'../src/cli/bin.ts'),'conformance','--url',url,'--json'],{env,timeout:150000})
  const report=JSON.parse(result.stdout)
  expect(report.ok).toBe(true)
  console.log(JSON.stringify({passed:report.checks.filter((c:{status:string})=>c.status==='passed').length,failed:report.checks.filter((c:{status:string})=>c.status==='failed').length,skipped:report.checks.filter((c:{status:string})=>c.status==='skipped').length}))
 }finally{await server.close();await backend.close()}
},180000)
