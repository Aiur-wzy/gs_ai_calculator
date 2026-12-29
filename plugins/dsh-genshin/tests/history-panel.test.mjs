// Offline variants of the wrong cup (team60d/j), single tier (team60i),
// output vs total budget (team60b) and shared slots (team60e/k).
import assert from 'node:assert/strict'
import test from 'node:test'
import {harness,head} from './draft-harness.mjs'
import {checkPanelRequest} from '../host/request-stats.mjs'
import {panelHint} from '../host/panel-hints.mjs'
import {panelChoices} from '../host/panel-choices.mjs'
import {replyPages} from '../host/reply-pages.mjs'

const db={version_line:'release',upstream_commit:'local'}
const entities=['澄雨','临霜'].map((name,i)=>({name,id:10+i,entity_type:'character',status:'ok'}))
const summary={version_line:'release',snapshot:db,entities}
const er='FIGHT_PROP_CHARGE_EFFICIENCY', atk='FIGHT_PROP_ATTACK_PERCENT'
const cr='FIGHT_PROP_CRITICAL', cd='FIGHT_PROP_CRITICAL_HURT'
const artifacts={rarity:5,level:20,sands:atk,goblet:'FIGHT_PROP_ICE_ADD_HURT',circlet:cd}
const roll=(prop_type,count,value_per_roll)=>({prop_type,count,value_per_roll,source:'untrusted-note'})
const request={db_character_id:10,level:90,artifacts,budget:{total:38,crit_total:30},
  substats:[roll(atk,8,.0496),roll(cr,21,.033),roll(cd,9,.066),roll(er,4,.0453)]}
const budget={exceeded:true,comparisons:{total:{status:'exceeded',used:42,limit:38},
  crit_total:{status:'within_limit',used:30,limit:30}}}
const data={request_fingerprint:'a'.repeat(64),database_source:db,reference_panel:{atk:2110},budget}
const receipt={code:0,panel_selection_fingerprint:'b'.repeat(64),data}
const options={contract_id:'dsh-panel-options-v1',data_version:db,rarity:5,level:20,
  substat_rolls:{state:'ready',mean:{[er]:.05505},tiers:{[er]:[.0453,.0518,.0583,.0648]}}}
const average='有效副词条按平均档计，含充能在内。'
const task='请从空白做一套拉表计算。澄雨、临霜，两人都用攻击沙、攻击杯、暴伤头。'+average

test('flow compares native lookups to this task, preserves the selectable panel and suppresses repeats',async t=>{
  const h=await harness(t,'flow',task)
  h.agent.status='running'
  const info={methods:['candidate.progress','data.query','candidate.summary'],features:[
    'candidate.fill.panel_reference.v1','data.panel_options.v1','data.panel_options.substat_rolls.v1']}
  h.domain.hello=async()=>info
  h.domain.runtimeIdentity=()=>info
  const context={version_line:'release',snapshot:db,
    items:entities.map(({name,...row})=>({...row,data:{character:{name}}}))}
  h.handlers['data.query']=(_,__,args)=>({context,panel:receipt,panel_options:options}[args.view])
  const query=(view,request)=>h.call('query_data',{view,request})
  await query('context_summary',{characters:[{id:10},{id:11}]})
  await query('panel_options',{rarity:5,level:20})
  const first=await query('panel',request)
  assert.ok(first.panel_reference_id)
  assert.equal(first.workflow?.authority,'advisory_only')
  assert.match(first.workflow.suggestion,/杯.*攻击力百分比.*申请为冰伤加成.*充能效率.*单档 0\.0453.*mean.*0\.05505/)
  assert.match(first.selection,/42 条，上限 38（超限）.*双暴合计 30 条.*budget\.total 含充能.*另限输出词条.*充能效率×4（每条 4\.53%）/)
  assert.doesNotMatch(first.workflow.suggestion+first.selection,/澄雨|临霜|untrusted-note|选用为/)
  assert.equal((await query('panel',request)).workflow,undefined)
  assert.match((await query('panel',{...request,db_character_id:11})).workflow.suggestion,/杯/)
  const corrected={...request,artifacts:{...artifacts,goblet:atk},
    substats:[...request.substats.slice(0,3),roll(er,4,.05505)]}
  assert.equal((await query('panel',corrected)).workflow,undefined)
  assert.match((await query('panel',request)).workflow.suggestion,/杯/)
  assert.equal(h.calls.filter(c=>c[1]==='data.query').length,7)
  await h.turn(2,task)
  assert.equal((await query('panel',request)).workflow,undefined)
})

function advise(text,req=request,stats=options,context=summary) {
  const turn={text}
  checkPanelRequest(turn,{view:'context_summary'},context)
  checkPanelRequest(turn,{view:'panel_options'},stats)
  return checkPanelRequest(turn,{view:'panel',request:req},{...receipt,panel_reference_id:'offered'})
}

// From the repository root in PowerShell:
// .\agent-runtime\node.exe --test --test-name-pattern=matrix plugins/dsh-genshin/tests/history-panel.test.mjs
// Independent spellings and property IDs keep parser changes from changing the expected answers.
test('panel matrix covers 420 triplets with wrong cups, matching cups and non-binding language',t=>{
  const common=[['攻','攻击力百分比',atk],['生','生命值百分比','FIGHT_PROP_HP_PERCENT'],
    ['防','防御力百分比','FIGHT_PROP_DEFENSE_PERCENT'],['精','元素精通','FIGHT_PROP_ELEMENT_MASTERY']]
  const sands=[...common,['充','元素充能效率',er]]
  const elements={火:'FIRE',水:'WATER',雷:'ELEC',草:'GRASS',岩:'ROCK',风:'WIND',冰:'ICE'}
  const cups=[...common,...Object.entries(elements).map(([name,code])=>[
    name+'伤',name+'元素伤害加成','FIGHT_PROP_'+code+'_ADD_HURT']),['物理伤','物理伤害加成','FIGHT_PROP_PHYSICAL_ADD_HURT']]
  const crowns=[...common,['暴击','暴击率',cr],['暴伤','暴击伤害',cd],['治疗','治疗加成','FIGHT_PROP_HEAL_ADD']]
  const prefixes=['别用','举例','假设','原方案','仅供参考','允许','可用','副词条','任选','无需','不能用','排除']
  const counts={wrong_cup:0,cup_only:0,matching:0,false_matches:0,non_binding:0,false_requirements:0}
  let first
  for(const s of sands)for(const [i,g] of cups.entries())for(const c of crowns){
    const right={...request,artifacts:{...artifacts,sands:s[2],goblet:g[2],circlet:c[2]}}
    const wrong={...request,artifacts:{...right.artifacts,goblet:cups[(i+1)%cups.length][2]}}
    const short=s[0]+g[0]+c[0]
    for(const text of ['澄雨，'+short,'澄雨 '+s[1]+'／'+g[1]+'／'+c[1],
      '澄雨 '+s[0]+'沙、'+g[0]+'杯、'+c[0]+'头','澄雨 主词条'+s[1]+'沙，'+g[1]+'杯，'+c[1]+'冠，副词条自选']){
      counts.wrong_cup++
      const hint=advise(text,wrong)
      if(hint?.includes('杯原文')&&!/沙原文|冠原文/.test(hint))counts.cup_only++
      else first??={text,hint,kind:'wrong_cup'}
      counts.matching++
      const unexpected=advise(text,right)
      if(unexpected){counts.false_matches++;first??={text,hint:unexpected,kind:'matching'}}
    }
    for(const prefix of prefixes){
      const text='澄雨'+prefix+short
      counts.non_binding++
      const hint=advise(text,wrong)
      if(hint){counts.false_requirements++;first??={text,hint,kind:'non_binding'}}
    }
  }
  t.diagnostic(JSON.stringify({counts,first}))
  assert.deepEqual(counts,{wrong_cup:1680,cup_only:1680,matching:1680,false_matches:0,non_binding:5040,false_requirements:0})
})

test('explicit triplet spellings share the same mapping without filling in an ambiguous crown',()=>{
  for(const text of ['澄雨，攻攻暴伤','澄雨，攻击力百分比／攻击力百分比／暴击伤害',
    '澄雨 主词条为攻击力% / 攻击力％ / 爆伤','澄雨、临霜 各用四件套，攻攻暴伤',
    '澄雨 攻击沙漏，攻击杯，暴击伤害冠，副词条自选','澄雨 攻击力／火元素伤害加成／暴击伤害']){
    const hint=advise(text)
    assert.match(hint,/杯.*冰伤加成/,text)
    assert.doesNotMatch(hint,/沙原文|冠原文/,text)
  }
  assert.match(advise('澄雨 元素充能效率沙、雷伤杯、爆击率头'),/沙.*元素充能效率.*杯.*雷伤加成.*冠.*暴击率/)
  for(const text of ['澄雨 攻击力沙、冰元素伤害加成杯、暴伤头','澄雨 攻冰爆伤','澄雨，攻攻暴',
    '澄雨 “攻攻暴伤”','澄雨，别用攻攻暴伤','澄雨可用攻攻暴伤','澄雨无需攻攻暴伤','澄雨，副词条攻/攻/暴伤',
    '澄雨 主词条攻攻暴伤？','澄雨 举例攻攻暴伤','澄雨 原方案攻攻暴伤，仅作参考',
    '澄雨 攻攻暴伤。改为冰伤杯','澄雨 攻攻暴伤。澄雨主词条自选','临霜攻击沙、攻击杯、暴伤头',
    '澄雨 攻攻暴伤。改为攻冰暴伤','澄雨 攻攻暴伤。杯子可换','澄雨 攻攻暴伤/暴击率',
    '澄雨和临霜均用四件套，临霜攻攻暴伤','澄雨 充能，生命，精通都要高',
    '澄雨和临霜，攻攻暴伤','澄雨 攻攻暴伤或攻冰暴伤','澄雨，固定攻击/攻击/暴伤'])
    assert.equal(advise(text),undefined,text)
  assert.equal(advise('澄雨 攻攻暴伤',request,options,{...summary,entities:[...entities,{...entities[0],id:88}]}),undefined)
})

test('only bind an observed tier to a general average rule and the same database and template',()=>{
  assert.match(advise(average),/充能效率.*单档.*0\.05505/)
  for(const text of ['澄雨副词条按平均档计。临霜自选。','> '+average,'副词条按最低档计。',
    average+'充能每条按 4.53%。',average+'充能取 0.0453。',average+'充能采用最低档。',average+'数值取整。'])
    assert.equal(advise(text),undefined,text)
  for(const patch of [{contract_id:'unknown'},{rarity:4},{level:16},{data_version:{...db,upstream_commit:'stale'}},
    {data_version:{...db,version_line:'beta'}},{substat_rolls:{...options.substat_rolls,state:'ambiguous'}},
    {substat_rolls:{...options.substat_rolls,tiers:{}}},{substat_rolls:{...options.substat_rolls,mean:{}}}])
    assert.equal(advise(average,request,{...options,...patch}),undefined)
  for(const row of [roll(er,4,.05505),roll(er,4,.055),roll(er,0,.0453),roll(er,4,5.505),roll(cr,4,.0453),null])
    assert.equal(advise(average,{...request,substats:[row]}),undefined)
})

test('progress compares the current matched receipt after a change, independent of earlier lookups',async t=>{
  const h=await harness(t,'guided',task)
  await h.call('candidate',{action:'new_plan',expected_revision:0})
  const actor={id:'a',name:'澄雨',db_character_id:10}
  const row={id:'a',db_character_id:10,state:'matched',source_state:'matched',artifacts}
  const progress=async(change,revision=head.revision)=>{
    h.handlers['candidate.progress']={...head,revision,input:{characters:[actor]},
      panel_review:{characters:[{...row,...change}]}}
    return (await h.call('candidate',{action:'progress'})).workflow?.suggestion??''
  }
  assert.match(await progress({}),/角色编号 10.*杯.*选用为冰伤加成/)
  assert.doesNotMatch(await progress({},head.revision-1),/主词条/)
  for(const patch of [{state:'changed'},{source_state:'changed'},{artifacts:{...artifacts,goblet:atk}}])
    assert.doesNotMatch(await progress(patch),/主词条/)
})

test('show ratio units and shared bounds without treating unspent rolls or flat stats as errors',()=>{
  const normal={...request,budget:{total:35},substats:[roll('FIGHT_PROP_ELEMENT_MASTERY',9,19.815),roll('FIGHT_PROP_ATTACK',4,15),
    roll(cr,10,.033),roll(er,10,.05505)]}
  const hint=panelHint(normal,{budget:{comparisons:{total:{used:33,limit:35,status:'within_limit'}}}})
  assert.match(hint,/33 条，上限 35（上限内）.*元素精通×9（每条 19.815）.*固定攻击力×4（每条 15）.*每条 3.3%.*每条 5.505%/)
  assert.doesNotMatch(hint,/超限|另限输出词条|核对单位|容量不足/)
  assert.match(panelHint({substats:[roll(er,1,5.505)]},{}),/1 表示 100%.*核对单位.*每条 550.5%/)
  const conflict={...normal,substats:[roll(cr,24,.033),roll(cd,11,.066)]}
  const issue={code:'shared_slot_capacity_exceeded',requested:35,maximum_allocatable_upper_bound:34}
  const panel=panelChoices().offer({},conflict,{...receipt,data:{...data,budget:{used:35,crit_used:35},
    contributions:[{source:'x'.repeat(40000)}],roll_feasibility:{status:'infeasible',issues:[issue]}}},{})
  const first=replyPages().offer('tester',undefined,'gs_query_data',panel)
  assert.ok(first.reply_page&&first.panel_reference_id)
  assert.match(first.selection,/申请 35，上界 34.*争用.*指定理论面板/)
  assert.ok(Buffer.byteLength(JSON.stringify(first.selection))<=1700)
})
