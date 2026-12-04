import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {saveSelectedCopy} from '../host/save-copy.mjs'

const metadata={sha256:'a'.repeat(64),bytes:55}

test('a cancelled choice does not save and a lost write acknowledgement is not a cancellation',async()=>{
  let calls=0
  assert.deepEqual(await saveSelectedCopy(async()=>{calls++;return metadata},async()=>null),{cancelled:true})
  assert.equal(calls,1)
  const path=join(tmpdir(),'unconfirmed.json')
  const result=await saveSelectedCopy(async copy=>{if(copy)throw Error('disconnected');return metadata},async()=>({path}))
  assert.deepEqual(result,{reason:'save_unconfirmed',path})
})

test('confirm an exact disk receipt and pin prior contents, including an empty file',async t=>{
  const root=await mkdtemp(join(tmpdir(),'gs-copy-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path=join(root,'另存 副本.json')
  await writeFile(path,'')
  const read=async copy=>{
    if(!copy)return metadata
    assert.deepEqual(copy,{path,sha256:metadata.sha256,previous:createHash('sha256').update('').digest('hex')})
    return {saved:true,path,...metadata}
  }
  assert.equal((await saveSelectedCopy(read,async()=>({path}))).saved,true)
  const changed=async copy=>copy?{saved:true,path,...metadata,bytes:1}:metadata
  assert.equal((await saveSelectedCopy(changed,async()=>({path}))).reason,'save_unconfirmed')
})
