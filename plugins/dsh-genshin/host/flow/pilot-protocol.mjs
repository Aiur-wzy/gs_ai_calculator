// Optional readers share one permission-neutral shape check. Authorization
// still belongs to the active assistant and the selected worker generation.
import {digest} from '../task-digest.mjs'
import {validHash} from './controller.mjs'
import {actionSources,requirementsIdentity,validRequirementQuery,validRequirementItem,bindRequirementPage,
  validProbePage,bindProbePage} from './requirements.mjs'
import {validSourcesQuery,validSourcesPage} from './sources.mjs'
import {supportsMechanics} from './study.mjs'
import {validImpactQuery,validImpactPage} from './impact.mjs'

export const pilotKeys=Object.freeze({requirements:'actions',sources:'sources',impact:'impact'})
export const pilotTopic=q=>typeof q?.topic==='string' && Object.hasOwn(pilotKeys,q.topic)
const obj=x=>x && typeof x==='object' && !Array.isArray(x)
const only=(r,keys)=>Object.keys(r).every(k=>keys.includes(k))
const count=x=>Number.isSafeInteger(x) && x>=0
const id=s=>typeof s==='string' && s.length>0 && s.length<=512 && Array.from(s).length<=256 &&
  !/[\p{C}\p{Zl}\p{Zp}\t\r\n]|(?! )\p{Zs}/u.test(s)
export function pilotConfig(input) {
  const keys=Object.values(pilotKeys)
  if(!obj(input) || !only(input,keys) || !keys.every(k=>Object.hasOwn(input,k) && typeof input[k]==='boolean'))return
  return Object.freeze({...input})
}
export function supportsPilot(hello,flags,topic) {
  return Object.hasOwn(pilotKeys,topic) && flags?.[pilotKeys[topic]]===true &&
    Array.isArray(hello?.methods) && hello.methods.includes('candidate.inspect') &&
    Array.isArray(hello.features) && hello.features.includes('candidate.inspect.evidence.v1') &&
    hello.features.includes('candidate.inspect.evidence.'+topic+'.v1')
}
export function supportsProbe(hello,flags,study) {
  return study?.followup===true && supportsPilot(hello,flags,'requirements') &&
    hello.features.includes('candidate.inspect.evidence.recheck.v1')
}
export function counterEnabled(hello,flags) {
  return flags?.sources===true && Array.isArray(hello?.methods) && Array.isArray(hello.features) && hello.methods.includes('data.query') &&
    hello.features?.includes('data.counter_origins.v1') && hello.features.includes('data.counter_origins.examples.v1')
}
export function pilotCapabilities(hello) {
  if(!Array.isArray(hello?.methods) || !Array.isArray(hello.features))return
  const enabled={actions:true,sources:true,impact:true}
  const projected=method=>hello.methods.includes(method) && hello.features.includes(method+'.pilot_facts.v1')
  return {...Object.fromEntries(Object.entries(pilotKeys).map(([name,key])=>[key,supportsPilot(hello,enabled,name)])),
    progress:projected('candidate.progress'),inspect:projected('candidate.inspect'),counterExamples:counterEnabled(hello,enabled)}
}
export function validPilotRead(args) {
  const q=args?.request,rev=args?.expected_revision,tr=args?.expected_task_revision
  if(!obj(args) || args.action!=='diagnostics' || !obj(q) || q.view!=='evidence' || !pilotTopic(q) ||
     !only(args,['action','document','request','expected_revision','expected_task_revision']) ||
     !count(rev) || rev<1 || (args.document!==undefined && (!id(args.document) || args.document.length>100)) ||
     (Object.hasOwn(q,'run_id') && !id(q.run_id)) || (Object.hasOwn(q,'offset') && !count(q.offset)) ||
     (Object.hasOwn(q,'limit') && !(count(q.limit) && q.limit>=1 && q.limit<=8)) ||
     (q.offset>0?!validHash(q.anchor):Object.hasOwn(q,'anchor')))return false
  if(q.topic==='requirements')
    return (tr===undefined || count(tr)) && (!q.offset || count(tr)) && validRequirementQuery(q,rev,tr)
  if(Object.hasOwn(args,'expected_task_revision'))return false
  if(q.topic==='impact')return validImpactQuery(q,rev)
  return only(q,['view','topic','run_id','actor','offset','limit','anchor','link','effects']) && id(q.actor) && validSourcesQuery(q)
}

export function validPilotPage(args,r) {
  const q=args.request,d=r.result.data
  if([r,r.result,d].some(node=>Object.hasOwn(node,'pilot_facts') || Object.hasOwn(node,'pilot_topics')))return false
  if(!validPilotRead({action:'diagnostics',...args}) || Object.hasOwn(d,'anchor') || Object.hasOwn(d,'next') ||
     !d.items.every(i=>obj(i?.facts) && ['declared','unknown','observed'].includes(i.state) &&
       (i.state!=='observed' || r.source==='saved_calculation')))return false
  if(q.topic==='requirements')return count(r.task_revision) &&
    (args.expected_task_revision===undefined || args.expected_task_revision===r.task_revision) &&
    (q.probe?only(r,['revision','input_sha256','task_revision','source','writes','result',
      ...(q.run_id?['run_id','state','matches_current_revision','calculation_status','calculation_currency',
        'artifact_sha256','result_fingerprint']:[])]) && only(r.result,['code','data']) &&
      validProbePage(q.probe,d,r.source==='saved_calculation'):
      d.items.every(i=>validRequirementItem(i,q,r.source==='saved_calculation')))
  if(q.topic==='sources')return validHash(d.source_stamp) && validSourcesPage(q,d) &&
    (!q.effects || only(r,['revision','input_sha256','source','writes','result',
      ...(q.run_id?['run_id','state','matches_current_revision','calculation_status','calculation_currency',
        'artifact_sha256','result_fingerprint']:[])]) && only(r.result,['code','data']))
  return validImpactPage(args,r)
}

// This digest is a stateless continuity check. No cursor grants access or
// selects an older artifact. Order of JSON keys in the request is immaterial.
const ordered=v=>Array.isArray(v)?v.map(ordered):obj(v)?
  Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v
export function finishPilotPage(args,r,task,session,version) {
  const q=args.request,d=r.result.data
  if(q.topic==='requirements' && q.probe)return bindProbePage(r,q.probe,task)
  const {anchor,offset,limit=4,...filter}=q
  const identity=q.topic==='requirements'?[r.task_revision,requirementsIdentity(task)]:
    q.topic==='sources'?d.source_stamp:d.previous??null
  const stamp=index=>digest([session,version,args.document??null,ordered(filter),index,limit,
    r.revision,r.input_sha256,r.run_id,r.result_fingerprint,r.artifact_sha256,ordered(identity)])
  if(offset && stamp(offset)!==anchor)throw Error('材料或筛选发生变化，请在当前稿从第一页重新读取。')
  const reply=q.topic==='requirements'?bindRequirementPage(r,task):r
  if(d.next_offset===undefined)return reply
  const nextAnchor=stamp(d.next_offset)
  const next={...args,...(q.topic==='requirements'?{expected_task_revision:r.task_revision}:{}),
    request:{...filter,offset:d.next_offset,limit,anchor:nextAnchor}}
  return {...reply,result:{...reply.result,data:{...reply.result.data,anchor:nextAnchor,next}}}
}
export function taskSources(reply,hello,flags,compact=false) {
  if(!supportsPilot(hello,flags,'requirements') || !reply?.task)return reply
  try {
    const sources=actionSources(reply.task)
    if(!sources?.length)return reply
    if(compact)return {action_sources:sources,task_turn_count:reply.task.revision,
      action_use:'按原 task 的回合和行号选取明确要求。键只定位已核原话。'}
    const out={...reply,action_sources:sources,action_use:'若有指定连段，可用 guide 的 start 查看按原话定位和核对动作的做法。'}
    const n=Buffer.byteLength(JSON.stringify(out))
    if(n<=28672 && n-Buffer.byteLength(JSON.stringify(reply))<=3072)return out
  } catch { /* The original task is always available. */ }
  return reply
}
export function pilotGuide(hello,flags,section,study) {
  if(!flags)return
  const entries={}
  const example=(topic,extra={})=>({action:'diagnostics',expected_revision:1,request:{view:'evidence',topic,...extra}})
  if((!section || ['start','review','fill'].includes(section)) && supportsPilot(hello,flags,'requirements'))
    entries.requirements={example:example('requirements'),use:'若有硬性连段，用 task 的 action_sources 定位原话，按已有要求记录核对局部。长题面可用 task 加 request={view:"action_sources"} 单查定位键。没有完整原文时手工核对。',
      record:{action:'assist',expected_revision:1,expected_task_revision:0,request:{name:'gs_record_finding',arguments:{
        record:{id:'opening',type:'requirement',description:'核对指定连段',disposition:'pending',expectation:{
          action_scope:{v:1,through:1,sources:[{key:'替换为本任务回合键',lines:[1,1]}],
            between:{space:'board',left:'左端动作ID',right:'右端动作ID'},items:[{actor:'队内键',op:'action.normal_attack',stages:3}]}}}}}}}
  if(entries.requirements && !hello.methods.includes('candidate.assist'))delete entries.requirements.record
  if(entries.requirements && supportsProbe(hello,flags,study)){
    entries.requirements.probe=example('requirements',{probe:{turn:1,lines:[1,1],
      between:{space:'native',left:'左端动作ID',right:'右端动作ID'},
      items:[{actor:'队内键',op:'action.normal_attack'},{actor:'队内键',op:'action.dash',after:'last_hit'}]}})
    entries.requirements.probe_use='取一段原话，两端填区间外相邻的动作 ID，不含两端。白板用 board，原生稿用 native。最多 8 项，拆开的连段逐项列。只选一个关系，起手间隔用 gap_us，单项最低次数用 minimum，核对末击后起手用已绑命中的原生稿和 after。查执行另加本稿 request.run_id。无须登记。'
  }
  if((!section || ['data','fill','effects','review','energy','reactions'].includes(section)) && supportsPilot(hello,flags,'sources')){
    entries.sources={example:example('sources',{actor:'队内来源键'}),use:'先查提供者本稿可用的规则，锁定条件、实际录入和命中受益分开看。白板只查选择。原生稿可加 link 临时对读，实算另带当前 run_id。',
      link:{site:{kind:'hit',id:'原型ID'},source:{kind:'skill',slot:'skill',skill_id:1,level:1,param:1},basis:'atk',mode:'direct'},
      effect:{mode:'effect',source:{kind:'talent',record:1,rank:1},site:{kind:'resource',id:'收入ID'},beneficiary:'受益人键',trigger:'触发条件'},
      product:'多段组合系数用 direct 的字段，把 mode 改为 product，另给 times={kind:"talent",record:1,rank:1,param:1}。basis 选 atk、hp_max、def 或 em。查实算需同时提供 link 和 run_id。'}
    if(supportsMechanics(hello,flags,study)){
      entries.sources.use='actor 用提供者的稿内键。request 可选 link 或 effects，两者互斥。白板支持查选择及 parts。原生稿另可加 request.run_id 和位置查本次执行。'
      entries.sources.effects={
        parts:example('sources',{actor:'提供者键',effects:{mode:'parts'}}),
        match:{mode:'match',source:{kind:'passive',record:1},component:'复制 parts 的 component',site:{kind:'hit',id:'原型ID'}},
        parameter:{mode:'parameter',source:{kind:'skill',slot:'burst',skill_id:1,level:10,param:1},site:{kind:'hit',id:'原型ID'},basis:'atk'},
        use:'parts 可加 source 选记录，按原文序号对读前提和受益人。被动的 record 从本稿 parts 或来源选择页复制，勿填资料页的行号或参数组号。match 复制同条 source 与 component，可选 beneficiary 和本稿事件键 trigger。只查来源引用可省略 site 和 run_id。parameter 可另选表，按单次倍率比较，另乘命座系数可加 times。算术相等与适用条件分开核对。'}
    }
  }
  if((!section || ['review','effects','energy','data','start'].includes(section)) && supportsPilot(hello,flags,'impact'))
    entries.impact={example:example('impact'),use:'在原生稿复查上次修改影响了谁。传当前 run_id 查实算，省略查声明。换装可能改变产球，要核对到账，再以相同条件比较。'}
  if((!section || ['data','reactions'].includes(section)) && counterEnabled(hello,flags))
    entries.counter_examples='按需在 gs_query_data 的 counter_origins 首页 request 附 examples:true，看计时和步进样本。'
  if(Object.keys(entries).length)return {scope:'把示例中的修订号和标识换成本稿实值，具名稿加 document。续页按 next 原样读取。所有核对均可选。',...entries}
}
