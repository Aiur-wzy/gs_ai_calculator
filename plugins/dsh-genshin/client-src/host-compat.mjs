export const reloadInstructions = '请在 DSH 插件管理页重载「原神拉表」，或重启 DeepSeek Harness 后重试。'

export function hostCapabilities(status, clientVersion) {
  const handshake = status?.runtime?.workbench
  const hostVersion = handshake?.version || status?.updates?.components?.find(row => row.kind === 'plugin')?.current
  const advertised = handshake?.features
  // A Host predating negotiation still identifies itself in the component
  // table. Same-version legacy packages may have these routes; let them try.
  const supports = feature => Array.isArray(advertised) ? advertised.includes(feature) :
    hostVersion && hostVersion !== clientVersion ? false : null
  return {hostVersion, calculation:supports('calculate-native-v1'), review:supports('read-reviewed-result-v1')}
}

export function exactFilesSupported(status) {
  return status?.runtime?.workbench?.features?.includes('calculate-native-bytes-v1') === true
}

export function mismatchNotice(capabilities, version, originalFileNeedsReload=false) {
  const missing = []
  if (capabilities.calculation === false) missing.push('计算原生方案')
  else if (originalFileNeedsReload) missing.push('按原文件精度计算')
  if (capabilities.review === false) missing.push('查看审核结果排轴')
  if (!missing.length) return ''
  const versions = capabilities.hostVersion ? '（界面 '+version+'，后台 '+capabilities.hostVersion+'）' : ''
  return '当前后台插件尚未提供「'+missing.join('」和「')+'」'+versions+'。仍可打开文件、查看时间轴。'+reloadInstructions
}

function routeMissing(error) {
  return error?.status === 404 || error?.statusCode === 404 ||
    /\b404\b|method[_ -]not[_ -]found|unknown[_ -](?:method|procedure)|is not a function/i.test(
      [error?.code, error?.message, typeof error==='string'?error:''].join(' '))
}

export async function workbenchMethod(api, method, ...args) {
  // A reconnect can swap Host generations after the last status handshake.
  // Translate only transport/method failures. Domain receipts such as an
  // expired review ticket must retain their actual recovery instructions.
  try {
    if(typeof api[method]!=='function') throw new Error(reloadInstructions)
    const reply=await api[method](...args)
    if(reply?.ok===false && routeMissing(reply.error)) throw new Error(reloadInstructions)
    return reply
  } catch(error) {
    if(routeMissing(error)) throw new Error(reloadInstructions)
    throw error
  }
}
