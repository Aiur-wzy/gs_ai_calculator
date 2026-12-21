import test from 'node:test'
import assert from 'node:assert/strict'
import {toolAdvice} from '../host/workflow.mjs'
import {checkPanelRequest,checkSelectedPanels} from '../host/request-stats.mjs'

const db={upstream_commit:'current',version_line:'release'}
const summary={version_line:'release',snapshot:db,entities:[
  {status:'ok',entity_type:'character',name:'测试甲',id:21},
  {status:'ok',entity_type:'character',name:'测试乙',id:22},
  {status:'ok',entity_type:'weapon',name:'武器丙',id:21}
]}
const task='请计算测试甲、测试乙均用生命／生命／治疗。武器丙，额外文本。'
const hp='FIGHT_PROP_HP_PERCENT'
const artifacts={sands:hp,goblet:'FIGHT_PROP_WATER_ADD_HURT',circlet:'FIGHT_PROP_HEAL_ADD'}
const ask={view:'panel',request:{db_character_id:21,artifacts}}
const ready={code:0,panel_reference_id:'id',data:{database_source:db}}
const load=turn=>checkPanelRequest(turn,{view:'context_summary'},summary)
const advise=(text,q=ask)=>{
  const turn={text}
  load(turn)
  return checkPanelRequest(turn,q,ready)
}

test('only the same turn, line, source and character can get a panel reminder',()=>{
  const turn={text:task}
  const entry={current:turn,primary:{document:null,revision:4},planning:()=>false,reads:1}
  const hint=(args,result)=>toolAdvice(entry,'gs_query_data',args,result)
  assert.equal(hint(ask,ready),undefined)
  hint({view:'context_summary'},summary)
  const result=hint(ask,ready)
  assert.equal(result.authority,'advisory_only')
  assert.match(result.suggestion,/杯.*生命值百分比.*水伤加成/)
  assert.doesNotMatch(result.suggestion,/额外文本|测试甲|武器丙|测试乙/)
  assert.equal(checkPanelRequest({text:task},ask,ready),undefined)
  for(const patch of [{upstream_commit:'other'}, {version_line:'beta'}])
    assert.equal(hint(ask,{...ready,data:{database_source:{...db,...patch}}}),undefined)
  assert.equal(hint(ask,{code:1}),undefined)
  assert.equal(hint({...ask,request:{db_character_id:23,artifacts}},ready),undefined)
  assert.equal(hint({...ask,request:{db_character_id:21,artifacts:{...artifacts,goblet:hp}}},ready),undefined)
  entry.waiting=true
  assert.equal(hint(ask,ready),undefined)
  checkPanelRequest(turn,{view:'context_summary'},{...summary,entities:[{...summary.entities[0],name:'测试丁'}]})
  assert.equal(checkPanelRequest(turn,ask,ready),undefined)
})

test('skip ambiguous, quoted, negative or multiple choices and recognize different builds',()=>{
  for(const text of ['测试甲，不用生生治疗','测试甲，生生治疗或生水治疗','测试乙测试甲，生生治疗',
    '测试甲，精精爆','测试甲，生水治疗','生生治疗，测试甲','测试甲攻攻暴击率；测试甲充风暴伤',
    '> 测试甲精精精','```测试甲 充/火/暴伤```','测试甲只给生命','测试甲，主词条自选，攻攻暴伤'])
    assert.equal(advise(text),undefined,text)
  for(const text of ['测试甲，精精精','测试甲 充能雷伤暴击率','测试甲，攻/岩/爆伤','测试甲防防暴击',
    '测试甲 攻击力／物理伤害／暴击伤害','测试甲，充能、草伤、精通'])
    assert.match(advise(text),/主词条.*沙.*杯.*冠/)
})

test('progress only compares a matching selection against a unique database identity at this revision',()=>{
  const row={id:'a',db_character_id:21,artifacts,state:'matched',source_state:'matched'}
  const actor={id:'a',name:'测试甲',db_character_id:21}
  const progress=(change={},actors=[actor])=>({input:{characters:actors},revision:4,
    panel_review:{characters:[{...row,...change}]}})
  const entry={current:{text:task},primary:{document:null,revision:4},row:{task:{}},planning:()=>false,reads:1}
  const query=revision=>toolAdvice(entry,'gs_candidate',{action:'progress'},{...progress(),revision})
  assert.match(query(4).suggestion,/角色编号 21.*杯.*panel_reselect/)
  assert.equal(query(3),undefined)
  for(const change of [{source_state:'changed'},{state:'changed'},{id:'b'},{db_character_id:22}])
    assert.equal(checkSelectedPanels(task,progress(change)),undefined)
  assert.equal(checkSelectedPanels(task,progress({},[actor,actor])),undefined)
  const imported={state:'unavailable',reason:'receipt_missing',declaration_only:{db_character_id:21,artifacts}}
  const hint=checkSelectedPanels(task,progress(imported))
  assert.match(hint,/角色编号 21.*杯.*文件声明.*缺少原选用记录/)
  assert.doesNotMatch(hint,/选用为/)
  for(const change of [{reason:'history_limit'},{reason:'invalid_evidence'},{declaration_only:{db_character_id:22,artifacts}}])
    assert.equal(checkSelectedPanels(task,progress({...imported,...change})),undefined)
})
