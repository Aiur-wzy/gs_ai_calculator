import test from 'node:test'
import assert from 'node:assert/strict'
import {summarizeContext} from '../host/data-summary.mjs'

const bytes = value => Buffer.byteLength(JSON.stringify(value))
const section = (s,path) => s.sections.find(row=>row.pointer===s.pointer+'/data/'+path)
const snapshot = {
  version_line:'beta',game_version:'one','game_version:beta':'two',
  upstream_commit:'release-id','upstream_commit:beta':'beta-id',
  fingerprint:'snapshot',manual_content_fingerprint:'manual',entity_publication_fingerprint:'public',
  upstream_version_evidence:'internal evidence'.repeat(1000),
}
const context = (...items) => ({version_line:'beta',snapshot,items})
const ok = (entity_type,id,body,request={}) => ({
  status:'ok',entity_type,id,request:{id,...request},content_fingerprint:'fingerprint-'+id,
  data:{[entity_type]:{id,name:'测试实体',version_line:'beta'},...body},
})
const description = '组合伤害|{param3:F1P}*2 + {param1:F2}秒'
test('replacing the last hit is conditional accounting, isolated from source coefficients',()=>{
  const skill={id:17,slot:'skill',desc_status:'present',desc_template:'强化期间每段攻击的最后一击替换为另一种伤害。',
    params:{4:{param_desc:['第一段伤害|{param2:F1P}','二段伤害|{param5:F2P}*3','三段伤害|{param1:F2P}*2+{param2:F2P}',
      '额外一段伤害|{param3:F1P}','四段伤害|{param3:F1P}/{param2:F1P}']}}}
  const source=context(ok('character',42,{skills:[skill]}))
  const before=structuredClone(source)
  const view=summarizeContext(source)
  assert.equal(view.hit_review.acceptance_effect,'none')
  assert.deepEqual(view.hit_review.samples,[{skill_pointer:'/items/0/data/skills/0',more:false,examples:[
    {param:2,listed:1,remaining_if_last_replaced:0},{param:5,listed:3,remaining_if_last_replaced:2}]}])
  assert.deepEqual(section(view,'skills/0').param_desc,skill.params[4].param_desc)
  assert.deepEqual(source,before)
  skill.desc_template='每段攻击的最后一击额外造成伤害。'
  assert.equal(summarizeContext(source).hit_review,undefined)
  skill.desc_template='每段攻击造成的最后一次伤害，改为造成全新伤害。'
  assert.equal(summarizeContext(source).hit_review.samples.length,1)
  skill.desc_status='missing'
  assert.equal(summarizeContext(source).hit_review,undefined)
})
const reference = level => ({
  status:'ready',
  items:[{
    text:description,status:'ready',level:{table_level:level,effective_level_status:'not_requested'},
    description_pointer:'/skills/0/params/'+level+'/param_desc/0',
    references:[{token:'param3',index:2,raw_value:1.2345678912345678,status:'ready',display:'123.5%'}],
    unresolved_tokens:[],
  }],
})
const params = level => ({
  param_list:[level/3,0,1.2345678912345678,0],param_desc:[description,''],
  parameter_references:reference(level),add_props:{boost:0.1234567890123456},buff_zone:'bonus',
})

test('preserves original table levels, tokens, precision, mechanism text and snapshot identity',()=>{
  const requested = {levels:[2,8],sections:['character','skills']}
  const missing = [{path:'skills[1].params',value:8,reason:'source_missing'}]
  const skill = {id:50,slot:'skill',name:'技能',desc_template:'命中三次时触发。\n持续时间按表内参数。',desc_status:'present',
    desc_source:{table:'source',upstream_commit:'beta-id'},params:{2:params(2),8:params(8)}}
  const raw = context(ok('character',42,{skills:[skill,{id:51,params:{2:params(2)}}],
    selection:{requested,not_requested:['talents'],missing}},requested))
  const original = structuredClone(raw)
  const s = summarizeContext(raw)
  assert.deepEqual(raw,original)
  assert.equal(s.next,null)
  assert.equal(s.pointer,'/items/0')
  assert.equal(s.snapshot.fingerprint,'snapshot')
  assert.equal(s.snapshot.manual_content_fingerprint,'manual')
  assert.equal(s.snapshot.entity_publication_fingerprint,'public')
  assert.equal(s.snapshot['game_version:beta'],'two')
  assert.equal(s.snapshot['upstream_commit:beta'],'beta-id')
  assert.equal(s.item.content_fingerprint,'fingerprint-42')
  assert.deepEqual(s.item.request,{id:42,...requested})
  assert.deepEqual(section(s,'selection').missing,missing)
  assert.deepEqual(section(s,'selection').not_requested,['talents'])
  const row = section(s,'skills/0')
  assert.equal(row.id,50)
  assert.equal(row.desc_template,skill.desc_template)
  assert.deepEqual(row.param_desc,[description,''])
  assert.deepEqual(Object.keys(row.params),['2','8'])
  for(const level of [2,8]) {
    assert.deepEqual(row.params[level].param_list,skill.params[level].param_list)
    assert.deepEqual(row.params[level].add_props,skill.params[level].add_props)
  }
  assert.ok(s.omitted.includes('desc_source'))
  assert.ok(!JSON.stringify(s).includes('123.5%'))
  assert.ok(!JSON.stringify(s).includes('internal evidence'))
  assert.match(s.reading,/param_list\[N-1\]/)
})

test('different descriptions stay at their own levels and ambiguous tokens stay unresolved',()=>{
  const incomplete = params(8)
  incomplete.param_desc = ['附加效果|{param9:P}']
  incomplete.parameter_references = {status:'partial',items:[{
    status:'partial',text:incomplete.param_desc[0],
    unresolved_tokens:[{token:'{param9:P}',reason:'parameter_index_missing'}],
    references:[{token:'param9',index:8,status:'parameter_missing',raw_value:null}],
  }]}
  const s = summarizeContext(context(ok('character',45,{skills:[{params:{2:params(2),8:incomplete}}]})))
  const row = section(s,'skills/0')
  assert.equal(row.param_desc,undefined)
  assert.equal(row.params[2].param_desc[0],description)
  assert.equal(row.params[8].param_desc[0],'附加效果|{param9:P}')
  const issue = row.params[8].parameter_references.items[0]
  assert.equal(issue.param_desc_index,0)
  assert.equal(issue.unresolved_tokens[0].reason,'parameter_index_missing')
  assert.equal(issue.references[0].status,'parameter_missing')
  assert.equal(issue.references[0].raw_value,null)
})

test('preserves constellation, conditional variants, unlock text and independent annotation content',()=>{
  const extra = {info_type:'inherent_skill',proud_skill_group_id:29,source_id:29,name:'额外机制',
    content:'[测试实体] 固有天赋「额外机制」（参数组 29）\n描述：生效条件\n  Lv1: 0.123457, 0\n解锁条件：角色突破 4',
    desc_status:'present',desc_template:'生效条件',params:{1:{param_desc:[],param_list:[0.12345678912345,0]}},
    description_variants:[{level:1,desc_status:'present',desc_template:'生效条件'},
      {level:2,desc_status:'present',desc_template:'另一个等级的机制'}]}
  const raw = context(ok('character',5,{extra_info:[extra,{content:'人工补充文段',info_type:'note'}],
    talents:[{level:3,id:303,desc_template:'技能等级提升',param_list:[3,0]}],
    annotations:[{target_id:29,content:'独立注释'}]}))
  const s = summarizeContext(raw)
  const passive = section(s,'extra_info/0')
  assert.equal(passive.content_extra,'解锁条件：角色突破 4')
  assert.equal(passive.params[1].param_list[0],0.12345678912345)
  assert.equal(passive.description_variants[0].same_description,true)
  assert.equal(passive.description_variants[1].desc_template,'另一个等级的机制')
  assert.equal(section(s,'extra_info/1').content,'人工补充文段')
  assert.equal(section(s,'talents/0').level,3)
  assert.equal(section(s,'annotations').value[0].content,'独立注释')
  assert.ok(!JSON.stringify(s).includes('0.123457, 0'))
})

test('each response covers one identity including missing entities, refinement and set thresholds',()=>{
  const publication = {entity_status:'unknown',requires_usage_confirmation:true,usage_notice:'需确认',
    evidence:[{raw_evidence:'very long'.repeat(4000)}]}
  const affix = {affix_id:4,source_level:0,param_list:[0.30000001192092896,0],
    desc_template:'触发一次。',source_missing_fields:['level'],source_refs:[{table:'row'}],
    add_props:[{propType:'stat',value:0.1}]}
  const weapon = ok('weapon',4,{weapon:{id:4,name:'武器',publication,
    properties:[{init_value:45.67890123456,source_refs:[]}]},
    effects:[{source_index:0,refinements:[{refinement:1,...affix}]}],
    data_version:{version_line:'beta',upstream_commit:'beta-id'},warnings:['资料待核对']},{refinement:1})
  const set = ok('artifact_set',4,{effects:[
    {required_count:2,relation_status:'present',effect:affix},
    {required_count:4,relation_status:'source_missing',effect:null}]},{set_thresholds:[2,4]})
  const raw = context(weapon,set,{entity_type:'character',id:8,status:'error',
    request:{id:8},error:{code:404,reason:'not_found',message:'无数据'}})
  const s = summarizeContext(raw)
  assert.equal(s.item.publication.requires_usage_confirmation,true)
  assert.equal(s.item.publication.evidence,undefined)
  assert.ok(s.omitted.includes('publication.evidence'))
  assert.deepEqual(s.next,{item:1,page:1})
  assert.equal(section(s,'weapon').properties[0].init_value,45.67890123456)
  const refinement = section(s,'effects/0').refinements[0]
  assert.equal(refinement.refinement,1)
  assert.equal(refinement.source_level,0)
  assert.deepEqual(refinement.param_list,affix.param_list)
  assert.deepEqual(refinement.add_props,affix.add_props)
  assert.deepEqual(refinement.source_missing_fields,['level'])
  assert.equal(section(s,'data_version').upstream_commit,'beta-id')
  assert.equal(section(s,'warnings').value[0],'资料待核对')
  const second = summarizeContext(raw,s.next)
  assert.equal(second.item.entity_type,'artifact_set')
  assert.equal(section(second,'effects/0').required_count,2)
  assert.equal(section(second,'effects/0').effect.desc_template,affix.desc_template)
  assert.equal(section(second,'effects/1').effect,null)
  assert.equal(section(second,'effects/1').relation_status,'source_missing')
  const failed = summarizeContext(raw,second.next)
  assert.equal(failed.item.status,'error')
  assert.equal(failed.sections[0].reason,'not_found')
  assert.equal(failed.next,null)
})

test('bounded continuation preserves oversized Unicode text, escapes and each level without splitting surrogates',()=>{
  const text = '附加「💠」\n"\\'.repeat(1500)
  const table = Object.fromEntries(Array.from({length:15},(_,i)=>[i+1,params(i+1)]))
  const raw = context(ok('character',6,{skills:[{id:333,desc_template:text,params:table}]}),ok('weapon',9,{}))
  const rows = []
  let cursor = {item:0,page:1}
  do {
    const s = summarizeContext(raw,{...cursor,maxBytes:4096})
    assert.ok(bytes(s)<=4096)
    assert.equal(s.item.id,6)
    assert.equal(s.page,cursor.page)
    rows.push(...s.sections)
    cursor=s.next
  } while(cursor.item===0)
  assert.deepEqual(cursor,{item:1,page:1})
  const fragments = rows.filter(r=>r.json_fragment)
  assert.ok(fragments.length>1)
  assert.ok(fragments.every((r,i)=>r.part===i+1 && r.json_fragment.isWellFormed()))
  assert.equal(fragments.at(-1).last_part,true)
  assert.equal(JSON.parse(fragments.map(r=>r.json_fragment).join('')).desc_template,text)
  for(const [level,values] of Object.entries(table))
    assert.deepEqual(rows.find(r=>r.pointer.endsWith('/params/'+level)).param_list,values.param_list)
})

test('invalid selections and unrelated replies fail instead of returning a different entity',()=>{
  const raw = context(ok('character',6,{}))
  for(const options of [null,{item:-1},{item:1},{item:0.5},{page:0},{page:'1'},{page:2},{maxBytes:1}])
    assert.throws(()=>summarizeContext(raw,options),/context_summary_invalid/)
  for(const value of [null,{},context(),context({status:'ok',entity_type:'other',data:{}})])
    assert.throws(()=>summarizeContext(value),/context_summary_invalid/)
})

test('keeps differing source revisions, shared owners, missing depot links and ordered piece identities',()=>{
  const source = {table:'raw',record_id:7,upstream_commit:'different-revision'}
  const refs = [{kind:'skill',source_id:7,status:'shared_depot_record',normalized_owners:[16,17],
    raw_sources:[{pointer:'/9',source_path:'raw/source/path'}]},
    {kind:'talent',source_id:8,status:'source_missing',normalized_owners:[],raw_sources:[]}]
  const pieces = [{artifact_id:29,equip_type:'slot',rarity:4,codex_id:601},
    {artifact_id:30,equip_type:'slot',rarity:5,codex_id:602}]
  const raw = context(ok('character',5,{skills:[{id:7,desc_status:'legacy_unverified',desc_source:source}],
    depot_navigation:{state:'ready',depots:[{skill_depot_id:9,references:refs}]}}),
    ok('artifact_set',6,{piece_refs:pieces,piece_refs_truncated:true,piece_refs_total:120}))
  const first = summarizeContext(raw)
  assert.deepEqual(section(first,'skills/0').desc_source,source)
  const group = section(first,'depot_navigation/depots/0')
  assert.equal(group.skill_depot_id,9)
  assert.deepEqual(group.references[0].normalized_owners,[16,17])
  assert.equal(group.references[0].raw_source_count,1)
  assert.equal(group.references[1].status,'source_missing')
  assert.equal(group.references[1].raw_source_count,0)
  const second = summarizeContext(raw,first.next)
  const {columns,rows} = section(second,'piece_refs')
  assert.deepEqual(rows.map(values=>Object.fromEntries(columns.map((k,i)=>[k,values[i]]))),pieces)
  assert.equal(section(second,'piece_refs_truncated').value,true)
  assert.equal(section(second,'piece_refs_total').value,120)
})
