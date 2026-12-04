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
const startup = `本会话在官方 DSH 中。计算、资料和审核由原神拉表插件提供。先读 gs_read_skill 和本次任务涉及的参考页。优先按本机实际工具描述操作。gs_query_data 的 capabilities 列资料入口，runtime 读机制资料，panel 试算面板。
先用 gs_candidate read 核对当前修订。空文档可用 new_board 或 new_plan。需要复用查证记录时用 assist，内层省略 expected_revision，外层始终传最新修订。直接替换或从旧输入恢复后要重新核对依据。
涉及未上线、未知或冲突资料，先用 gs_query_data 的 publication 按本任务唯一 scope 查。需要用户决定时用 publication_request，请用户在「原神拉表 → 方案审核 → 先确认资料」选择。再查逐项答复，拒绝的不可使用。临时修改资料通过 assist 查证和送审，用户也在该页决定。资料同意、方案审核、文件保存互相独立。查不到答复就如实说明，继续能独立完成的部分。
已有输入先核对。已有原生文件可先用 DSH read 读第一行，再 import。用户发来交接码时用 receive 和 request.share 接收副本。两者均带 expected_revision，首次为 0。白板用 validate_board 核对，再 prepare 生成有关联的计算输入。需要加入角色、核对属性或检查事件绑定时，先调 gs_candidate 的 assist，传 expected_revision 和 request={} 查当前可用操作。指定 request.name 和 describe=true 查参数。执行时将参数放入 request.arguments。外层 revision 与 writes 才说明是否实际修改。可用 patch 局部改动或 edit 整份输入，compose 检查配装。修改都带当前修订，patch 可先 preview。history 查看历史，restore 以 request.revision 恢复旧输入为新修订。同一对话并行做多份方案时从第一步到审核固定传各自的 document。
涉及角色、武器或套装时，用 gs_query_data 的 publication 核对本任务涉及的实体。返回 question 时先询问用户，说明来源和未上线或无法核实的状态。未回答或拒绝时不采用相应资料。资料使用、数值修正和保存是不同决定。
预检只证明实际执行的检查。用 revision 和 input_sha256 调 gs_calculate，凭 run_id 调 gs_run。丢失编号可用 list。失败时用 get 查该次记录。先比对输入摘要和修订，再按 error.details.issues 指出的字段修正后重算。omitted 表示还有未列出的问题。旧记录可能只有错误码。完成后用 gs_review_result 查汇总、逐击、资源和增益，逐击传 request={"view":"hits"}。向用户先说计算结果，再说要不要保存。审核回执的 calculation_state=accepted 表示该次计算已经通过。等待确认的只有正式文档写入，不能说“确认后计算才会被接纳”。input_only 只证明提交了输入。另存文件须单独核实。需要工作台审核时用 gs_review_handoff 提交，只有收到 waiting_for_user 才请用户去「原神拉表 → 方案审核」核对并确认。用户明确想先保存尚未算完的输入时，可用 action=draft、revision 送审，明确说明没有已接纳结果。用同工具 action=status 和提交返回的 run_id 回查。returned 时阅读 feedback，继续修改后重新送审。abandoned 表示已停止恢复、结果未知。说明计算是否被接纳、还有哪些近似、正式文档是否已应用、是否已另存。用户希望打开页面或保存文件时，用 gs_review_handoff 的 request 提出对应操作，说明在「原神拉表 → 方案审核 → 文件和页面操作」处理。用 action_status 和 ticket 回查，只有 file_verified 才能报告文件已核实保存。打开文件后还需用户主动分享，助手才能收到副本。旧引擎缺少新动作时可改用文件交接。
计算前用 preflight。计算后用 gs_candidate 的 diagnostics 查最近一次对应记录，失败时按具体字段修正。查旧记录可传 request.run_id，先看 matches_current_revision。要试算当前输入可传 request.view 为 input_trials 或 energy_trials，省略 run_id。旧组件不支持时改用 gs_run 和 gs_review_result。
对话中断、压缩或换版本后，沿用原 document 名称。先用 gs_candidate 的 summary 找回当前修订和近期计算，旧引擎可分别用 read、gs_run list。相同输入也要核对数据库。助手不能看见用户在编辑器里还没分享的修改。要把新输入交回来，请用户点击「交给助手」并发送交接说明。
若工具返回 reply_page.partial，摘要可能省略字段。将 reply_page.next 原样交给 gs_candidate，可把 request.pointer 改为要查的路径，如 /preflight/issues。按返回的 next 翻页，expand 表示还能往下读。长回执只在当前会话和方案里短时保留，重开后按修订或计算编号重查，先核实再决定是否重做。
实际查过外部资料才需要登记。gs_candidate 的 research 传 request.operation=describe 查看填写方法，list 查已有记录。写入带 expected_revision 和 request.body，append 记来源，换修订先核对后 bind，report 写明采用或排除及理由。外部自报资料未经插件核实。记录不完整时说清影响，继续做不受影响的部分。`
let resources
async function allowedResources() {
  if (!resources) resources = new Set(JSON.parse(await readFile(join(directory, 'resources.json'), 'utf8')))
  return resources
}
export async function readSkill({ resource = 'SKILL.md', offset = 0, limit = 8192 } = {}) {
  if (!(await allowedResources()).has(resource)) throw new Error('skill_resource_not_found：请输入 SKILL.md 中链接的相对路径。')
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0 || limit > 65536) {
    throw new Error('skill_page_invalid：offset 为非负整数，limit 为 1 至 65536。')
  }
  const content = await readFile(join(directory, resource), 'utf8')
  const end = Math.min(content.length, offset + limit)
  return { resource, content: content.slice(offset, end), next_offset: end < content.length ? end : null,
    ...(resource === 'SKILL.md' ? { host: startup } : {}) }
}
export function registerSkill(ctx) {
  ctx.skills.registerProvider(() => ({
    name: entry,
    list: async () => [summary],
    get: async () => ({ ...summary, content: startup + '\n\n' + await readFile(join(directory, 'SKILL.md'), 'utf8') }),
  }))
}
