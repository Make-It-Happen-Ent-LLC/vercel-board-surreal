import { describe, expect, it } from 'vitest'
import { board } from './harness.ts'
import { bearer, BOARD_URL, personToken, testAuth, testLocal } from './harness.ts'
import { board as clientBoard } from '../src/server/index.ts'
import { oidcTokens } from '../src/access/index.ts'
import { http } from '../src/backend-http/index.ts'
import { conformance } from '../src/conformance/index.ts'
import { surreal } from '../src/backend-surreal/index.ts'
describe('Surreal Board protocol',()=>{
 it('passes the original protocol conformance suite over authenticated HTTP', async()=>{
  const backend=surreal({url:'mem://'})
  const hosted=board({backend,url:BOARD_URL,authenticate:oidcTokens({...testAuth,local:testLocal})})
  const client=(headers:Record<string,string>={})=>clientBoard({backend:http(BOARD_URL,{fetch:bearer((input,init)=>{
   const req=new Request(input,init)
   for(const [k,v] of Object.entries(headers))req.headers.set(k,v)
   return hosted.fetch(req).then(async response=>{if(response.status===500)console.error(await response.clone().text());return response})
  },()=>personToken())})}).as(null)
  try {
   const report=await conformance(client(),{withHeaders:client})
   console.log(JSON.stringify({ok:report.ok,passed:report.checks.filter(c=>c.status==='passed').length,skipped:report.checks.filter(c=>c.status==='skipped').map(c=>c.name),failed:report.checks.filter(c=>c.status==='failed')},null,2))
   expect(report.checks.filter(c=>c.status==='failed')).toEqual([])
   expect(report.ok).toBe(true)
  } finally {await backend.close()}
 },180000)
})
