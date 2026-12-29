import { z } from 'zod'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

const name = '@genshin-calc/dsh-genshin'
const descriptions = {
  assistantStatus:'读取本机当前对话的拉表助手模式和任务进度。',
  switchAssistantMode:'仅在当前对话的模式版本仍相同时切换拉表助手。',
  saveCopy:'选择本机位置，保存指定修订的原件副本并读回核对。',
  interaction:'开始、查看或取消仍在等待用户的本机窗口。',
  editor:'本机工作台分段读写、编辑、计算和恢复。',
  status: '读取本地计算服务、数据库和最近一次检查的版本状态。',
  check: '检查已配置的更新来源，返回可用版本。',
  preview: '查看更新组件和下载量。',
  previewComponent: '只查看引擎或数据库的单独更新。',
  maintainComponents:'选择组件位置或停用自管组件。',
  selectLocalFeed: '在本机选择已签名的离线索引，或恢复默认来源。',
  cancelComponentUpdate: '停止准备本次组件更新。',
  requestComponentUpdate: '向本机用户请求确认本次已预览的更新。',
  createShortcut:'选择本机文件，为其创建 DSH 快捷方式。',
  peekShortcut:'检查本机打开请求。',
  takeShortcut:'领取一次打开请求，只授予新工作区读取权限。',
  finishShortcut:'记录指定工作区是否已打开。',
  inboxPage:'按页读取已应用的正式文档。',
  inboxTicket:'定位用户从当前对话选择的审核记录。',
  sessionReviews:'查看本机所选对话的审核记录数量及可预览的主稿。',
  inbox: '读取当前用户待审核的方案。',
  actions: '查看用户文件和页面请求。',
  handleAction: '处理已选请求，保存时由本机用户选择文件。',
  decisions: '读取待确认的资料使用和临时修正。',
  answerDecision: '打开系统确认，记录本次资料决定。',
  approve: '请用户确认并应用审核卡中绑定的方案。',
  returnForChanges:'退回本次方案并记录修改意见。',
  abandon:'核对旧写入结果，按用户确认停止恢复。',
  dismiss: '关闭本机用户选中的审核卡。',
  nativeChunk: '读取用户正在核对的原生方案的一段。',
  readDocument: '重新读取已正式写入的文档。',
  reviewResultChunk: '读取当前审核卡关联的计算结果包。',
  primaryChunk: '按当前对话只读预览主稿副本，不提交或写入文档。',
  uploadCalculation: '分段传入本机用户已选的原生方案。',
  submitCalculation: '用本机引擎计算已完整接收的原生方案。',
  calculationStatus: '读取这次工作台计算的进度和结论。',
  cancelCalculation: '请求停止这次工作台计算。',
  calculationChunk: '分段读取这次工作台计算生成的结果包。',
}
// Domain operations are authenticated by the Host; declarations do not convey authority.
const statusRecord = z.object({
  runtime: z.record(z.string(), z.unknown()),
  updates: z.record(z.string(), z.unknown()),
})
const preview = z.object({available:z.boolean()}).passthrough()
const installed = z.object({started:z.boolean()}).passthrough()
const reviewInbox = z.object({available:z.boolean(),items:z.array(z.object({ticket:z.string()}).passthrough()).optional()}).passthrough()
const approved = z.object({applied:z.boolean()}).passthrough()
const dismissed = z.object({dismissed:z.boolean()}).passthrough()
const chunk = z.union([z.object({reason:z.string()}),z.object({bytes:z.number(),offset:z.number(),sha256:z.string(),
  content_base64:z.string(),next_offset:z.number().nullable()}).passthrough()])
const reason = z.object({reason:z.string()})
const assistantMode = z.enum(['off','look','review','build','flow','optimize'])
const assistantChoice = z.enum([...assistantMode.options,'guided'])
const count=z.number().int().nonnegative()
const assistantState = z.union([z.object({
  sessionId:z.string(),mode:assistantMode,version:z.number().int().nonnegative(),available:z.boolean(),
  guided:z.boolean().optional(),
  supportedModes:z.array(assistantChoice).optional(),flowVersion:z.number().int().optional(),
  executionState:z.string().optional(),
  flow:z.object({phase:z.string(),calculation:z.string(),checks:z.string(),handoff:z.string(),next:z.string(),inputOnly:z.boolean().optional(),
    overview:z.string().optional(),
    timing:z.string().optional(),energy:z.string().optional(),draftRevision:z.number().optional(),previousRevision:z.number().optional(),
    hitCount:z.number().optional(),reportEnd:z.number().optional(),facts:z.array(z.string()).optional(),
    missing:z.array(z.string()).optional(),observations:z.array(z.string()).optional()}).optional(),
  task:z.object({revision:count,document:z.string().optional(),stage:z.string(),draftRevision:count.optional(),
    preview:z.object({token:z.string(),canViewResult:z.boolean()}).optional(),
    check:z.object({relation:z.enum(['matched','changed','unknown']),draft_revision:count,
      result_revision:count,reported_hits:count.optional()}).optional()}).optional(),
  reason:z.string().optional(),
}),reason])
const upload = z.union([reason,z.object({received:z.number().int().nonnegative()})])
const run = z.union([reason,z.object({run_id:z.string(),state:z.string(),input_sha256:z.string()}).passthrough()])
const shortcutReply=z.record(z.string(),z.unknown())
const schemas = {saveCopy:z.record(z.string(),z.unknown()),createShortcut:shortcutReply,peekShortcut:shortcutReply,takeShortcut:shortcutReply,finishShortcut:shortcutReply,interaction:z.record(z.string(),z.unknown()),maintainComponents:z.record(z.string(),z.unknown()),selectLocalFeed:z.record(z.string(),z.unknown()),actions:z.record(z.string(),z.unknown()),handleAction:z.record(z.string(),z.unknown()),decisions:z.record(z.string(),z.unknown()),answerDecision:z.record(z.string(),z.unknown()),returnForChanges:z.record(z.string(),z.unknown()),abandon:z.record(z.string(),z.unknown()),cancelComponentUpdate:z.record(z.string(),z.unknown()),editor:z.record(z.string(),z.unknown()),status:statusRecord,check:statusRecord,preview,previewComponent:preview,requestComponentUpdate:installed,inbox:reviewInbox,inboxPage:reviewInbox,approve:approved,dismiss:dismissed,nativeChunk:chunk,readDocument:chunk,
  inboxTicket:reviewInbox,sessionReviews:reviewInbox,primaryChunk:chunk,
  assistantStatus:assistantState,switchAssistantMode:assistantState,
  reviewResultChunk:chunk,uploadCalculation:upload,submitCalculation:run,calculationStatus:run,cancelCalculation:run,calculationChunk:chunk}
const parameters = {saveCopy:['source','ticket','runId','filename'],previewComponent:['scope'],createShortcut:['mode'],peekShortcut:[],takeShortcut:['ticket','workspace','generation'],finishShortcut:['ticket','workspace','state'],inboxPage:['offset'],interaction:['id','step','packet'],maintainComponents:['mode'],selectLocalFeed:['mode'],actions:[],handleAction:['ticket','step','offset'],decisions:[],answerDecision:['ticket','answer'],returnForChanges:['ticket','feedback'],abandon:['ticket'],cancelComponentUpdate:['id'],editor:['workspace','packet'],requestComponentUpdate:['planId','planDigest'],approve:['ticket'],dismiss:['ticket'],nativeChunk:['ticket','offset'],readDocument:['ticket','offset'],
  inboxTicket:['ticket'],sessionReviews:['sessionId'],primaryChunk:['sessionId','token','source','offset'],
  assistantStatus:['sessionId'],switchAssistantMode:['sessionId','mode','expectedVersion'],
  reviewResultChunk:['ticket','offset'],uploadCalculation:['ticket','sha256','total','offset','data'],submitCalculation:['ticket'],
  calculationStatus:['ticket','runId'],cancelCalculation:['ticket','runId'],calculationChunk:['ticket','runId','offset']}
const requiredResult = {previewComponent:'available',preview:'available',requestComponentUpdate:'started',inbox:'available',inboxPage:'available',inboxTicket:'available',sessionReviews:'available',approve:'applied',dismiss:'dismissed'}
function textParameter(method, name) {
  const numeric = name === 'offset' || name === 'total' || name === 'expectedVersion'
  const selection = method==='switchAssistantMode' && name==='mode'
  const codec={mode:'strict',typeSymbol:method+'#'+name,create:()=>selection?assistantChoice:numeric?z.number().int().nonnegative():z.string(),
    jsonSchema:selection?{type:'string',enum:assistantChoice.options}:{type:numeric?'integer':'string'}}
  return {name,source:'json',description:method+' '+name,codec,strictCodec:codec}
}
const methods = Object.fromEntries(Object.entries(descriptions).map(([method, description]) => [
  'genshinPluginView/' + method, {
    service: 'genshinPluginView', description, invocation: {kind:'direct'},
    parameters:(parameters[method] || []).map(key=>textParameter(method,key)),
    result: {
      mode:'strict', typeSymbol: name + '#genshinPluginView/' + method + ':result',
      create: () => schemas[method],
      jsonSchema: requiredResult[method]?{type:'object',required:[requiredResult[method]],properties:{[requiredResult[method]]:{type:'boolean'}}}
        :schemas[method]===statusRecord?{type:'object',required:['runtime','updates'],properties:{runtime:{type:'object'},updates:{type:'object'}}}:{type:'object'},
    },
    sourceLocation: {file:'client-src/remote.mjs',line:1,column:1},
  },
]))
export const remoteInfo = createTypertRemoteInfo({package:name,methods}, z)
export const TYPERT = {
  package: name, face:'host', schemas:[], get invocations(){ return remoteInfo.descriptors },
  model: {
    services:[{key:'genshinPluginView',exportName:'PluginView',tags:[],description:'原神拉表组件更新及方案审核。',
      summary:'查看和管理本机组件、审核当前用户的计算方案。',jsDoc:'/** 本机工作台的域操作。 */',members:Object.entries(descriptions).map(
      ([method,description])=>({kind:'method',name:method,signature:method+'()',summary:description,jsDoc:description})
    ),types:[]}], events:[],objects:[],
  },
}
