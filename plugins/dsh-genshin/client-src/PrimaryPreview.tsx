import React,{useLayoutEffect,useRef,useState} from 'react'
import {readPlanFile} from '../host/plan-file.mjs'
import {reloadInstructions,workbenchMethod} from './host-compat.mjs'
import {FILE_LIMIT_BYTES} from './plan'
import {reviewFile} from './review-file'

type Source='input'|'result'
type Props={
  api:any;sessionId:string;token:string;revision:number;canViewResult:boolean;fromHeader?:boolean
  onOpen:(doc:any,bytes:Uint8Array<ArrayBuffer>,source:Source)=>void
}

function explanation(reason:unknown,fromHeader?:boolean){
  const refresh=fromHeader?'请回到原对话，从顶部重新打开最新稿。没有入口时，可在工作台打开这条对话，点「刷新」。':'请在原对话顶部点「刷新」后重试。'
  switch(reason){
    case 'artifact_changed':
    case 'primary_changed':return '主稿已变化或预览已过期。'+refresh
    case 'primary_unavailable':return '暂时找不到这份主稿。'+refresh
    case 'result_unavailable':return '还没有核实与本稿一致的计算结果。'+refresh
    case 'worker_incompatible':return '当前计算组件版本较旧，无法预览主稿。请在「组件更新」中检查更新。'
    case 'confirmation_unavailable':return '请从本机 DSH 窗口打开「原神拉表」后再查看主稿。'
    case reloadInstructions:return '旧版后台插件不支持主稿预览。'+reloadInstructions
    default:return '未能核对本稿的副本。'+refresh
  }
}

export function PrimaryPreview({api,sessionId,token,revision,canViewResult,fromHeader,onOpen}:Props){
  const [reading,setReading]=useState<Source>()
  const [issue,setIssue]=useState('')
  const active=useRef<symbol|undefined>(undefined)
  const open=useRef(onOpen)
  useLayoutEffect(()=>{open.current=onOpen},[onOpen])
  useLayoutEffect(()=>{
    setReading(undefined)
    setIssue('')
    // A late chunk must stay invalid even if the user moves A → B → A.
    return ()=>{active.current=undefined}
  },[api,sessionId,token,revision,canViewResult])

  const valid=typeof sessionId==='string'&&!!sessionId.trim()&&typeof token==='string'&&!!token.trim()&&
    Number.isSafeInteger(revision)&&revision>0
  async function preview(source:Source){
    if(active.current||!valid||source==='result'&&canViewResult!==true)return
    const id=Symbol()
    active.current=id
    setIssue('')
    setReading(source)
    let reason:unknown
    try{
      const bytes=await reviewFile(async offset=>{
        if(active.current!==id)throw Error()
        const reply=await workbenchMethod(api??{},'primaryChunk',sessionId,token,source,offset)
        if(active.current!==id||reply?.ok!==true||!reply.value)throw Error()
        if(reply.value.reason!==undefined){
          reason=reply.value.reason
          throw Error()
        }
        const role=reply.value.role
        if(role!==undefined&&(source==='result'?role!=='calculated':role==='calculated'))throw Error()
        return reply
      },FILE_LIMIT_BYTES)
      if(active.current!==id)return
      const doc=readPlanFile(bytes)
      if(source==='result'?doc?.kind!=='historical_calculation_snapshot':
        !['genshin-whiteboard','genshin-plan'].includes(doc?.kind))throw Error()
      await open.current(doc,bytes,source)
    }catch(error){
      if(active.current===id)setIssue(explanation(error instanceof Error&&error.message===reloadInstructions?
        reloadInstructions:reason,fromHeader))
    }finally{
      if(active.current===id){active.current=undefined;setReading(undefined)}
    }
  }
  if(!valid)return null
  return <div role="group" aria-label={'预览主稿第 '+revision+' 稿'} style={{marginTop:5}}>
    <div style={{display:'flex',gap:6,flexWrap:'wrap'}}>
      <button type="button" disabled={!!reading} onClick={()=>void preview('input')}>查看本稿输入</button>
      {canViewResult===true&&<button type="button" disabled={!!reading} onClick={()=>void preview('result')}>查看本稿结果</button>}
    </div>
    <div style={{marginTop:4,lineHeight:1.45}} role={issue?'alert':'status'}>
      {issue||(reading?'正在读取并核对第 '+revision+' 稿的'+(reading==='input'?'输入':'计算结果')+'…':
        '仅查看第 '+revision+' 稿的副本，不会送审、写入文件或发起计算。')}
    </div>
  </div>
}
