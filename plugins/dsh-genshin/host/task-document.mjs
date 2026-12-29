// A successful tool result belongs to one draft and, when present, one run.
// A historical read cannot promote a trial into the task's deliverable.
import {draftStage} from './workflow.mjs'
const inputEdits=new Set(['edit','new_board','new_plan','prepare','import','receive','restore','patch','arrange','author','fill'])
const stages={queued:'已提交计算',running:'计算中',settled:'已计算',cancelled:'计算已取消',failed:'计算失败'}
const deliveryState=value=>['waiting_for_user','applied','applying','returned','stale','expired','abandoned','dismissed'].includes(value)
  ?value:'unverified'
export const decisionLabels=Object.freeze({
  applied:'已保存',applying:'待核对写入',returned:'已退回',dismissed:'已移除审核卡',
  expired:'审核卡已过期',stale:'审核内容已变化',abandoned:'已停止核对，保存结果未知',
  unverified:'暂时无法核实审核状态',waiting_for_user:'等待审核'
})

// Input-only review has its own ticket. Never promote it to a result receipt.
export function draftDecision(previous,result){
  if(!previous || previous.submitted || result?.draftOnly!==true || result.calculation_state!=='input_only' ||
     result.revision!==previous.revision || result.run_id!=='draft-'+previous.revision)return
  const draftHandoff=deliveryState(result.document_state)
  return {...previous,draftHandoff,stage:draftHandoff==='waiting_for_user'?'输入已送审':
    draftHandoff==='applied'?'已保存输入':'输入草稿 · '+decisionLabels[draftHandoff]}
}

export function transition(previous,name,args,result,freshSubmission=false) {
  if (!result || result.operation?.code || args.preview || args.request?.arguments?.preview) return
  const revision=result.input_revision ?? result.revision
  if (Number.isSafeInteger(revision) && previous?.revision>revision) return
  const sha=result.input_sha256
  const head=Number.isSafeInteger(revision) ? {revision,...(sha?{sha}:{})} : {}
  const advancing=Number.isSafeInteger(revision) && revision>(previous?.revision??-1)
  if (previous && revision===previous.revision && previous.sha && sha && previous.sha!==sha) return
  if(name==='gs_candidate') {
    if (args.action==='focus') return advancing?{...head,stage:'已接手，待核对',role:result.role}:
      {...previous,stage:previous?.stage??'待建立方案',role:result.role}
    if (!Number.isSafeInteger(revision)) return
    if (args.action==='preflight') {
      if (!advancing && previous?.run) return
      return {...head,...draftStage('preflight',result)}
    }
    if ((inputEdits.has(args.action) || result.writes===true && args.action==='assist') &&
        result.writes!==false && !result.no_op && advancing) return {...head,stage:'编辑中',...draftStage(args.action,result)}
    if (previous && advancing && ['read','progress','summary'].includes(args.action)) return {...head,stage:'已更新，待核对'}
    return
  }
  if (name==='gs_calculate' || (name==='gs_run' && args.action==='get')) {
    if (!result.run_id || !Number.isSafeInteger(revision)) return
    // The worker sequence orders events within a run. A new submission
    // admitted in dispatch order can start back at sequence one.
    if (!freshSubmission && !advancing && previous?.run && previous.run!==result.run_id &&
        (name==='gs_run' || (previous.sequence??0)>=(result.sequence??0))) return
    const same=previous?.run===result.run_id
    if(same && (previous.reviewed || previous.submitted ||
      (previous.state==='settled' && result.state!=='settled'))) return
    return {...head,run:result.run_id,sequence:result.sequence,state:result.state,
      stage:stages[result.state]??'核对计算'}
  }
  if (!previous?.run || previous.run!==args.run_id) return
  if (name==='gs_review_result' && !previous.submitted)
    return {...previous,reviewed:true,stage:'已读取报告'}
  if (name==='gs_review_handoff' && ['submit','status'].includes(args.action??'submit') &&
      result.run_id===previous.run && result.calculation_state==='accepted') {
    const pending=result.document_state==='waiting_for_user'
    const applied=result.document_state==='applied'
    const handoff=deliveryState(result.document_state)
    const {draftHandoff,...prior}=previous
    return {...prior,submitted:pending||applied,handoff,stage:pending?'已送审':applied?'已应用':decisionLabels[handoff]}
  }
}

export function recordDocument(task,document,receipt) {
  const key=document??null
  const records=(task.records??[]).filter(r=>r.document!==key)
  const previous=task.records?.find(r=>r.document===key)
  const role=receipt.role??previous?.role??(records.some(r=>r.role==='primary')?'comparison':'primary')
  if(role==='primary') for(const r of records) if(r.role==='primary') r.role='comparison'
  const previousRevision=previous?.state==='settled'?previous.revision:previous?.previousRevision
  records.unshift({...receipt,role,document:key,...(previousRevision<receipt.revision?{previousRevision}:{})})
  const primary=records.find(r=>r.role==='primary')
  if(records.length>32) records.splice(records.at(-1)===primary?-2:-1,1)
  task.records=records
  task.documents=records.map(r=>r.document)
  task.document=primary?.document??null
  task.stage=primary?.stage??'尚未选定主方案'
}
