import {lstat,readFile,writeFile,readdir,realpath,rename,unlink} from 'node:fs/promises'
import {join,relative,isAbsolute,extname,normalize,dirname} from 'node:path'

const idPattern=/^[a-f0-9]{32}$/
const filename=/^([a-f0-9]{32})\.(pending|working|opened|failed|claimed)$/
const ttl=120_000
async function ordinary(path, directory=false) {
  const stat=await lstat(path)
  if (!(directory?stat.isDirectory():stat.isFile())||relative(path,await realpath(path))!=='')
    throw Error('shortcut_path_changed')
  return stat
}
async function small(path) {
  const stat=await ordinary(path)
  if(stat.size>65536)throw Error('shortcut_reference_invalid')
  return readFile(path,'utf8')
}
async function target(root,id) {
  if(!idPattern.test(id))throw Error('shortcut_reference_invalid')
  const refs=join(root,'references')
  await ordinary(refs,true)
  const [sid,path,...extra]=(await small(join(refs,id+'.txt'))).split('\n')
  if(!/^S-1-[0-9-]+$/.test(sid)||extra.length||!path||!isAbsolute(path)||normalize(path)!==path||
     extname(path).toLowerCase()!=='.json'||/[\p{Cc}]/u.test(path)||
     (process.platform==='win32'&&!/^[a-z]:\\[^:]+$/i.test(path)))throw Error('shortcut_reference_invalid')
  for(let p=dirname(path);dirname(p)!==p;p=dirname(p))await ordinary(p,true)
  await ordinary(path)
  return path
}

// The profile, selected file and worker are local decisions. A request carries
// only the reference ID. Claim by exclusive creation before granting read access, including
// when two desktop windows observe the same notification.
export function shortcutQueue(profile,now=Date.now) {
  const root=join(profile,'genshin-shortcuts-v1'),dir=join(root,'requests')
  const held=new Map()
  const path=(ticket,state)=>join(dir,ticket+'.'+state)
  async function peek() {
    let entries
    try {
      await ordinary(root,true)
      await ordinary(dir,true)
      entries=await readdir(dir)
    }catch(e){if(e.code==='ENOENT')return {enabled:false};throw e}
    let next
    const names=new Set(entries)
    for(const name of entries){
      const match=filename.exec(name)
      if(!match)continue
      const [,ticket,state]=match
      const file=join(dir,name)
      let stat
      try{stat=await ordinary(file)}catch{continue}
      const age=now()-stat.mtimeMs
      if(age>ttl*3){
        held.delete(ticket)
        await unlink(file).catch(()=>{})
      }else if(state==='pending'&&!names.has(ticket+'.claimed')&&age>=-1000&&age<ttl&&(!next||next.at>stat.mtimeMs)){
        next={ticket,at:stat.mtimeMs}
      }
    }
    return {enabled:true,ticket:next?.ticket??null}
  }
  async function take(ticket,workspace,grant) {
    if(!idPattern.test(ticket)||!/^[a-f0-9-]{36}$/.test(workspace))return {state:'invalid'}
    if((await peek()).ticket!==ticket)return {state:'gone'}
    const work=path(ticket,'working')
    // Two concurrent MoveFileEx calls on Windows can both obtain the
    // original handle and report success. CREATE_NEW has exactly one winner.
    try{await writeFile(path(ticket,'claimed'),'',{flag:'wx'})}
    catch(e){if(e.code==='EEXIST')return {state:'gone'};throw e}
    try{await rename(path(ticket,'pending'),work)}
    catch(e){if(e.code==='ENOENT')return {state:'gone'};throw e}
    try{
      const stat=await ordinary(work)
      if(now()-stat.mtimeMs>=ttl||stat.mtimeMs>now()+1000)throw Error('expired')
      const file=await target(root,await small(work))
      const reply=await grant(file)
      if(reply?.code!==0||!reply.data?.path)throw Error('grant_failed')
      held.set(ticket,workspace)
      return {state:'claimed',path:reply.data.path}
    }catch{
      await rename(work,path(ticket,'failed')).catch(()=>{})
      return {state:'failed'}
    }
  }
  async function finish(ticket,workspace,state) {
    if(!idPattern.test(ticket)||!held.has(ticket)||held.get(ticket)!==workspace||
       !['opened','failed'].includes(state))return {state:'gone'}
    held.delete(ticket)
    try{await rename(path(ticket,'working'),path(ticket,state))}
    catch(e){held.set(ticket,workspace);throw e}
    return {state}
  }
  return {peek,take,finish}
}
