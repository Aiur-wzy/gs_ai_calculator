// Synthetic workflow stress case for the offline test only. Counts, gauges,
// skill variants, buffs and travel times are deliberate test assumptions.
// Never use this as a strategy, a benchmark answer or an example in a skill.
import assert from 'node:assert/strict'

export const source='离线编排流程试走。按原题四人、满能、40秒和60帧。试验的时点、产球与条件未实测，只核对工具回执，不作为玩家结果。'
const actors=[
  ['ana',10000149,2,15517,1,15046,50,'cryo','CRITICAL_HURT',[12,8,8,8],42],
  ['od',10000150,2,11437,5,15046,60,'cryo','CRITICAL_HURT',[12,8,7,6],35],
  ['dan',10000147,0,12502,3,15017,60,'electro','ATTACK_PERCENT',[0,0,9,14],25],
  ['alo',10000148,6,13407,5,15048,70,'electro','CRITICAL',[4,8,8,11],35]
]
export const team=actors.map(([actor_id,db_character_id,constellation,weapon_id,refinement,set_id])=>({
  actor_id,db_character_id,level:90,constellation,talent_base_levels:{normal:10,skill:10,burst:10},
  weapon:{weapon_id,level:90,ascension:6,refinement},artifact_sets:[{set_id,count:4}]
}))
const rolls=[['CRITICAL',.033],['CRITICAL_HURT',.066],['ATTACK_PERCENT',.05],['CHARGE_EFFICIENCY',.055]]
export const panels=team.map(({db_character_id,level,weapon,artifact_sets},i)=>{
  const [circlet,counts,total]=actors[i].slice(8)
  return {db_character_id,level,weapon,artifact_sets,
    artifacts:{rarity:5,level:20,sands:'FIGHT_PROP_ATTACK_PERCENT',goblet:'FIGHT_PROP_ATTACK_PERCENT',
      circlet:'FIGHT_PROP_'+circlet},
    substats:rolls.flatMap(([prop,value_per_roll],j)=>counts[j]?[{
      prop_type:'FIGHT_PROP_'+prop,count:counts[j],value_per_roll,source:'平均档，隔离流程探针，数值用于复核输入'
    }]:[]),budget:{total,crit_total:30}}
})

export function setup(panels,qualifications,templates) {
  assert.equal(qualifications.database_release_id,'db-7.3.50-r1','review fixture before changing the snapshot')
  const model=structuredClone(templates.stellar_superconduct)
  const {mechanics,qualification}=model.replacements.stellar_superconduct
  const eligible=qualifications.entries.filter(x=>x.capability_tags.includes(qualification.capability_tag))
  const providers=team.filter(row=>eligible.some(x=>x.character_id===row.db_character_id)).map(x=>x.actor_id)
  assert.deepEqual(providers,['ana','od','dan'])
  Object.assign(qualification,{provider_ids:providers,source:'按本次数据库资格查询',status:'confirmed'})
  mechanics.source='本次查询返回的普通帧机制模板'
  const assumed={source,status:'assumed'}
  return {source,initial_frontline:'dan',damage_report:{mode:'explicit',end:40},
    expected_enemy:{level:90,resistance:{default:.1}},enemy:{level:100,resistance:{default:.1}},
    characters:actors.map(([id,,,,,,energy_capacity,element],i)=>({
      id,panel_reference_id:panels[i].panel_reference_id,element,energy_capacity,initial_energy:energy_capacity
    })),
    elemental_model:{schema_version:1,ruleset:'gauge-multi-aura-v4',
      target:{id:'target',kind:'ordinary',knowledge:'known',initial_auras:[],
        freeze:{freezable:true,resistance:0,...assumed}},
      profiles:['electro','cryo'].flatMap(element=>[
        {id:element,element,application:'apply',gauge_units:1,icd:{kind:'none'},...assumed},
        {id:element+'.no',element,application:'none',...assumed}
      ]),
      swirl_damage:{icd:{kind:'sequence',reset_seconds:.5,sequence:[1,1,0]},...assumed}},
    special_reaction_model:model}
}

export function segments(){
 const first=[['de','dan','e',48],['sa','alo','s',9]]
 const common=[['ae','alo','e',32],['aq','alo','q',83],['so','od','s',9],['oe','od','e',36],['oe2','od','e',45],['sd','dan','s',9]]
 const main=[['dq','dan','q',88],['sn','ana','s',9],['ne','ana','e',48],['pre','ana','a',22],['nq','ana','q',96]]
 const normal=(prefix,n)=>[20,21,26,27,35].slice(0,n).map((v,i)=>[prefix+(i+1),'ana','a',prefix==='n' && i===4 ? v+106:v])
 const eee=[['c1','ana','e',54],['c2','ana','e',60],['c3','ana','e',90]]
 const tail1=[...normal("m",3),['d1','ana','d',10],...normal("l",5),['d2','ana','d',12],['x','ana','a',25]]
 const tail2=[['x','ana','a',22],['sto','od','s',9],['ote','od','e',38],['ote2','od','e',44]]
 const rows1=[...first,...common,...main,...normal('n',5),...eee,...tail1]
 const rows2=[['sa','alo','s',9],...common,['de','dan','e',41],...main,...normal('n',5),...eee,...tail2]
 const sum=rows=>rows.reduce((n,r)=>n+r[3],0)
 const starts=[0,1248,2302]
 const rows3=rows2.splice(-3)
 const kind={e:'elemental_skill',q:'elemental_burst',a:'normal_attack',d:'dash',s:'switch'}
 return [rows1,rows2,rows3].map((rows,i)=>{
   const available=(starts[i+1]??2400)-starts[i]
   if(sum(rows)<available)rows.at(-1)[3]+=available-sum(rows)
   return {id:['first','last','finish'][i],starts:[+(starts[i]/60).toFixed(6)],fps:60,
     steps:rows.map(([id,actor,ty,d])=>[id,actor,'action.'+kind[ty],d])}
 })
}

const ids=segments().flatMap(({id,steps})=>steps.map(([key])=>[key,id+'.1.'+key]))
const select=keys=>({ids:ids.filter(([key])=>keys.split(' ').includes(key)).map(([,id])=>id)})
const act=(keys,occupation,rest={})=>({select:select(keys),occupation,switch_after:'occupation_end',
  energy:null,cooldown:null,...rest})
const cd=(group,duration)=>({group,duration,start:'action_start',charges:1,recovery:'sequential'})
const energy=amount=>({energy:{amount,required:amount},spend:{offset:0,order:1}})
const talent=(slot,skill_id,effective_level=10,variant='tap',checked_ranks)=>({
  variant,talent_source:{slot,skill_id,...(checked_ranks?{checked_ranks}:{})},effective_level
})
const seq=(offsets,order)=>({offsets,orders:offsets.map((_,i)=>order+i)})
const types={e:'elemental_skill',a:'normal_attack',q:'elemental_burst'}
const atk=(id,skill,element,t,param,times,silent=false,order=10)=>({
  id,...seq(times,order),prototype_hit:{skill,hit_name:skill,damage_type_ids:['damage.'+types[t]],
    damage_system:'classic',element,multiplier:{param}},
  application:{target_id:'target',landed:true,profile_id:element+(silent?'.no':''),area_id:'battlefield.primary'}
})
const special=(id,element,param,times,order=40)=>({
  id,kind:'direct_stellar_damage',target_id:'target',area_id:'battlefield.primary',...seq(times,order),
  ability_profile:{profile_id:'test.'+id,profile_revision:1,authority:'explicit_assumption',
    source_refs:[{kind:'manual',note:source}],parameters:{reaction_type:'stellar_superconduct',element,
      scaling_stat:'atk',multiplier:{param},count:1,component:'hit'}}
})
const ball=(element,count,t,flight=.33,id='drop',order=50,source_kind='skill')=>[
  {id,type:'energy_spawn',particle_type:'particle',source_kind,element,count,...seq([t],order)},
  {id:'take'+id,type:'energy_credit',spawn_id:id,count,...seq([+(t+flight).toFixed(6)],order+1)}
]

export const first=[
  act('de',.62,{...talent('skill',11472),cooldown:cd('dan.e',18),
    attacks:[atk('blade','涤尘准锚','electro','e',1,[.34])],rotation_events:ball('electro',4,.35)}),
  act('nq',1.52,{...talent('burst',11495),cooldown:cd('ana.q',18),...energy(50),
    special_reaction_events:[special('night','cryo',7,[1.31])]})
]
const ticks=t=>Array.from({length:9},(_,i)=>+(t+2*i).toFixed(2))
export const rest=[
  act('sa so sd sn sto',.12,{cooldown:cd('swap',1)}),
  act('d1 d2',.13),
  act('ae',.47,{...talent('skill',11482,13,'tap',[3]),cooldown:cd('alo.e',15),
    attacks:[atk('spear','伏袭霆击','electro','e',1,[.22])],rotation_events:ball('electro',5,.22,.5)}),
  act('aq',1.36,{...talent('burst',11485,13,'tap',[5]),cooldown:cd('alo.q',18),...energy(70),
    attacks:[atk('field','轰霆猎场','electro','q',1,ticks(1.11)),atk('bite','图加林','electro','q',2,ticks(1.14),true,30)]}),
  act('oe ote',.54,{...talent('skill',11502),cooldown:cd('od.e',15),
    attacks:[atk('cast','柔板','cryo','e',1,[.26])],rotation_events:ball('cryo',4,.31)}),
  act('oe2 ote2',.72,{...talent('skill',11502),cooldown:cd('od.alt',15),
    attacks:[atk('ice','破晓终奏','cryo','e',2,[.12]),atk('ice2','破晓终奏','cryo','e',2,[.31,.51],true,15)],
    special_reaction_events:[special('finish','cryo',3,[.68])]}),
  act('dq',1.4,{...talent('burst',11475),...energy(60),cooldown:cd('dan.q',18),
    attacks:[atk('entry','净世卫仪','electro','q',1,[.33]),atk('middle','净世卫仪','electro','q',3,[.52,.72,.92],true,14),
      atk('end','净世卫仪','electro','q',4,[1.16],false,21)],
    special_reaction_events:[special('blast','electro',2,[.36]),special('close','electro',5,[1.2],44)]}),
  act('ne',.74,{...talent('skill',11492,10,'hold'),cooldown:cd('ana.e',15),
    attacks:[atk('hold','极星圣裁','cryo','e',2,[.52])],rotation_events:ball('cryo',4,.55)}),
  ...['pre n1 m1 l1 x','n2 m2 l2','n3 m3 l3','n4 l4','n5 l5'].map((k,i)=>{
    const title='圣佑之枪'+(i+1)
    const attacks=[atk('spear'+i,title,'cryo','a',6+i,[.16])]
    if([1,3,4].includes(i))attacks.push(atk('off'+i,title,'cryo','a',6+i,i===1?[.21]:[.21,.27],true,17))
    return act(k,[.31,.33,.41,.43,.54][i],{...talent('skill',11492),attacks,
      special_reaction_events:[special('stab'+i,'cryo',11+i*2,[[.26,.3,.36,.39,.51][i]])]})
  }),
  ...[1,2,3].map(i=>act('c'+i,[.83,.95,1.42][i-1],{...talent('burst',11495),
    ...(i===1?{attacks:[atk('swipe','裁灭','cryo','e',9,[.14]),atk('rest','裁灭','cryo','e',9,[.24,.34,.44,.54],true,16)]}:{}),
    special_reaction_events:[special('judgment'+i,'cryo',8+2*i,[[.71,.82,1.3][i-1]])]}))
]
export const weaponEvents=[
  {select:select('ae'),rotation_events:ball('clear',3,.29,.49,'fav',64,'weapon')},
  {select:select('pre'),rotation_events:[{id:'silver',type:'energy_direct',amounts:{ana:10},...seq([.27],58)}]}
]

// Bind explicitly to the observed reaction's action. Keep shared cooldown
// eligibility separate from this fixture's assumption about pickup distance.
export function hypotheticalParticles(items,starts) {
  const groups=new Map()
  for(const {action_id,t} of items) {
    assert.ok(starts.has(action_id))
    if(!groups.has(action_id))groups.set(action_id,[])
    const events=groups.get(action_id),n=events.length/2
    events.push(...ball('electro',1,+(t-starts.get(action_id)).toFixed(6),.4,'duo'+n,86+2*n,'other'))
  }
  return Array.from(groups,([id,rotation_events])=>({select:{ids:[id]},rotation_events}))
}

export function effects(requirements) {
  const note='离线工具试走，采用假设时段，未核实触发和实战覆盖。'
  function mk(who,affix,label,windows,reason) {
    const matches=requirements.filter(r=>r.provider_character_id===who && r.owner.affix_id===affix)
    assert.equal(matches.length,1,who+' '+affix)
    const b=matches[0].proposed_binding
    const dependencies={mode:'source_only',context_fingerprint:null,note}
    const parts=windows.map(([zone,stat,value,start,end,team=false],n)=>({
      label:label+' '+n,part_id:'part'+n,state:'resolved',reason:null,rule:{kind:'constant',value},
      conditions:[],dependencies,delivery:{kind:'buff',start,end,scope:'team',target:team?null:who,
        effect:{id:'e'+n,benefit_type_id:'benefit.'+zone+'.'+stat,zone,stat,applies_to:{mode:'all'}}}
    }))
    if(reason)parts.push({label:reason,reason,state:'excluded',part_id:'split0',rule:null,delivery:null,conditions:[],
      dependencies:{...dependencies,note:reason}})
    return {...b,coverage:{state:'complete',reviewed_by:'agent',note:label+'。'+note,
      source_fingerprint:b.source_fingerprint},parts}
  }
  const stat=(v,a,b)=>['stat_pct','atk',v,a,b]
  const react=(v,a,b)=>['reaction_bonus','stellar_superconduct',v,a,b]
  const ice=who=>mk(who,2150461,'幻灭',[react(.4,0,40),['crit_rate','all',.16,3.29,40]],'仅测星超导')
  return [
    mk('ana',1155170,'银昼',[[6.13,20.8],[26.81,38.35]].flatMap(([f,t])=>
      [stat(.4,f,t),['crit_dmg','all',.40,f,t]]),'直接回能独立记录在能量事件中'),
    ice('ana'),
    mk('od',1114374,'新枝',[[3.3,19.6],[23.3,39.6]].flatMap(([f,t])=>[0,1.6,3.8].flatMap(o=>
      [stat(.12,+(f+o).toFixed(3),t),react(.16,+(f+o).toFixed(3),t)]))),
    ice('od'),
    mk('dan',1125022,'狼末',[stat(.30,0,40)],'假定高血量'),
    mk('dan',2150171,'千岩',[[.36,17.9],[24.87,40]].map(([f,t])=>[...stat(.2,f,t),true]),'不测护盾'),
    mk('alo',1134074,'西风长枪',[],'假定技能暴击，微粒单独录入'),
    mk('alo',2150480,'炉火两件',[],'面板已含该两件套攻击，不再重复'),
    mk('alo',2150481,'炉火四件',[[4.6,20.8],[21.2,40]].flatMap(([f,t])=>[stat(.12,f,t),[...react(.50,f,t),true]]))
  ]
}
