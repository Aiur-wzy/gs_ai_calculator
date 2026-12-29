import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setImmediate} from 'node:timers/promises'
import {registerPluginView} from '../host/view.mjs'

const windows = {skip:process.platform!=='win32'}
const owner = () => ({principal:{kind:'owner'},interactions:'answer',signal:new AbortController().signal})
function fixture(t,inbox,subprocess) {
  const ctx={profileContext:{dir:process.cwd()},subprocess,on(name,cb){if(name==='dispose')t.after(cb)}}
  const service=registerPluginView(ctx,class{},null,null,inbox)
  return (peer=owner(),signal=new AbortController().signal)=>Object.assign(Object.create(service),
    {ctx:{...ctx,invocation:{peer,signal}}})
}

test('review links share the local interactive owner boundary and do not fetch on a closed connection',async t=>{
  const calls=[]
  const client=fixture(t,{
    sessionReviews(id){calls.push(id)},
    inboxTicket(ticket){calls.push(ticket)}
  })
  for(const api of [client({...owner(),principal:{kind:'guest'}}),client({...owner(),interactions:'none'}),
    client({...owner(),signal:AbortSignal.abort()}),client(owner(),AbortSignal.abort())]) {
    for(const denied of [await api.sessionReviews('session'),await api.inboxTicket(randomUUID())]){
      assert.equal(denied.available,false)
      assert.deepEqual(denied.items,[])
    }
  }
  assert.deepEqual(calls,[])
})

test('conversation and exact-ticket lookups keep the previous inbox methods and fail closed',windows,async t=>{
  const calls=[]
  const close=new AbortController()
  const api=fixture(t,{
    list(offset){calls.push(['legacy',offset]);return {available:true,items:[]}},
    sessionReviews(id){calls.push(['chat',id]);return {available:true,sessionId:id,items:[]}},
    inboxTicket(ticket) {
      calls.push(['ticket',ticket])
      if(!ticket)throw Error('private')
      close.abort()
      return {available:true,items:[{ticket}]}
    }
  })({...owner(),signal:close.signal})
  const id=randomUUID()
  assert.equal((await api.inbox()).available,true)
  assert.equal((await api.inboxPage(20)).available,true)
  assert.equal((await api.sessionReviews('session')).sessionId,'session')
  assert.deepEqual(await api.inboxTicket(''),{available:false,items:[],reason:'review_unavailable'})
  assert.deepEqual(await api.inboxTicket(id),{available:false,items:[],reason:'assistant_disconnected'})
  assert.deepEqual(calls,[['legacy',undefined],['legacy',20],['chat','session'],['ticket',''],['ticket',id]])
})

test('system prompt distinguishes create, update and same content, without promising a file or a draft result',windows,async t=>{
  const ticket=randomUUID()
  const entry={title:'试验\n标题\u2028后续',revision:7,session:'document:private',sourceSession:'session-a',document:'第二稿',
    targetId:'plan-7',kind:'native',changes:{kind:'create'},draftOnly:true,currentVersion:null}
  const prompts=[]
  // Simulate the one-line dialog protocol. No real process or system window.
  const subprocess={spawn() {
    return {stdin:{on(){},end(data){prompts.push(JSON.parse(data.toString()))}},
      stdout:[Buffer.from('{"state":"cancelled"}')],done:Promise.resolve({exitCode:0})}
  }}
  const api=fixture(t,{async approve(id,confirm){
    assert.equal(id,ticket)
    return {applied:await confirm(entry)}
  }},subprocess)()
  assert.equal((await api.approve(ticket)).applied,false)
  Object.assign(entry,{changes:{kind:'replace'},currentVersion:'hash-of-previous',draftOnly:false,kind:'whiteboard'})
  assert.equal((await api.approve(ticket)).applied,false)
  entry.changes.kind='same'
  const id=randomUUID()
  const packet=JSON.stringify({method:'approve',args:[ticket]})
  assert.equal(api.interaction(id,'start',packet).state,'starting')
  await setImmediate()
  assert.deepEqual(api.interaction(id,'read',''),{state:'done',value:{applied:false}})
  assert.equal(prompts.length,3)
  for(const {action,text} of prompts) {
    assert.equal(action,'confirm')
    assert.match(text,/试验 标题 后续.*修订 7/)
    assert.match(text,/第二稿/)
    assert.match(text,/来源对话　session-a/)
    assert.match(text,/不会覆盖.*不会另存.*另存副本/)
    assert.doesNotMatch(text,/document:private|hash-of-previous/)
  }
  assert.match(prompts[0].text,/新建一份正式文档/)
  assert.match(prompts[0].text,/仅保存输入.*没有随附的计算结果/)
  assert.match(prompts[0].text,/原生方案　plan-7/)
  assert.match(prompts[1].text,/更新.*已有的正式文档/)
  assert.match(prompts[1].text,/已有计算结果.*单独查看/)
  assert.match(prompts[1].text,/白板　plan-7/)
  assert.match(prompts[2].text,/内容相同.*记录本次审核/)
})
