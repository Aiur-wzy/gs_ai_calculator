import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const directory = fileURLToPath(new URL('../generated/skill/', import.meta.url))
const entry = 'genshin-calculator'
const summary = {
  name: entry,
  description: '查询原神角色与装备资料、规划动作轴、计算和复核伤害时使用。支持官方 DSH 插件和原神拉表 CLI。',
  invocation: { modelInvocable: true, userInvocable: true },
  provider: entry, source: 'bundled', resourceBase: { kind: 'directory', path: directory },
  rank: 600, locator: new URL('../generated/skill/SKILL.md', import.meta.url),
}
const startup = `这是 DSH 原神拉表插件。按实际工具定义执行。资料也供独立 App 和 CLI 使用，无需找 CLI、环境变量、代码或历史答案。
先读题。自主输出默认争取能打完、接得上的全队期望 DPS 最高。只复算或另有目标时依约。第一版就比较可调选择。为末击和下轮起手留时，早切能多打一击吗？等球能省充能吗？查 references/workflow/objective.md。
用 gs_candidate 的 task 回看本轮要求，guide 查当前写法，summary 查进度。主稿沿用同一 document，默认可省。先保存明确的角色和装备，再查需要的倍率、附录和单招时长。允许读示范时才从 gs_read_skill 的 references/workflow/examples/index.md 选异队片段，回本队查证。
多角色任务推荐拆分提交。先用一次 arrange 提交角色和装备，第二次开始只提交 segments。把不同首尾、普通轮分段，有明确共用时点的动作也可另成段。完成排轴才 prepare。逐项对照题面首尾动作，要求预置的施放也需入轴，除非明确约定在计时前已完成。先选附着与反应模型，再分批 fill 初始状态、角色面板、动作和事件。切人写进目标，已有前台时按时间核对切出者。每次用最新修订，同一处需要改值时用 patch。先用 progress 查已有工作再继续。
需要试写格式时用 preview=true，别让示例增益进入主方案。大请求返回 retry.reuse_id 可按 guide.retry 只修错项再预览。按组件能力查询 registry 的正式收益编号及单位、panel_options 的主词条。panel 传完整武器精炼和主副词条，逐项与 task 原文对照，保留主词条和预算，解决警告后用 panel_reference_id 选中。仅在题面或证据给出成品面板时直接用 stats。条件增益、触发与叠层写入实际受益时段。
若要引擎实际模拟附着、生成反应或领域，先读 references/app-mechanics/elements/special-reactions.md 的相关段落。在已有轴上 preview 一小组普通分量、能力直伤与对应附着，检查后扩展。动态元素模型中普通原型只用 classic 并写明 application。星月能力直伤独立用 special_reaction_events。手填反应属于不同的计算假设，勿混填或把预填层数说成引擎模拟。
按 guide 查 attack_origins，确认攻击分支和共享计数。若有 icd_ref，优先用 from_attack 引用完整规则。手填 sequence 须逐位照录，超出长度的命中会被拦到计时重置。用 icd_groups 复查。只造成伤害也要显式关联同元素不附着档案。资源或层数解锁动作时查 counter_origins，确认延迟后按实际到账验证首轮和尾轮。可用时查 counter_window 试算首个缺口。
按来源核对触发条件、受益者、持续与刷新。逐层增益先核首击，前台、本人和全队分开，限定伤害类型只给对应分量。查 weapon_trigger_review 及 references/app-mechanics/execution/resources-and-lifecycle.md。手填产球也要符合触发条件，原文省略前后台不能推定可后台触发。缺能时查命座、天赋、武器回能，再查产球、接球、反应及冷却。不可为通过检查而提前到账。预检后用 progress.execution 及 hit_matches 核对首尾和跨轮覆盖。
资料路径不确定时，先用 gs_read_skill 传 resource="references" 和 find 跨文件查原词。选实际返回的路径后，用 outline 看标题与位置，或用 find 查本篇。涉及资源、时长和条件增益时按触发核对一次，优先使用本机组件的正式字段，网页只能作为机制和实机时序依据。
时长先查 references/data/action-timing.md，再核对具体动作缺少的时点。网页无法访问或只返回空壳时换有证据的来源，别反复下载同一模块、换代理或改系统权限。允许估时就用有依据的近似先排轴，记录来源、偏差和待验证时点。
查证过程保留依据。运行目录的 ready 只表明查询成功，total=0 不能证明角色无此机制。pending、unresolved_reference 和 confirmed_empty 要区分。用户要求精确实测而证据不足时请指出缺什么。允许估算时按依据分别注明，可先保存确定的部分，勿因一个未核实的字段搁置其他步骤。不要把约定近似写成实测或无条件通过。
读技能和配装用 gs_query_data，view=context_summary，request 与 context 相同。按 next 在顶层加 item、page。按 arrange.talent_review 中每个技能实际的 table_level 查表，切勿一律按最高级。若 guide 有 talent_source，优先在 fill 按原文 param 编号取单段倍率，先预览。完成后核对条件、段数、独立乘区。角色完整附录用 character_appendices，每个角色一次请求，读完 next_request，只有 reading.confirmed_empty 才可确认该范围为空。旧组件先查索引，再按需读取。
平均档查 panel_options 的 substat_rolls，缺时读 references/mechanics/artifacts.md。充能按题面计入预算，核逐次 Q。补收入后重看词条。调整面板查 guide.panel_reselect，保留来源。面板评分只筛选，用同口径全队实算取舍。
星月方案查 reaction_profiles 和 qualification，从 model_templates 按实际资料选规则与提供者，无需拼哈希。先落实队伍和轴，再分角色补各轮事件。单体无争议时直接用小份输入验证，避免先查遍无关领域。占用、命中、切人和冷却起算分别核实。引用帧表时核对具体下一招，若冷却延迟启动，检查两次按键间隔是否覆盖冷却和额外延迟。实机时点存疑时说明条件，并保留题目固定时点。
首稿默认主稿。另开试验稿用 gs_candidate action=focus，指定 document 和 request={"role":"trial"}。primary 选主稿，comparison 选对比。task 查各稿。切换不复制输入。
从空白出发，优先按 guide 用 new_board → arrange → prepare → fill → preflight。小题也可用这条路径。arrange 直接追加队伍、动作与重复起点。fill 对同一动作在各轮一次性填入面板、占用、CD、能量、命中、附着和统计时限，不需要重写 v3 文件。属性与输出要按用户和数据库填写，示例只说明格式。体量大的输入分多次补。复杂机制用 author 或 patch 继续，作者配方见 references/app-mechanics/authoring-assistance.md。没有该能力的旧组件按 assist 列表和 patch 编写。
写入前用最新 expected_revision。同一方案串行提交。内层 request、arguments 是对象。拿不准先查一项 describe，先试一条再批量。出错先看字段路径、当前版本和实际已经保存的内容，避免重复无效请求。preview 不会提交。reply_page 只读长回执，原样保留 next 中的 document 和请求编号，指定所需 pointer。命中开始和动作释放分开。max_cycles 是引擎检查上限，有限多轮按各次实际开始时间展开。
用 gs_query_data 的 search 仅传 q。装备目录可用 catalog，request 填 kind=weapon 或 artifact_set、query=名称或关键词。旧组件在候选中用 assist 的 gs_search_catalog。context 指定对象及等级。publication 使用同一任务 scope、purpose 和 entities 核对上线状态。若用户已就本任务明确同意同一批实体和同一快照，保留原话与未上线或未知标注。未决定时用 publication_request 提交到「方案审核 → 先确认资料」，答复后用原 request 复查。拒绝的资料不使用。临时数值修正和正式文档保存各自独立，不能把资料同意当成其他授权。
已有方案用 summary、progress、history 找回。用户分享的副本用 receive 和 request.share 接收。文件先让 DSH read 第一行并用 import 传 source_path。白板可 validate_board，已有原生稿不重复 prepare。需要资料、组装或配装能力时，assist 传 expected_revision 和 request={} 列操作，用 request={name,describe:true} 查写法，执行用 {name,arguments}。外部资料依据用 research。
预检后用 gs_calculate 同时传 expected_revision 和 input_sha256，凭 run_id 查 gs_run。失败用 diagnostics，按问题路径修复。成功后用 progress 和 gs_review_result 检查真实执行的动作、逐击、回能、增益和截止。逐击传 request={"view":"hits"}。逐轮使用同一份连续状态。独立小样的结果不可用作主方案答案。
用 energy_origins 查产球，缺项看 source_candidates 的标签与条件。查 references/mechanics/artifacts.md 核队伍共鸣。reaction_window 对照实际反应和共享冷却，分查产球与到账。核 panel_review、buff_groups 和 hit_matches，覆盖主要角色和伤害体系。乘区低于 1 先排除加算误作整倍乘算。换人前后核增益归属、跨轮冷却与武器触发。不同假设分开试算，确有冲突请用户决定。
按用户要求调用 gs_review_handoff submit 交付审核。calculation_state=accepted 表示计算通过，document_state=waiting_for_user 表示等用户决定是否在「原神拉表 → 方案审核」保存。草稿送审 draft 仅交付输入。另存文件需要 file_verified 凭据。报告结果、近似及尚未核实之处。`
// Add only negotiated advice. Shared reference text, offsets and the control
// group's startup stay byte-for-byte identical, even after a mode change.
function followupMethod(resource) {
  if(resource==='SKILL.md')return '先按委托的资料范围工作。独立拉表查单招时间，绕开同队成品和整轴脚本。首算后挑影响全队最大的一条规则，从原文分清谁在何时受益，核对一笔实算。改动后回查受影响的收入和命中。'
  if(resource.startsWith('references/data/'))return ['action-timing','combat-references'].some(k=>resource.endsWith('/'+k+'.md'))?
    '只需一招时，先找按键到命中或可接下一招的独立记录。若链接含整队打法且题面要求独立完成，改查单招资料或注明估时范围。':''
  const file=resource.match(/^references\/workflow\/(.+)\.md$/)?.[1]
  if(['task-evidence','focus/actions'].includes(file))return '核对用户原话要求的衔接。看同刻的执行先后，区分末击后切人和允许脱手。合并动作缺少独立时点时说明能查到哪一步。'
  if(['focus/numbers','focus/events','coverage-and-review'].includes(file))return '同一条款可能同时改面板和某类伤害。选应受益的一击，再找条件不同的对照。看实际乘区，已折进倍率或面板的收益只计一次。'
  if(['focus/loadout','focus/closure'].includes(file))return '换装后追到原来的产球依据、到账和下一次施放。暴击率变了，按期望填的产球是否仍成立？约定固定触发时依约核实。交付前只报当前稿及实际比较过的结果。'
  if(['objective','index','examples/index'].includes(file))return '先分清目标、资料边界和可调项。只复算时保留原案。允许借鉴时选一个异队例子学习核对方法，回本稿找证据。优化只比较相同预算、时窗下的可执行方案。'
  return ''
}
function focus(mode,pilots,resource,study) {
  if(mode!=='flow')return ''
  if(study?.followup){
    const message=followupMethod(resource)
    if(message)return message+(resource==='SKILL.md' && pilots && Object.values(pilots).some(Boolean)?
      '要查本版支持的核对读法，用 gs_candidate 的 guide，选 review。':'')
  }
  if(!pilots)return ''
  const intro=resource==='SKILL.md'
  const at=(...files)=>intro || files.some(file=>resource==='references/workflow/'+file+'.md')
  const advice=[]
  if(pilots.actions && at('task-evidence','focus/actions'))
    advice.push('有指定连段时，按 task 原话关联关键区间，核末击、取消和下一招。合并、脱手或允许提前取消时按约定判断。')
  if(pilots.sources && at('focus/numbers','focus/events'))
    advice.push('同一条规则可含资格、增伤和回能。选主要一击核对来源与实际受益，已折入面板或倍率的别重复加，零层也可能成立。')
  if(pilots.impact && at('focus/loadout','focus/closure'))
    advice.push('换装或改轴先核关键收入和到账，保留题定触发条件。补漏与优化分开算，用同一窗口比较。')
  if(Object.values(pilots).some(Boolean) && at('objective','examples/index'))
    advice.unshift('先分清固定条件与可优化项。允许寻优时争取窗内完整、高收益的循环。参考异队的复核方法，按本队原文建模。')
  return advice.length?advice.join('')+'需要对照时查 gs_candidate 的 guide，选 review。':''
}
function startupFor(mode,support,pilots,study) {
  const advice=focus(mode,pilots,'SKILL.md',study)
  if(advice)return advice+'\n'+startupFor(mode,support)
  if(mode==='flow' && support?.reminders)
    return '编排拉表。flow 是主稿进度，另查一份时先看本次文档、修订和运行。task 找原题，summary 找版本，progress 查实算。'+
      '查实际命中、条件或回能可看 guide 的 review。换配对比同一窗口与预算，采用改动再算。主稿、试算和审核保存分别确认。'+
      'flow.read 可单查。用户允许保留未决项时可传 delivery="partial" 送审并说明限制。\n'+startup
  if(mode==='flow')return '当前为编排拉表。用 flow.overview 对照目标和实算。按需查 guide 的 start、data 和 energy，在授权内试算。首次算通后回看取舍，核实际受益命中，采用改动须复算。flow.read 可单查。用户允许保留未决项时可传 delivery="partial" 送审并说明限制。\n'+startup
  if(mode==='optimize')return '当前为寻优。用独立 document 保留正式备选。按同一目标和窗口比较，保留可复算的较好稿。只报告实际验证范围。\n'+startup
  if(mode!=='look' && mode!=='review')return startup
  const common='这里是 DSH 原神拉表插件。可用 gs_component_status 核对组件，gs_read_skill 看共享说明，gs_query_data 查资料。'+
    '查询实际技能槽、基础等级和已激活的加级。支持时用 character_appendices 逐页读取正文，按 next_request 接续，只有 reading.confirmed_empty 才能确认该范围为空。'+
    '未上线或未知资料仍须征得用户同意。以下共享说明中的编辑和运行流程只供参考。'
  if(mode==='look')return common+'当前仅查资料。长回复按原查询缩小范围，技能和装备可用 context_summary，按 next 的 item、page 续读。'
  return common+'当前只读。用 gs_candidate 的 summary、progress 查看当前输入，用 gs_review_result 按原文档和 run_id 查已保存结果。'+
    '反应窗口只观察原记录，不能试算。用实际条件、施加记录和公式引用核对，覆盖率本身不能判定差错。'
}
let resources
async function allowedResources() {
  if (!resources) resources = new Set(JSON.parse(await readFile(join(directory, 'resources.json'), 'utf8')))
  return resources
}
// Only list packaged references. A caller's directory string is never a filesystem path.
// Retain the small, fixed corpus once. Pagination is by document for directory searches.
let referenceTexts
async function referenceIndex() {
  const names=[...await allowedResources()].filter(r=>r.startsWith('references/')).sort()
  if (!referenceTexts) {
    referenceTexts=Promise.all(names.map(async name=>[name,await readFile(join(directory,name),'utf8')]))
      .catch(error=>{referenceTexts=undefined;throw error})
  }
  return referenceTexts
}
async function searchReferences(resource,find,offset) {
  const prefix=resource.replace(/\/$/,'')+'/'
  // Keep illustrative numbers out of ordinary rule searches. Direct reads
  // and searches explicitly scoped to the teaching library remain available.
  const examples='references/workflow/examples/'
  const rotations='references/data/full-rotations/'
  const files=(await referenceIndex()).filter(([name])=>name.startsWith(prefix) &&
    (prefix===rotations || !name.startsWith(rotations)) &&
    (prefix===examples || !name.startsWith(examples) || name===examples+'index.md'))
  if(!files.length)throw new Error('skill_resource_not_found：请使用资料清单中的相对路径。')
  const matches=[]
  let next_offset=null
  for(let i=offset;i<files.length;i++){
    const [name,body]=files[i]
    const index=find===undefined?0:body.indexOf(find)
    if(index<0)continue
    if(matches.length>=16){next_offset=i;break}
    const start=Math.max(0,index-55)
    matches.push({resource:name,offset:start,...(find===undefined?{}:{match_offset:index}),
      excerpt:body.slice(start,index+(find?.length??0)+90)})
  }
  return {resource,matches,next_offset,read:'每份资料展示首处匹配。选其 resource 与 offset 读原文，或用该文件名和 find 查全部位置。跨文件接续传原目录、原 find 与 next_offset。'}
}
export async function readSkill({ resource = 'SKILL.md', offset = 0, limit = 8192, outline = false, find } = {},mode='build',support,pilots,study) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0 || limit > 65536) {
    throw new Error('skill_page_invalid：offset 为非负整数，limit 为 1 至 65536。')
  }
  if(typeof outline!=='boolean'||(find!==undefined && (outline||typeof find!=='string'||
     !find.trim()||find.length>128||/[\r\n]/.test(find))))throw Error('skill_query_invalid：outline 和 find 选一种，find 填 1～128 字的原词。')
  if (!(await allowedResources()).has(resource)) {
    if(typeof resource==='string' && (resource==='references'||resource.startsWith('references/')))
      return searchReferences(resource,find,offset)
    throw new Error('skill_resource_not_found：请输入 SKILL.md 中链接的相对路径。可用 resource="references" 配合 find 跨资料查找。')
  }
  const content = await readFile(join(directory, resource), 'utf8')
  if(outline || find!==undefined){
    const matches=[]
    let next_offset=null
    if(outline){
      let fence
      for(const line of content.matchAll(/^.*$/gm)){
        const mark=/^ {0,3}([\x60]{3,}|~{3,})/.exec(line[0])?.[1]
        if(mark){
          if(!fence)fence=mark
          else if(mark.startsWith(fence))fence=undefined
          continue
        }
        if(fence||line.index<offset||!/^ {0,3}#{1,6}\s/.test(line[0]))continue
        if(matches.length>=40){next_offset=line.index;break}
        matches.push({offset:line.index,heading:line[0].trim().slice(0,140)})
      }
    }else{
      let index=content.indexOf(find,offset)
      while(index!==-1){
        if(matches.length>=24){next_offset=index;break}
        const start=Math.max(0,index-64)
        matches.push({offset:start,match_offset:index,excerpt:content.slice(start,index+find.length+82)})
        index=content.indexOf(find,index+find.length)
      }
    }
    return {resource,matches,next_offset,read:'选一项，传 resource 与该项的 offset 读取原文。查更多匹配则保留查询并用 next_offset。'}
  }
  const end = Math.min(content.length, offset + limit)
  const host=resource==='SKILL.md'?startupFor(mode,support,pilots,study):!offset && focus(mode,pilots,resource,study)
  return { resource, content: content.slice(offset, end), next_offset: end < content.length ? end : null,
    ...(host ? {host} : {}) }
}
export function registerSkill(ctx,mode=()=> 'build',support,pilots=()=>undefined,study=()=>undefined) {
  return ctx.skills.registerProvider(() => ({
    name: entry,
    list: async () => [summary],
    get: async () => ({ ...summary, content: startupFor(mode(),support,pilots(),study()) + '\n\n' + await readFile(join(directory, 'SKILL.md'), 'utf8') }),
  }))
}
