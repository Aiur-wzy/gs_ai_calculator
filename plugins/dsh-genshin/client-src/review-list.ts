export type ReviewRef = {
  ticket:string; session:string; title:string; revision:number; state:string; accepted:boolean
  document?:string|null; draftOnly?:boolean
}
export type ReviewCard = ReviewRef & {
  kind:string; sourceSession?:string; createdAt?:string; expiresAt?:string|number
  summary?:{total_damage?:number;dps?:number}; targetId:string; reviewFocus?:string[]
  reviewChecks?:{code:string;count?:number;text:string}[]
  currentVersion?:string|null; currentRevision?:number|null
  changes?:{kind:string;fields:string[];examples?:{path:string;before:string;after:string}[];more?:boolean}
}
export type ReviewFilter = {ticket?:string;session?:string;offset?:number}
export type ReviewPage = {
  pending:ReviewCard[]; saved:ReviewCard[]; start:number; total:number; size:number
  missing?:boolean; incomplete?:boolean
}

// Named documents have a worker scope of their own. Only the Host can
// associate that opaque scope with a chat. Never infer it from the title.
export const sourceSession = (row:{sourceSession?:string;session:string})=>row.sourceSession??row.session
export function reviewRef(card:ReviewCard):ReviewRef {
  const {ticket,title,revision,state,accepted,draftOnly}=card
  // A chat-scoped card uses the default document. An old Host may omit
  // the name of a separate document, in which case its name is unknown.
  const document=card.document??(card.sourceSession===card.session?null:undefined)
  return {ticket,title,revision,state,accepted,document,draftOnly,session:sourceSession(card)}
}
export function matchesReview(card:ReviewCard,filter:ReviewFilter){
  return (filter.ticket===undefined||card.ticket===filter.ticket) &&
    (filter.session===undefined||sourceSession(card)===filter.session)
}

// Save only summaries from earlier pages for navigation. Pending cards are
// always replaced by the latest list, so an expired card cannot stay active.
export function reviewIndex(previous:ReviewRef[],page:ReviewPage) {
  const rows=new Map<string,ReviewRef>()
  for(const card of [...page.pending,...page.saved])rows.set(card.ticket,reviewRef(card))
  if(page.total>page.saved.length)for(const item of previous){
    if(item.state==='applied'&&!rows.has(item.ticket))rows.set(item.ticket,item)
  }
  return [...rows.values()]
}

function unavailableMethod(reason:any) {
  return reason?.status===404 || reason?.statusCode===404 ||
    /\b404\b|method[_ -]not[_ -]found|unknown[_ -](?:method|procedure)|is not a function/i.test(
      [reason?.code,reason?.message,typeof reason==='string'?reason:''].join(' '))
}
function decode(reply:any):ReviewPage {
  const v=reply?.value
  if(!reply?.ok || v?.available!==true)throw Error(v?.reason==='confirmation_unavailable'?v.reason:'inbox_unavailable')
  return {pending:v.items??[], saved:v.saved??[], start:v.savedOffset??0, total:v.savedCount??v.saved?.length??0,
    size:v.savedPageSize??0}
}

export async function readReviewPage(api:any,filter:ReviewFilter,current:()=>boolean,previous?:ReviewPage) {
  if(filter.ticket!==undefined && typeof api.inboxTicket==='function'){
    let reply
    try { reply=await api.inboxTicket(filter.ticket) }
    catch(error) { if(!unavailableMethod(error))throw error }
    if(!current())return
    if(reply?.value?.reason==='ticket_unavailable'){
      // Keep the workbench badge accurate, but never use the general list
      // as a substitute for a ticket the Host has explicitly invalidated.
      return {...decode(await api.inbox()),missing:true}
    }
    if(reply && !unavailableMethod(reply.error))return decode(reply)
  }
  const first=decode(await (filter.offset?api.inboxPage(filter.offset):api.inbox()))
  if(!current())return
  const match=(card:ReviewCard)=>matchesReview(card,filter)
  if(filter.ticket!==undefined) {
    if(first.pending.some(match)||first.saved.some(match))return first
  }else{
    if(filter.session===undefined)return first
    // The saved versions are immutable. A normal poll of a filtered list
    // need not re-read every page when the count and first page still match.
    if(previous && previous.total===first.total && previous.saved.length===first.total &&
        first.saved.every((card,i)=>previous.saved[i]?.ticket===card.ticket))
      return {...first,saved:[...first.saved,...previous.saved.slice(first.saved.length)]}
  }
  // Older Hosts do not provide inboxTicket. Search only on explicit
  // navigation. Stop on a mismatched cursor instead of looping on page one.
  const records=new Map(first.saved.map(card=>[card.ticket,card]))
  if(!first.size || typeof api.inboxPage!=='function')
    return {...first,incomplete:first.total>records.size}
  for(let offset=first.size;offset<first.total;offset+=first.size) {
    const page=decode(await api.inboxPage(offset))
    if(!current())return
    if(page.start!==offset || !page.saved.length || page.total!==first.total)break
    if(filter.ticket!==undefined&&page.saved.some(match))return page
    for(const card of page.saved)records.set(card.ticket,card)
  }
  return {...first,saved:[...records.values()],incomplete:records.size!==first.total}
}
