import assert from 'node:assert/strict'
import test from 'node:test'
import {exactFilesSupported,hostCapabilities,mismatchNotice,reloadInstructions,workbenchMethod} from '../client-src/host-compat.mjs'

test('a legacy Host and newer UI keep the timeline available while disabling new domain operations',()=>{
  const old=hostCapabilities({runtime:{state:'ready'},updates:{components:[{kind:'plugin',current:'4.1'}]}},'4.2')
  assert.deepEqual(old,{hostVersion:'4.1',calculation:false,review:false})
  const note=mismatchNotice(old,'4.2')
  for(const part of ['4.1','4.2','仍可打开文件、查看时间轴','插件管理页重载','重启 DeepSeek Harness']) assert.ok(note.includes(part))
  const modern=hostCapabilities({runtime:{workbench:{version:'5.0',features:['calculate-native-v1']}}},'4.2')
  assert.equal(modern.calculation,true)
  assert.equal(modern.review,false)
  const complete=hostCapabilities({runtime:{workbench:{version:'5.0',features:['calculate-native-v1','read-reviewed-result-v1']}}},'4.2')
  assert.equal(mismatchNotice(complete,'4.2'),'')
  const same=hostCapabilities({updates:{components:[{kind:'plugin',current:'4.2'}]}},'4.2')
  assert.equal(same.calculation,null)
  assert.equal(exactFilesSupported({runtime:{workbench:{features:['calculate-native-v1']}}}),false)
  assert.equal(exactFilesSupported({runtime:{workbench:{features:['calculate-native-bytes-v1']}}}),true)
  assert.match(mismatchNotice(complete,'4.2',true),/按原文件精度计算/)
})

test('RPC method missing before/after handshake gives the desktop remedy; domain refusal remains intact',async()=>{
  for(const api of [{},{call:async()=>{throw new Error('POST returned HTTP 404')}},
    {call:async()=>({ok:false,error:{status:404}})},{call:async()=>({ok:false,error:{code:'METHOD_NOT_FOUND'}})}]){
    await assert.rejects(workbenchMethod(api,'call'),error=>error.message===reloadInstructions)
  }
  const expired={ok:true,value:{reason:'ticket_expired'}}
  assert.deepEqual(await workbenchMethod({call:async()=>expired},'call'),expired)
  await assert.rejects(workbenchMethod({call:async()=>{throw new Error('offline')}},'call'),/offline/)
})
