// A request to withhold a review card is independent of a request to calculate.
// Read only direct user instructions. Examples and tool replies have no authority.
export function directText(text) {
  return text.replace(/^\s*>.*$/gm,'')
    .replace(/[\x60]{3}[\s\S]*?(?:[\x60]{3}|$)|[\x60][^\x60]*[\x60]|「[^」]*」|“[^”]*”|‘[^’]*’|"[^"]*"/gu,' ')
    .trim()
}

const withhold=/(?:不(?:要|用|需要|需|必|允许|许|得)?|禁止|暂缓|先别|别|请勿|勿)\s*(?:再|自动|擅自|直接|立即)?\s*(?:送审|提交(?:审核|审查|方案|结果|(?=\s*(?:$|[，,。.!！；;\n]))))|(?:等|待)我(?:确认|同意)(?:后)?再(?:送审|提交审核)|\b(?:do not|don't)\s+submit(?: for review)?(?=\s*(?:$|[,.;!\n]))/giu
const trialOnly=/(?<!不)(?:只|仅)(?:要|需|做)?(?:算草稿|试算|看试算数字)/u
const requestOnly=/^(?:现在|本次|这次)?(?:请|可以|允许|同意|直接)?(?:把|将)?(?:当前稿|当前方案|这份方案|这份稿子|主稿)?(?:重新|再)?(?:送审|提交审核|提交审查)(?:了|吧)?[。.!！]*$/u

export const asksForCard=direct=>requestOnly.test(direct)

// Only mask a standalone refusal of the review. A coordinated prohibition
// such as “不要送审和计算” must still veto execution.
export function withoutReviewHold(text) {
  let joint=false
  const remaining=text.replace(withhold,(phrase,offset,input)=>{
    const rest=input.slice(offset+phrase.length).trimStart()
    if(/^(?:和|及|或|与|并且|以及|、)/u.test(rest))joint=true
    return ' '
  })
  return joint?'':remaining.replace(/只看试算数字/gu,' ')
}

export function reviewChoice(text) {
  const direct=directText(text)
  if(direct.search(withhold)!==-1 || trialOnly.test(direct))return 'hold'
  // A later correction, question or plain "continue" cannot lift a hold.
  if(asksForCard(direct))return 'request'
  if(!/[?？]|如果|若|等我|待我|经我|除非/u.test(direct) &&
    /(?:复算|计算|修改|核对最新稿)(?:并|后|再|，)(?:请|可以)?(?:重新|再)?(?:送审|提交审核|提交审查)(?:了|吧)?[。.!！]*$/u.test(direct))
    return 'request'
}

// Older task records have no stored choice. Recover it from available turns.
export function reviewHeld(task) {
  if(typeof task?.reviewHeld==='boolean')return task.reviewHeld
  for(const turn of (task?.turns??[]).slice().reverse()){
    const choice=reviewChoice(turn.text??'')
    if(choice==='hold')return true
    if(choice==='request' && !turn.truncated)return false
  }
  return false
}
