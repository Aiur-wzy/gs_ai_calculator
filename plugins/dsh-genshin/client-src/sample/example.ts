import native from './two-noblesse.plan.json?raw'
import archive from './two-noblesse.calculated.json.gz?url&inline'
import nextNative from './two-noblesse-7.3.50.plan.json?raw'
import nextArchive from './two-noblesse-7.3.50.calculated.json.gz?url&inline'
import latestNative from './two-noblesse-7.3.52.plan.json?raw'
import latestArchive from './two-noblesse-7.3.52.calculated.json.gz?url&inline'
import {checkSample} from './identity.mjs'

export const sampleInput = JSON.parse(native)
// Keep the bundle limited to reviewed assets, even in a development checkout.
const assets = new Map<string,[string,string]>([
  ['two-noblesse',[native,archive]],
  ['two-noblesse-7.3.50',[nextNative,nextArchive]],
  ['two-noblesse-7.3.52',[latestNative,latestArchive]],
])
// Preserve worker bytes and inflate only the requested report.
export async function readSampleSnapshot(pair:{stem:string}) {
  const selected = assets.get(pair.stem)
  if (!selected) throw Error('缺少对应版本的内置示例。')
  const [raw,report] = selected
  const payload = report.slice(report.indexOf(',') + 1)
  const compressed = Uint8Array.from(atob(payload), char => char.charCodeAt(0))
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))
  const snapshotBytes = new Uint8Array(await new Response(stream).arrayBuffer())
  const snapshot = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(snapshotBytes))
  const source = JSON.parse(raw)
  checkSample(pair,source,snapshot)
  return {snapshot,source,snapshotBytes,bytes:new TextEncoder().encode(raw)}
}
