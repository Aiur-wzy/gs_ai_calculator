import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readdir,rm,utimes} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {shortcutQueue} from '../host/shortcuts.mjs'

const id=()=>randomUUID().replaceAll('-','')
async function setup(t){
  const profile=await mkdtemp(join(tmpdir(),'genshin-links-'))
  t.after(()=>rm(profile,{force:true,recursive:true}))
  const root=join(profile,'genshin-shortcuts-v1'),refs=join(root,'references'),requests=join(root,'requests')
  assert.deepEqual(await shortcutQueue(profile).peek(),{enabled:false})
  await mkdir(refs,{recursive:true})
  await mkdir(requests)
  const file=join(profile,'双宗室 方案.json')
  await writeFile(file,'{}')
  async function send(target=file){
    const ref=id(),ticket=id()
    await writeFile(join(refs,ref+'.txt'),'S-1-5-21-1\n'+target)
    await writeFile(join(requests,ticket+'.pending'),ref)
    return ticket
  }
  return {profile,requests,send,file}
}
test('one local file opens in exactly one workspace, and only that workspace acknowledges display',async t=>{
  const {profile,requests,send,file}=await setup(t)
  const one=shortcutQueue(profile),two=shortcutQueue(profile),workspace=randomUUID()
  const ticket=await send()
  assert.deepEqual(await one.peek(),{enabled:true,ticket})
  let granted=0
  const grant=path=>{granted++;assert.equal(path,file);return {code:0,data:{path}}}
  const replies=await Promise.all([one.take(ticket,workspace,grant),two.take(ticket,workspace,grant)])
  assert.deepEqual(replies.map(r=>r.state).sort(),['claimed','gone'])
  assert.equal(granted,1)
  const owner=replies[0].state==='claimed'?one:two
  assert.equal((await owner.finish(ticket,randomUUID(),'opened')).state,'gone')
  assert.equal((await owner.finish(ticket,workspace,'save')).state,'gone')
  assert.equal((await owner.finish(ticket,workspace,'opened')).state,'opened')
  assert.equal((await owner.finish(ticket,workspace,'opened')).state,'gone')
  assert.deepEqual((await readdir(requests)).sort(),[ticket+'.claimed',ticket+'.opened'])
})
test('expired requests, bad references, other operations and missing files never grant a path',async t=>{
  const {profile,requests,send,file}=await setup(t)
  const queue=shortcutQueue(profile),space=randomUUID()
  let grants=0
  const denied=()=>{grants++;throw Error('unexpected grant')}
  const old=await send()
  await utimes(join(requests,old+'.pending'),new Date(0),new Date(0))
  assert.equal((await queue.take(old,space,denied)).state,'gone')
  for(const target of [file+'.exe','../file.json',file+'\napprove',file+'.missing.json']){
    assert.equal((await queue.take(await send(target),space,denied)).state,'failed')
  }
  const ticket=id()
  await writeFile(join(requests,ticket+'.pending'),'../open')
  assert.equal((await queue.take(ticket,space,denied)).state,'failed')
  assert.equal(grants,0)
})
test('declined worker grant cannot produce an opened receipt',async t=>{
  const {profile,requests,send}=await setup(t)
  const queue=shortcutQueue(profile),ticket=await send(),workspace=randomUUID()
  assert.equal((await queue.take(ticket,workspace,()=>({code:1}))).state,'failed')
  assert.equal((await queue.finish(ticket,workspace,'opened')).state,'gone')
  assert.deepEqual((await readdir(requests)).sort(),[ticket+'.claimed',ticket+'.failed'])
})
