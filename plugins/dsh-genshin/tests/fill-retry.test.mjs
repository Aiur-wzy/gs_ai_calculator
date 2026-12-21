import test from 'node:test'
import assert from 'node:assert/strict'
import { fillRetry } from '../host/fill-retry.mjs'

const fake=()=>({action:'fill',expected_revision:3,request:{source:'说明'.repeat(200),
  actions:[{select:{id:'s'},occupation:0.4,buffs:[{scope:'single',character:'a'}]}]}})
const ticket={version:1,turn:{}}
const safe=()=>{}
const preview=async params=>({revision:3,writes:false,preview:params.preview===true})
const refused=async()=>{
  throw Object.assign(Error(JSON.stringify({message:'unsupported'})),{code:'invalid_fill',details:{writes:false}})
}
async function obtain(run,params=fake()){
  let error
  try{await run(params,refused)}catch(e){error=e}
  assert.equal(error.code,'invalid_fill')
  assert.equal(JSON.parse(error.message).details.retry.reuse_id,error.details.retry.reuse_id)
  return error.details.retry.reuse_id
}
test('an enemy conflict offers a typed preview without changing the requested new target',async()=>{
  const run=fillRetry(),agent={},args=fake()
  const old={level:90,resistance:{default:0.1}}
  args.request.enemy={level:100,resistance:{default:0.1}}
  args.request.expected_enemy=structuredClone(args.request.enemy)
  const refuse=async current_enemy=>{
    const details={current_enemy,writes:false,path:'/manual_template/enemy'}
    const fail=async()=>{throw Object.assign(Error('mismatch'),{code:'fill_conflict',details})}
    const error=await run(agent,ticket,null,args,fail,safe).catch(e=>e)
    return error.details.retry
  }
  const retry=await refuse(old)
  const {changes}=retry.preview_proposal
  assert.deepEqual(changes,[{path:'/expected_enemy',value:old}])
  assert.equal(args.request.expected_enemy.level,100)
  await run(agent,ticket,null,{...args,preview:true,request:{reuse_id:retry.reuse_id,changes}},async amended=>{
    assert.deepEqual(amended.request.expected_enemy,old)
    assert.deepEqual(amended.request.enemy,args.request.enemy)
    return preview(amended)
  },safe)
  for(const bad of [{...old,note:'untrusted'},{...old,resistance:{cryo:'untrusted'}},{...old,level:'90'}])
    assert.equal((await refuse(bad)).preview_proposal,undefined)
})

test('migration errors keep the diagnostic and allow repair only for proven no-write receipts',async()=>{
  const agent={}, run=fillRetry()
  for(const code of ['invalid_hit_migration','invalid_buff_correction','fill_selection_changed','invalid_request',
    'authoring_identity_conflict']){
    for(const writes of [false,true,undefined]){
      const details={writes,remaining_patterns:[{events:3}]}
      const fail=async()=>{throw Object.assign(Error('refused'),{code,details})}
      await assert.rejects(run(agent,ticket,null,fake(),fail,safe),error=>{
        assert.equal(error.code,code)
        assert.equal(Boolean(error.details.retry),writes===false)
        assert.deepEqual(error.details.remaining_patterns,details.remaining_patterns)
        return true
      })
    }
  }
})
test('fix one large refused request, review and explicitly submit through the same fill path',async()=>{
  const agent={}, run=fillRetry(), args=fake(), seen=[]
  const invoke=(p,op)=>run(agent,ticket,undefined,p,op,safe)
  const id=await obtain(invoke,args)
  args.request.actions[0].occupation=999
  const changes=[{path:'/actions/0/buffs/0/scope',value:'team'},
    {path:'/actions/0/buffs/0/character',remove:true},{path:'/actions/0/buffs/0/target',value:'a'}]
  const check=await invoke({action:'fill',preview:true,expected_revision:3,request:{reuse_id:id,changes}},
    async p=>{seen.push(p);return preview(p)})
  assert.equal(check.writes,false)
  assert.ok(check.retry.reuse_id!==id)
  const saved=await invoke({action:'fill',expected_revision:3,request:{reuse_id:check.retry.reuse_id,changes:[]}},
    async p=>{seen.push(p);return {revision:4,writes:true}})
  assert.deepEqual(saved,{revision:4,writes:true})
  assert.equal(seen[1].preview,undefined)
  assert.deepEqual(seen[1].request,seen[0].request)
  assert.equal(seen[1].request.actions[0].occupation,0.4)
  assert.deepEqual(seen[1].request.actions[0].buffs,[{scope:'team',target:'a'}])
})
test('object replacement in an existing array slot never changes indices or bypasses the preview',async()=>{
  const agent={}, use=fillRetry()
  const run=(params,op)=>use(agent,ticket,null,params,op,safe)
  const args=fake()
  args.request.actions[0].buffs.push({scope:'other'})
  const id=await obtain(run,args)
  const change=changes=>({expected_revision:3,preview:true,request:{reuse_id:id,changes}})
  const path='/actions/0/buffs/0'
  await run(change([{path,value:{scope:'team'}}]),async amended=>{
    assert.deepEqual(amended.request.actions[0].buffs,[{scope:'team'},{scope:'other'}])
    assert.equal(amended.preview,true)
    return preview(amended)
  })
  for(const item of [{path,remove:true},{path,value:[]},{path,value:1},{path:path+'0',value:{}},
    {path:'/actions/0/buffs/2',value:{}},{path:'/actions/0/buffs/-',value:{}},
    {path:'/actions/0/buffs/length',value:{}}]){
    await assert.rejects(run(change([item]),()=>assert.fail('invalid edit sent')),/fill_reuse_invalid/)
  }
  assert.equal(args.request.actions[0].buffs[0].scope,'single')
})

test('a draft reuse cannot cross agents, documents, turns, modes, revisions or expiry',async()=>{
  let clock=0
  const agent={}, run=fillRetry(()=>clock)
  const initial=await run(agent,ticket,'a',{...fake(),preview:true},preview,safe)
  const p={action:'fill',expected_revision:3,request:{reuse_id:initial.retry.reuse_id,changes:[]}}
  let sent=0
  const no=async (a=agent,t=ticket,d='a',params=p)=>
    assert.rejects(run(a,t,d,params,async()=>{sent++},safe),/fill_reuse_invalid/)
  await no({})
  await no(agent,{...ticket,turn:{}})
  await no(agent,{...ticket,version:2})
  await no(agent,ticket,'b')
  await no(agent,ticket,'a',{...p,expected_revision:4})
  clock=15*60*1000
  await no()
  assert.equal(sent,0)
})
test('unknown write outcomes and invalid changes never trigger another call',async()=>{
  const agent={}, use=fillRetry()
  const run=(p,op)=>use(agent,ticket,null,p,op,safe)
  await assert.rejects(run(fake(),()=>{throw Error('disconnected')}),/disconnected/)
  const id=await obtain(run)
  for(const changes of [[],[{path:'/actions/0/__proto__',value:{}}],
    [{path:'/actions/0/buffs/0/character',remove:false}],[{path:'/actions/0',value:null}],
    [{path:'/actions/0/occupation',value:2},{path:'/actions',value:[]}],
    [{path:'/actions/0/occupation',value:2,other:true}]]){
    await assert.rejects(run({action:'fill',expected_revision:3,request:{reuse_id:id,changes}},
      ()=>assert.fail('invalid request was sent')),/fill_reuse_invalid/)
  }
  await assert.rejects(use(agent,ticket,null,fake(),refused,()=>{throw Error('assistant_turn_changed')}),
    /assistant_turn_changed/)
  const first=await run({...fake(),preview:true},preview)
  for(let n=0;n<4;n++)await run({...fake(),preview:true},preview)
  await assert.rejects(run({action:'fill',expected_revision:3,request:{reuse_id:first.retry.reuse_id,changes:[]}},
    ()=>assert.fail('evicted request reused')),/fill_reuse_invalid/)
})
