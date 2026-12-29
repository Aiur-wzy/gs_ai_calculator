import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const exampleDirectory = 'references/workflow/examples'

// Only the reviewed short text is distributable. Never copy the registry,
// evidence, local paths or candidate directories into the teaching library.
export async function workedExamples(source, omitted = []) {
  const registry = JSON.parse(await readFile(join(source, 'worked-examples.json'), 'utf8'))
  const { cases } = registry
  for (const id of omitted) {
    if (!Object.hasOwn(cases, id)) throw new Error('Unknown example exclusion: ' + id)
  }
  async function verified(file, expected) {
    const body = (await readFile(join(source, exampleDirectory, file), 'utf8')).replaceAll('\r\n','\n')
    if (createHash('sha256').update(body).digest('hex') !== expected)
      throw new Error('Recheck teaching excerpt before packaging: ' + file)
    return body
  }
  const pages = new Map()
  let index = await verified('index.md', registry.index_sha256)
  for (const [id, entry] of Object.entries(cases)) {
    if (!/^[a-z][a-z0-9_-]+$/.test(id) || id === 'index') throw new Error('Invalid example ID')
    const file = id + '.md'
    if (entry.state !== 'reviewed' || omitted.includes(id)) {
      index = index.split('\n').filter(line => !line.includes(file)).join('\n')
      continue
    }
    pages.set(file, await verified(file, entry.sha256))
  }
  pages.set('index.md',index)
  return pages
}
