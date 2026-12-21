import native from './two-noblesse.plan.json?raw'
import archive from './two-noblesse.calculated.json.gz?url&inline'
import nextNative from './two-noblesse-7.3.50.plan.json?raw'
import nextArchive from './two-noblesse-7.3.50.calculated.json.gz?url&inline'
import {checkSample, revised} from './identity.mjs'

export const sampleInput = JSON.parse(native)
// Both reports retain the worker's original bytes. Inflate just the selected
// report after an explicit request. The input is the separately reviewed file.
export async function readSampleSnapshot(pair:typeof revised) {
  const [raw,report] = pair===revised ? [nextNative,nextArchive] : [native,archive]
  const payload = report.slice(report.indexOf(',') + 1)
  const compressed = Uint8Array.from(atob(payload), char => char.charCodeAt(0))
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))
  const snapshot = JSON.parse(await new Response(stream).text())
  const source = JSON.parse(raw)
  checkSample(pair,source,snapshot)
  return {snapshot,source,bytes:new TextEncoder().encode(raw)}
}
