// User text only selects a small vocabulary of decision aids. Do not inject
// quotes, entity names, tool results or a model's summary into privileged text.
// This projection never grants authority to edit, submit or change the mode.
import {digest} from '../task-digest.mjs'
import {taskInstruction,statedWindow} from './overview.mjs'

const group = /(?:全队|全体|队伍|整队|团队|team)\s*(?:总|期望|输出|的)*\s*(?:伤害|输出|dps|秒伤|总伤|damage)/iu
const solo = /(?:单人|自身|个人|本人|单角色|只看.{0,10}(?:伤害|输出|dps)|personal|individual)/iu
const maximize = /(?:最(?:高|大|优|强)|力求|争取|寻优|优化|尽量|尽可能|最大化|提高|提升|maximize|optim[iz]e|best)\s*.{0,27}(?:输出|伤害|总伤|秒伤|dps|damage|配装|词条|排轴)|(?:输出|伤害|总伤|秒伤|dps|damage|配装|词条|排轴).{0,15}(?:最优|最强|最大|最高|优化|拉满)/iu
// Only an unqualified grant can allow the worker to select an actor. A
// named recipient, an exception or ambiguous intent needs a manual choice.
const loadout = /^(?:请你?|允许|可以|可)?(?:全员|所有人|全队|每人|各人)?(?:的)?(?:(?:主词条[与和及、]|主)?(?:有效)?(?:副词条|词条分配|副属性)(?:的)?(?:分配)?(?:均|都)?(?:由你|可|你|自行|自己|自由|来|按需){1,4}(?:决定|定|选择|调整|优化|配平|安排|分配|定夺)|(?:自行|自由|按需|自己|你来)(?:重新)?(?:决定|调整|分配|优化|配平|安排|选择|更改|重配)(?:主副|有效副|副)?词条|substats?(?:allocation)?(?:are)?(?:uptoyou|free))$/iu
const limited=/(?:只|仅|(?<!上)限|禁止|不许|不得|不让|例外|除了?|单独|唯独)[^。！？\n]{0,14}(?:调|换|分配|词条|例外|其他人|主[ＣC]|辅助)|(?:沿用|照抄|保持|照搬).{0,10}(?:原配|原样|旧配|原来|原有)|(?:原配|照旧|其余固定|其他人不动|例外|特殊限制)/iu
const veto=/(?:不[得要许准用必能可]|不允许|勿|(?<!分)别|免|无需|无须|禁止|不需要|不要再)[^。？！\n]{0,12}(?:寻优|试算|优化|对比|比较|调配|配平|调整|分配|重排|跑其他|改动|改配|改面板|改词条)|不(?:再|做|进行|额外|另行|自行|去|作|单独|\s){0,3}(?:优化|试算|比较|寻优|对比|调整|配平|分配|搜索)|(?:仅|只)(?:需|要|允许|可|能)?(?:执行|做|跑|算|计算|实算|复算|运行|试算|调用)(?:一|1)(?:次|遍|回)|(?:仅|只)(?:核算|复核|按原|照原|验证|复算)|(?:don't|do not|no)\s+(?:optimize|compare|search|trials?)/iu
const lock = /(?:固定|固定了|锁定|不变|给定|禁止|照搬|不动|指定|原样|照抄|别|不(?:再|要|能|许|用|可|得|允许|调整|修改|改动|改)).{0,14}(?:面板|副词条|词条分配|副属性|配装|词条数值)|(?:面板|副词条|配装|词条分配|副属性).{0,12}(?:不变|固定|保持|锁死|锁定|照抄|照旧|不动|不改|不许|禁止|不要|不能)|(?:仅|只)(?:能|许|允许|改|调整|优化|调).{0,7}(?:排轴|时序|手法|时间|动作|接球|主词条)|\b(?:fixed|keep|lock)\b.{0,18}(?:stats|build|substats)/iu
const otherGoal = /(?:优先|目标|追求|只求|只看|重点|主要|以).{0,10}(?:生存|最低|最短|最大单击|单次|爆发数字|奶量|治疗量|护盾|手感|速度|最快|省时|少金|舒适|抗打断|充能最高|容错)|(?:时间|耗时|用时|成本|金数).{0,4}(?:最短|最低|最少)|不(?:看|考虑|以|追求).{0,12}(?:伤害|输出|dps)|(?:凹|只算|全按|按全|必定)暴击/iu
const exact = /(?:不想|暂不|先不|不做|不进行|不再)[^。？！\n]{0,8}(?:寻优|优化|比较|试算|搜索|对照|调整|改动|改稿)|只(?:要|做|看|需|求|是|用)?(?:核对|复算|检查|验证|照抄|复现|算一次|对照|算草稿)|(?:按原样|原封不动|原样复算|不作改动|逐字|复刻|原样计算|只交输入|只填输入|只需要输入|只交草稿|只给草稿|不要计算|不做计算|只试算|仅复算|照原稿)|do not (?:change|optimize)|reproduce exactly/iu
const revise = /(?:例子|示例|举例|例如|上次|上轮|上一轮|以前|原先|旧版|旧稿|参考题|假如|假设你|另一个问题|提示词|模板|范例)/u
function trustedText(turn) {
  if(!turn || turn.truncated || typeof turn.text!=='string' || turn.text.length>32768 ||
     digest(turn.text)!==turn.hash)return
  return turn.text.replace(/^\s*>.*$/gmu,'')
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60]*\x60|「[^」]*」|“[^”]*”|‘[^’]*’|"[^"]*"/gu,' ')
    .split(/[。！？!?；;\n]/u).filter(line=>!revise.test(line)).join('。').trim()
}

function frames(text) {
  const values=new Set()
  for(const clause of split(text)){
    if(/(?:改为|并非|至少|不超过|不要使用|[~～至/-]|\d\s*(?:帧|fps)\s*(?:或|和|、|与))\s*\d+\s*(?:帧|fps)/iu.test(clause))return
    for(const m of clause.matchAll(/(?<![\d.])(\d{1,4})\s*(?:fps|帧率)|(?:^|按|采用|普通|原生|使用|帧率[为是]?|快帧)\s*(\d{1,4})\s*帧(?!后|前|内|时|起|接|下场|施放|取消|结束|命中|延迟|等待|打|切|冲)/giu))
      values.add(Number(m[1]??m[2]))
  }
  if(values.size!==1)return
  const [n]=values
  if(n>=10 && n<=1000)return n
}
const split=text=>text.split(/[,，。！？!?；;\n]/u).map(s=>s.trim()).filter(Boolean)
const denied=turn=>veto.test(turn.text) || exact.test(turn.text)

// Retain the original goal on a plain continuation. A substantive change
// starts a fresh interpretation. Old constraints veto speculative searches.
export function objective(task) {
  const turn=taskInstruction(task)
  const text=trustedText(turn)
  if(!text || denied(turn))return
  const parts=split(text)
  const aims=parts.filter(s=>maximize.test(s) && /伤害|输出|总伤|秒伤|dps|damage/iu.test(s))
  const team=aims.length>0 && aims.every(s=>group.test(s) && !/(?:另列|兼顾|顺便|同时列|附上|以及|优先个人)/u.test(s))
  const personal=solo.test(text)
  const maximizeDamage=maximize.test(text)
  const other=otherGoal.test(text) || (aims.length && !team && !personal)
  const fresh=/(?:从零|从空白|独立完成|自由配|新建|做一套|排一套|重新配平|做一份|从头|帮我拉|帮我.{0,10}(?:排轴|拉表)|排一下|做个|做一版|拉一份|build a)/iu.test(text)
  if(!maximizeDamage && (!fresh || !/拉表|排轴|输出|伤害|dps|配装|方案|rotation|build/iu.test(text)))return
  const timeAllowed=/(?:时长|时点|间隔|等待|接球|衔接|时序|取消|排轴|出招顺序)/u.test(text)
  const timingLocked=/(?:固定|锁定|严格按|不要|不能|不许|不动|不改|给定).{0,10}(?:时间点|时点|轴|时序|时间戳|时长|动作时间)|(?:轴|时点|时序|时间戳|时长).{0,8}(?:不动|不变|锁定|固定|不能改|不要改)/u.test(text)
  const sequence=/(?:手法|动作顺序|出招顺序|指定动作|给定动作|→|⇒)/u.test(text)
  const tail=/(?:收尾|最后一击|尾轮|尾段|最后一轮|结束点|最后.{0,12}命中)/u.test(text)
  const cycle=/(?:循环|跨轮|回能|充能|接球|两轮|[二三四五六七八九\d]轮|能量)/u.test(text)
  const original=task.turns.length===task.revision && task.turns.every(t=>{
    const s=trustedText(t)
    return s!==undefined && !denied(t) && !otherGoal.test(s) && !limited.test(t.text) &&
      !split(t.text).some(x=>lock.test(x) || /(?:固定|锁定)词条/u.test(x))
  })
  const panels=original && parts.some(s=>loadout.test(s.replace(/\s/gu,'')))
  const metric=other || (personal && team)?'custom':personal?'personal':team && maximizeDamage?'team':'default'
  const label={team:'在题面限制内争取全队期望输出最高',personal:'按指定角色争取个人输出最高',
    custom:'按用户的优先级取舍，分别看约定指标',default:'按题面目标取舍，未另定时优先可执行的全队期望输出'}[metric]
  const budget=/(?:词条|分配|副属性).{0,12}(?:上限|最多|不超过|至多|以内)|(?:最多|至多|不超过)\s*\d+(?:[、,，]\s*\d+)*\s*条/u.test(text) &&
    !/(?:刚好|恰好|必须|用满|正好|至少).{0,10}(?:词条|\d+\s*条)/u.test(text)
  const margin=[sequence?'核对指定顺序':'',timingLocked?'沿用时点':'',cycle?'逐轮核对能量':'',
    panels?budget?'词条不超上限，无须用满':'按授权配平词条':''].filter(Boolean)
  const window=statedWindow(task)
  const fps=frames(text)
  const initial=timingLocked?'保持给定时点，先核对主要命中的触发与实际乘区。':
    tail?'从收尾命中倒推最迟切人，给各轮指定动作留时间。':
    timeAllowed?'以最早合法衔接为起点，优先保住关键命中和下一轮起手。':
    '先看主要伤害来自哪些命中，查清触发与受益者。'
  const trade=panels && timingLocked?'逐次查扣能前余额，按固定手法配平输出与充能。':
    panels && cycle?'先算接球能省几条充能，再把预算分给输出。':
    panels?'先按真实增益核对封顶与队友收益，再决定词条。':
    timeAllowed && !timingLocked?'在可调范围内比较早出手与等待的实际收益。':'只改题面开放的项目。'
  // Default advice is not sufficient authorization to run speculative trials.
  const autoTrial=metric==='team' && !!panels && !!window && !/[?？]/u.test(turn.text) &&
    !/不要(?:再)?(?:进行)?试|只需计算|不同窗口|分别统计|(?:只|仅)计算|只按.{1,10}算|两套|仅按|不同条件/u.test(text)
  return {metric,label,margin,initial,trade,window,fps,panels:!!panels,autoTrial,
    timing:!timingLocked && (timeAllowed || tail),timingLocked,cycle,tail}
}

export function objectiveAdvice(aim,phase,reviewed,trial) {
  if(!aim)return
  if(phase==='intake')return aim.initial+aim.trade
  if(phase==='draft')return (aim.metric==='default' && !aim.margin.length?'以用户目标选择当前可行的较优方案。':'')+
    aim.trade+'只对照会改变选择的差异，资料不足可先做其余部分。'
  if(phase==='review' && reviewed)return '核实机制后，对可调项保留同口径较优稿。无可信替代或预算用完时说明比较范围，'+
    (trial?'保留试算，不送审。':'按委托收尾。')
}
