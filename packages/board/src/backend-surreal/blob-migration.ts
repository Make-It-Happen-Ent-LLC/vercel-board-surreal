import { createHash } from 'node:crypto'
import { createReadStream,constants } from 'node:fs'
import { copyFile,lstat,mkdir,readdir,realpath } from 'node:fs/promises'
import { join,relative,isAbsolute,sep } from 'node:path'

async function sha(path:string){
 const hash=createHash('sha256')
 for await(const chunk of createReadStream(path))hash.update(chunk)
 return hash.digest('hex')
}
async function exists(path:string){
 try{return await lstat(path)}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e}
}
const within=(root:string,path:string)=>{const rel=relative(root,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep))}

/** Offline filesystem blob migration. Never follows directory symlinks or overwrites bytes. */
export async function copyLocalBlobs(source:string,destination:string){
 const from=await realpath(source)
 if(!(await lstat(source)).isDirectory())throw new Error('Source blob directory must be a real directory')
 await mkdir(destination,{recursive:true,mode:0o700})
 if(!(await lstat(destination)).isDirectory())throw new Error('Target blob directory must be a real directory')
 const to=await realpath(destination)
 if(within(from,to)||within(to,from))throw new Error('Blob source and target must be separate directories')
 const manifest:{path:string;bytes:number;sha256:string}[]=[]
 async function walk(path:string){
  for(const entry of (await readdir(join(from,path),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
   const rel=join(path,entry.name),src=join(from,rel),dst=join(to,rel)
   const target=await exists(dst)
   if(entry.isDirectory()){
    if(target&&!target.isDirectory())throw new Error('Blob directory conflict: '+rel)
    await mkdir(dst,{recursive:true,mode:0o700});await walk(rel)
   }else if(entry.isFile()){
    if(target&&!target.isFile())throw new Error('Blob file conflict: '+rel)
    const digest=await sha(src)
    if(!target){
     try{await copyFile(src,dst,constants.COPYFILE_EXCL)}
     catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
    }
    const verified=await lstat(dst)
    if(!verified.isFile()||await sha(dst)!==digest)throw new Error('Blob content conflict: '+rel)
    manifest.push({path:rel,bytes:verified.size,sha256:digest})
   }else throw new Error('Unsupported blob filesystem entry: '+rel)
  }
 }
 await walk('')
 return {files:manifest.length,bytes:manifest.reduce((sum,e)=>sum+e.bytes,0),digest:createHash('sha256').update(JSON.stringify(manifest)).digest('hex')}
}
