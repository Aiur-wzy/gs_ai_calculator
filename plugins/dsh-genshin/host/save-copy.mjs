import {createReadStream} from 'node:fs'
import {createHash} from 'node:crypto'

// The native picker handles overwrite consent. Bind the observed target bytes
// to the existing App publisher so a later edit cannot be silently replaced.
async function existing(path){
  try{
    const hash=createHash('sha256')
    for await(const bytes of createReadStream(path))hash.update(bytes)
    return hash.digest('hex')
  }catch(error){
    if(error.code==='ENOENT')return null
    throw error
  }
}

export async function saveSelectedCopy(read,pick){
  const initial=await read()
  if(initial?.reason)return initial
  if(!/^[a-f0-9]{64}$/.test(initial?.sha256))return {reason:'artifact_unavailable'}
  const choice=await pick()
  if(!choice)return {cancelled:true}
  let previous
  try{previous=await existing(choice.path)}
  catch{return {reason:'destination_unavailable',path:choice.path}}
  try{
    const result=await read({path:choice.path,previous,sha256:initial.sha256})
    if(result?.reason)return result
    if(result?.saved&&result.sha256===initial.sha256&&result.bytes===initial.bytes&&result.path)return result
  }catch{}
  return {reason:'save_unconfirmed',path:choice.path}
}
