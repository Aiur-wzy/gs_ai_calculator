import native from './two-noblesse.plan.json'
import archive from './two-noblesse.calculated.json.gz?url&inline'

export const sampleInput = native
// Offline worker acceptance fixture. Keep the original sealed bytes and explanation evidence,
// and inflate only when the workbench is opened. No URL or profile access is involved.
export async function readSampleSnapshot() {
  const payload = archive.slice(archive.indexOf(',') + 1)
  const compressed = Uint8Array.from(atob(payload), char => char.charCodeAt(0))
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))
  return JSON.parse(await new Response(stream).text())
}
