import { createHash } from 'node:crypto'
import { readSkill } from './skill.mjs'
import { replyPages } from './reply-pages.mjs'
import { reviewPages } from './review-pages.mjs'
import { observedPlans } from './observed-plans.mjs'

const string = { type: 'string' }
const integer = { type: 'integer' }
const object = { type: 'object', additionalProperties: true }
const choice = values => ({ type: 'string', enum: values })
const reviewGuide = 'references/app-mechanics/review/tool-contract.json'
const output = {
  schema: object,
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}
export function registerTools(ctx, domain) {
  const facts = new WeakMap(), latest = new WeakMap()
  const inputs = observedPlans(ctx)
  const replies = replyPages()
  ctx.inject(['systemPrompt'], child => child.systemPrompt.context({
    name: 'genshin:official-work', order: 310, required: false, interpolate: false,
    text: ({ scope }) => facts.get(scope) ?? '',
  }))
  function add(name, description, properties, required, run) {
    const scoped=['gs_candidate','gs_calculate','gs_run','gs_review_result','gs_review_handoff'].includes(name)
    if(scoped)properties.document={type:'string',description:'同一聊天并行做多份方案时指定稳定名称。省略时使用原会话默认候选。后续操作沿用同一名称。'}
    ctx.tools.register({
      // Official desktop profiles can send deferred schemas without a tool
      // search facility. These eight first-party entry points must be callable
      // on the very first model step, including the Skill's own reader.
      name, description,
      parameters: { type: 'object', properties, required, additionalProperties: false }, output,
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k))) {
          throw new Error('tool_arguments_invalid')
        }
        const {document,...input}=args
        let session=exec.agent?.id
        if(name==='gs_candidate'&&input.action==='reply_page'){
          if(Object.keys(input).some(k=>!['action','request'].includes(k))) throw Error('reply_page_invalid')
          return replies.read(session,document,input.request)
        }
        if(name==='gs_candidate'&&input.action==='documents'){
          if(document!==undefined||Object.keys(input).some(k=>!['action','before'].includes(k)))throw new Error('documents_accepts_only_before')
          return replies.offer(session,document,name,await domain.documents(session,input.before))
        }
        if(document!==undefined){
          if(!scoped||typeof session!=='string'||!session||typeof document!=='string'||!document.trim()||document.length>100)throw Error('invalid_document')
          await domain.remember?.(session,document)
          session='document:'+createHash('sha256').update(JSON.stringify([session,document])).digest('hex')
        }
        const invoke = (method, params, write = false) => domain.request(session, method, params,
          write ? exec.callId : undefined, exec.signal)
        // A late answer must not displace the last document the agent chose.
        // Never elevate editable titles, chat text or document names into
        // system instructions. Recover names via a scoped, paginated tool.
        const token = {}
        const track = exec.agent && scoped
        const recovery = '用 gs_candidate 的 documents 找本对话的方案名，省略 document 是默认方案。用 summary 核对最新输入和运行。计算成功、提交审核、用户同意和实际写入分别核对。'
        if(track){
          latest.set(exec.agent,token)
          facts.set(exec.agent,'原神拉表。刚才的请求尚无已核对的回执。'+recovery)
        }
        let result
        try {
          result = await run(input, invoke, exec,session)
        } catch(error) {
          if(track && latest.get(exec.agent)===token)
            facts.set(exec.agent,'原神拉表。最近一次工具未正常返回，写入结果待查。'+recovery)
          throw error
        }
        if(track && latest.get(exec.agent)===token){
          const id = value => typeof value==='string' && /^[a-z0-9_.:-]{1,100}$/i.test(value)
          const note = [document===undefined?'默认方案':'具名方案',
            Number.isSafeInteger(result.revision) && '回执修订 '+result.revision,
            id(result.run_id) && '记录 '+result.run_id,
            id(result.state) && '状态 '+result.state,
            id(result.calculation_status) && '计算结论 '+result.calculation_status,
            result.operation?.code && '业务操作未成功，按本次错误继续处理'].filter(Boolean)
          facts.set(exec.agent,'原神拉表上次回执，可能已经变化。'+note.join('，')+'。'+recovery)
        }
        return replies.offer(exec.agent?.id,document,name,result)
      },
    })
  }
  add('gs_read_skill', '按相对路径阅读原神排轴 Skill 与机制、操作参考。省略路径读取入口。', {
    resource: string, offset: integer, limit: integer,
  }, [], args => readSkill(args))
  add('gs_query_data', '查当前数据库、角色、装备与附录。capabilities 列出 context、appendix 的请求格式；characters 可分页，search 只传 q。需要用户知情时可用 publication_request 送到「方案审核」，额外传本任务唯一的 request.scope。答复后用相同 scope 查询 publication，核对逐项 answer。不同意时不要采用。publication 的 request 填 purpose（answer 或 calculation）、entities（type、id、version_line），返回本次需向用户确认的资料。', {
    view: choice(['meta', 'characters', 'search', 'context', 'appendix', 'qualification', 'capabilities','publication','publication_request','runtime','panel','character_input','mechanics','edit_contract']),
    request: object, q: string, page: integer, page_size: integer,
  }, ['view'], (args, invoke) => invoke('data.query', args))
  add('gs_candidate', 'reply_page 用上次长回执的 next 参数读取完整内容，可沿 pointer 展开。documents 只列本对话用过的方案名称，省略 document 调用，可用 before 翻页。summary 用于恢复工作，查当前修订和近期运行与输入的关系。read 查完整输入。research 以 request.operation=describe/list/append/bind/report 记录或核对外部资料，写入另传 expected_revision 和 request.body。assist 复用 App 的角色加入、属性采用、资料刷新、拓扑和绑定等操作。传 expected_revision 与 request={} 列可用操作；request={name,describe:true} 查用法，{name,arguments} 执行，修改前可加顶层 preview。查询返回的资料编号可在同一文档当前修订用 assist 的 gs_read_context 继续翻页，替换输入后重新查询。计算记录用 gs_run，报告用 gs_review_result。receive 用 request.share 接收用户分享的副本；白板用 prepare 转成方案。patch 用 request.operations 修改，可 preview。以上均需 expected_revision。history 和 restore（request.revision）可恢复输入。diagnostics 查当前修订最近一次计算的结果或失败字段。查历史传 request.run_id。试算传 request.view=input_trials 或 energy_trials，只用当前输入副本，省略 run_id。旧组件可用 gs_run 和 gs_review_result 查记录。compose 检查配装，validate_board 检查白板。已有原生文件时，用 DSH read(file_path, limit=1) 后以 import、source_path 和 expected_revision 导入。空文档从 new_board 新建白板，或从 new_plan 新建计算模型，不必手写空文件。内联修改用 edit、plan 和 expected_revision，首次为 0。preflight 可只传 action，也可带 expected_revision 核对所检查的版本。', {
    action: choice(['read','summary','documents','reply_page','research','assist','edit','import','preflight','new_board','new_plan','receive','prepare','patch','restore','history','compose','validate_board','diagnostics','assemble_attack','assemble_periodic']),
    expected_revision:integer,plan:object,source_path:string,request:object,preview:{type:'boolean'},before:integer,
  }, ['action'], async ({ action, source_path, ...params }, invoke, exec) => {
    if (action === 'import') {
      if (!Number.isSafeInteger(params.expected_revision) || params.expected_revision < 0 || Object.hasOwn(params, 'plan')) {
        throw new Error('candidate_import_invalid：请给出当前 expected_revision 和 read 返回的 source_path。')
      }
      const plan = await inputs.read(source_path, exec)
      return invoke('candidate.edit', { expected_revision: params.expected_revision, plan }, true)
    }
    if (source_path !== undefined) throw new Error('candidate_source_path_requires_import')
    if (action === 'preflight') {
      if (Object.hasOwn(params, 'plan') || (params.expected_revision !== undefined &&
          (!Number.isSafeInteger(params.expected_revision) || params.expected_revision < 0))) {
        throw new Error('candidate_preflight_invalid：预检接受 action 和可选的非负整数 expected_revision。')
      }
      // The worker preflights one captured draft and returns its actual revision.
      // Compare with that result so a concurrent edit cannot validate the wrong revision.
      const result = await invoke('candidate.preflight', {})
      if (params.expected_revision !== undefined && params.expected_revision !== result.revision) {
        throw new Error('stale_revision：要求检查修订 ' + params.expected_revision + '，实际预检读取修订 ' +
          result.revision + '。请用 gs_candidate 的 read 核对当前草稿后重新预检。')
      }
      return result
    }
    if(action==='summary')return invoke('candidate.summary',params)
    if(action==='research')return invoke('candidate.research',params,!['describe','list'].includes(params.request?.operation))
    if(action==='assist')return invoke('candidate.assist',params,true)
    if(['new_board','new_plan','receive','prepare','patch','restore'].includes(action))return invoke('candidate.change',{action,...params},true)
    if(action==='history')return invoke('candidate.history',params)
    if(['compose','validate_board','diagnostics','assemble_attack','assemble_periodic'].includes(action))return invoke('candidate.inspect',{action,...params})
    if (!['read', 'edit'].includes(action)) throw new Error('candidate_action_invalid')
    return invoke('candidate.' + action, params, action === 'edit')
  })
  add('gs_calculate', '用现有引擎提交原生输入，或按已保存草稿的 revision 和 input_sha256 提交。用返回的 run_id 查询进度。', {
    plan: object, expected_revision: integer, input_sha256: string,
  }, [], (args, invoke) => invoke('run.submit', args, true))
  add('gs_run', 'list 找回最近计算编号；get 或 cancel 另传 run_id，分别查看进度或取消运行。失败时先核对 input_sha256 和已有的 input_revision。新版在 error.details.issues 列出字段及原因，omitted 为未展示数。旧记录可能只含错误码。', {
    action: choice(['get','cancel','list']), run_id: string,
  }, ['action'], ({ action, run_id }, invoke) => {
    if(action==='list')return invoke('run.list',{})
    if (!['get', 'cancel'].includes(action)) throw new Error('run_action_invalid')
    return invoke('run.' + action, { run_id }, action === 'cancel')
  })
  add('gs_review_result', '按 run_id 读取已保存的结果。省略 request 查汇总。批量用 request={requests:[{view:"hits"},{view:"actions"}]}，每批 1～16 项。大页按返回的 read 在同一文档单查。逐击用 request={"view":"hits"}，动作用 actions，增益用 buff_states。新版工作进程也接受 request={resource:"report"} 分页读原记录，另可选 calculated、default_assistance。下钻传 pointer、offset、limit（1～100）。旧版只支持 view，遇到不支持的字段请改用对应视图。用 gs_read_skill 读 ' + reviewGuide + ' 可查全部视图、过滤条件及分页格式。', {
    run_id: string, request: object,
  }, ['run_id'], async (args, invoke) => {
    try {
      return await reviewPages(args, invoke)
    } catch (error) {
      if (error.code !== 'invalid_review_input') throw error
      if (args.request?.resource) {
        throw new Error(error.message + '。原记录使用 resource 和可选的 pointer、offset、limit。若后端只支持视图，省略 request 读取汇总，或传 view 读取对应部分。', {cause:error})
      }
      throw new Error(error.message + '。逐击明细请传 request={"view":"hits"}。其他视图、筛选及分页格式可用 gs_read_skill 读取 ' + reviewGuide + '。', {cause:error})
    }
  })
  add('gs_review_handoff', 'request 用 request.action 发起用户操作。save_current、save_as、export_candidate_input_draft、navigate_whiteboard、navigate_rotation 传 request.revision。export_result 和 navigate_result 传 request.run_id。open_document 让用户选文件。action_status 用 ticket 查询。保存仅导出副本，不能代替正式文档审核。submit 用 run_id 提交已接纳结果。分别报告 calculation_state、document_state。waiting_for_user 只等用户决定是否写入正式文档，计算状态不随审核改变。本回执不核实另存文件。用户希望先保留可保存的输入时，draft 用 revision 仅送审输入，不代表计算通过。status 用提交返回的 run_id 查审核状态。请说明在「原神拉表 → 方案审核」中如何继续。', {
    run_id:string, revision:{type:'integer',minimum:1},
    action:choice(['submit','draft','status','request','action_status']),request:object,ticket:string,
  }, [], (args, _invoke, exec,session) => {
    if(args.action==='request')return _invoke('action.request',args.request,true)
    if(args.action==='action_status')return _invoke('action.status',{ticket:args.ticket})
    if(args.action==='draft'){
      if(!Number.isSafeInteger(args.revision)||args.revision<1||args.run_id)throw Error('仅送审输入时请填写当前 revision。')
      return domain.submitDraft(session,args.revision,exec.signal)
    }
    if(!args.run_id)throw Error('请填写计算编号或审核返回的 run_id。')
    return args.action==='status'?domain.reviewStatus(session,args.run_id):domain.submitForReview(session,args.run_id,exec.signal)
  })
  add('gs_component_status', '查看 DSH、插件、计算引擎和数据库的版本与可用更新。', {
    refresh: { type: 'boolean' },
  }, [], args => domain.componentStatus(args.refresh === true))
}
