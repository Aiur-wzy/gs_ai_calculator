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
const startup = `这里是官方桌面 DSH 内的原神拉表插件。依据当前工具的实际定义执行。参考页也供独立 App 和 CLI 使用。插件无需寻找 CLI、环境变量、代码或历史答案。
做方案时先用 gs_candidate 的 guide 看当前组件支持的写法，再查 summary。全程沿用同一 document。默认方案可一直不传。task 能找回本轮用户要求。由身份到排轴、由排轴到机制，逐步保存能验证的内容。优先把已明确的角色和装备存入白板，再按需要查倍率、附录和时长。各阶段只查与当前操作有关的资料。
多角色任务推荐拆分提交。先用一次 arrange 提交角色和装备，第二次开始只提交 segments。把不同首尾、普通轮分段，有明确共用时点的动作也可另成段。完成排轴才 prepare。逐项对照题面首尾动作，要求预置的施放也需入轴，除非明确约定在计时前已完成。先选附着与反应模型，再分批 fill 初始状态、角色面板、动作和事件。切人写进目标，已有前台时按时间核对切出者。每次用最新修订，同一处需要改值时用 patch。先用 progress 查已有工作再继续。
需要试写格式时用 preview=true，别让示例增益进入主方案。大请求返回 retry.reuse_id 可按 guide.retry 只修错项再预览。按组件能力查询 registry 的正式收益编号及单位、panel_options 的主词条。panel 传完整武器精炼和主副词条，逐项与 task 原文对照，保留主词条和预算，解决警告后用 panel_reference_id 选中。仅在题面或证据给出成品面板时直接用 stats。条件增益、触发与叠层写入实际受益时段。
若要引擎实际模拟附着、生成反应或领域，先读 references/app-mechanics/elements/special-reactions.md 的相关段落。在已有轴上 preview 一小组普通分量、能力直伤与对应附着，检查后扩展。动态元素模型中普通原型只用 classic 并写明 application。星月能力直伤独立用 special_reaction_events。手填反应属于不同的计算假设，勿混填或把预填层数说成引擎模拟。
按 guide 查 attack_origins，确认攻击分支和共享计数。若有 icd_ref，优先用 from_attack 引用完整规则。手填 sequence 须逐位照录，超出长度的命中会被拦到计时重置。用 icd_groups 复查。只造成伤害也要显式关联同元素不附着档案。资源或层数解锁动作时查 counter_origins，确认延迟后按实际到账验证首轮和尾轮。可用时查 counter_window 试算首个缺口。
按来源核对触发条件、受益者、持续与刷新。逐层增益先核首击，前台、本人和全队分开，限定伤害类型只给对应分量。查 weapon_trigger_review 及 references/app-mechanics/execution/resources-and-lifecycle.md。手填产球也要符合触发条件，原文省略前后台不能推定可后台触发。缺能时查命座、天赋、武器回能，再查产球、接球、反应及冷却。不可为通过检查而提前到账。预检后用 progress.execution 及 hit_matches 核对首尾和跨轮覆盖。
资料路径不确定时，先用 gs_read_skill 传 resource="references" 和 find 跨文件查原词。选实际返回的路径后，用 outline 看标题与位置，或用 find 查本篇。涉及资源、时长和条件增益时按触发核对一次，优先使用本机组件的正式字段，网页只能作为机制和实机时序依据。
时长先查 references/data/action-timing.md，再核对具体动作缺少的时点。网页无法访问或只返回空壳时换有证据的来源，别反复下载同一模块、换代理或改系统权限。允许估时就用有依据的近似先排轴，记录来源、偏差和待验证时点。
查证过程保留依据。运行目录的 ready 只表明查询成功，total=0 不能证明角色无此机制。pending、unresolved_reference 和 confirmed_empty 要区分。用户要求精确实测而证据不足时请指出缺什么。允许估算时按依据分别注明，可先保存确定的部分，勿因一个未核实的字段搁置其他步骤。不要把约定近似写成实测或无条件通过。
读技能和配装用 gs_query_data，view=context_summary，request 与 context 相同。按 next 在顶层加 item、page。按 arrange.talent_review 中每个技能实际的 table_level 查表，切勿一律按最高级。若 guide 有 talent_source，优先在 fill 按原文 param 编号取单段倍率，先预览。完成后核对条件、段数、独立乘区。角色完整附录用 character_appendices，每个角色一次请求，读完 next_request，只有 reading.confirmed_empty 才可确认该范围为空。旧组件先查索引，再按需读取。
平均档先查 panel_options 的 substat_rolls，再按题面配平。组件未提供时读 references/mechanics/artifacts.md。调整已选面板先查 guide.panel_reselect，保留来源。长任务将关键修订随时存入同一文档。先处理会改变主力伤害、循环或任务达成的差异，再扩展次要细节。不要用反复试搜占用复核和交付时间。
星月方案查 reaction_profiles 和 qualification，从 model_templates 按实际资料选规则与提供者，无需拼哈希。先落实队伍和轴，再分角色补各轮事件。单体无争议时直接用小份输入验证，避免先查遍无关领域。占用、命中、切人和冷却起算分别核实。引用帧表时核对具体下一招，若冷却延迟启动，检查两次按键间隔是否覆盖冷却和额外延迟。实机时点存疑时说明条件，并保留题目固定时点。
第一次编辑绑定主稿。另开试验文档时用 gs_candidate action=focus，document 为试验名，request={"role":"trial"}。primary 选主方案，comparison 选对比。task 显示各稿阶段，切换不会改写输入。
从空白出发，优先按 guide 用 new_board → arrange → prepare → fill → preflight。小题也可用这条路径。arrange 直接追加队伍、动作与重复起点。fill 对同一动作在各轮一次性填入面板、占用、CD、能量、命中、附着和统计时限，不需要重写 v3 文件。属性与输出要按用户和数据库填写，示例只说明格式。体量大的输入分多次补。复杂机制用 author 或 patch 继续，作者配方见 references/app-mechanics/authoring-assistance.md。没有该能力的旧组件按 assist 列表和 patch 编写。
写入前用最新 expected_revision。同一方案串行提交。内层 request、arguments 是对象。拿不准先查一项 describe，先试一条再批量。出错先看字段路径、当前版本和实际已经保存的内容，避免重复无效请求。preview 不会提交。reply_page 只读长回执，原样保留 next 中的 document 和请求编号，指定所需 pointer。命中开始和动作释放分开。max_cycles 是引擎检查上限，有限多轮按各次实际开始时间展开。
用 gs_query_data 的 search 仅传 q。装备目录可用 catalog，request 填 kind=weapon 或 artifact_set、query=名称或关键词。旧组件在候选中用 assist 的 gs_search_catalog。context 指定对象及等级。publication 使用同一任务 scope、purpose 和 entities 核对上线状态。若用户已就本任务明确同意同一批实体和同一快照，保留原话与未上线或未知标注。未决定时用 publication_request 提交到「方案审核 → 先确认资料」，答复后用原 request 复查。拒绝的资料不使用。临时数值修正和正式文档保存各自独立，不能把资料同意当成其他授权。
已有方案用 summary、progress、history 找回。用户分享的副本用 receive 和 request.share 接收。文件先让 DSH read 第一行并用 import 传 source_path。白板可 validate_board，已有原生稿不重复 prepare。需要资料、组装或配装能力时，assist 传 expected_revision 和 request={} 列操作，用 request={name,describe:true} 查写法，执行用 {name,arguments}。外部资料依据用 research。
预检后用 gs_calculate 同时传 expected_revision 和 input_sha256，凭 run_id 查 gs_run。失败用 diagnostics，按问题路径修复。成功后用 progress 和 gs_review_result 检查真实执行的动作、逐击、回能、增益和截止。逐击传 request={"view":"hits"}。逐轮使用同一份连续状态。独立小样的结果不可用作主方案答案。
按 guide 和已支持能力查产球 energy_origins，缺项再看同源候选 source_candidates 的标签与条件。查 references/mechanics/artifacts.md 核对队伍共鸣。依反应触发的回能用 reaction_window 对照实际反应和共享冷却，分别检查产球与到账。核对 panel_review、buff_groups 和 hit_matches，覆盖主要角色和伤害体系。乘区低于 1 时先排除将加算写成整倍乘算。换人前后核对增益归属、跨轮冷却与武器触发条件。题目条件冲突时请用户决定。另设假设的试算单独保存在 trial。
按用户要求调用 gs_review_handoff submit 交付审核。calculation_state=accepted 表示计算通过，document_state=waiting_for_user 表示等用户决定是否在「原神拉表 → 方案审核」保存。草稿送审 draft 仅交付输入。另存文件需要 file_verified 凭据。报告结果、近似及尚未核实之处。`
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
  const files=(await referenceIndex()).filter(([name])=>name.startsWith(prefix))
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
export async function readSkill({ resource = 'SKILL.md', offset = 0, limit = 8192, outline = false, find } = {}) {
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
  return { resource, content: content.slice(offset, end), next_offset: end < content.length ? end : null,
    ...(resource === 'SKILL.md' ? { host: startup } : {}) }
}
export function registerSkill(ctx) {
  return ctx.skills.registerProvider(() => ({
    name: entry,
    list: async () => [summary],
    get: async () => ({ ...summary, content: startup + '\n\n' + await readFile(join(directory, 'SKILL.md'), 'utf8') }),
  }))
}
