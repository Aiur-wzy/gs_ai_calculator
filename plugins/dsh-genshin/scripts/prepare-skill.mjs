import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { exampleDirectory, workedExamples } from './worked-examples.mjs'

const plugin = fileURLToPath(new URL('../', import.meta.url))
const source = fileURLToPath(new URL('../../../skill/', import.meta.url))
const generated = join(plugin, 'generated')
await mkdir(generated, { recursive: true })
const stage = await mkdtemp(join(generated, 'skill-stage-'))
const entries = []
async function copyResources(relative) {
  const children = await readdir(join(source, relative), { withFileTypes: true })
  for (const child of children) {
    const resource = relative ? relative + '/' + child.name : child.name
    if (resource === exampleDirectory) continue
    if (child.isDirectory() && (resource === 'references' || resource.startsWith('references/'))) {
      await mkdir(join(stage, resource), { recursive: true })
      await copyResources(resource)
    } else if (child.isFile() && (resource === 'SKILL.md' || /^references\/.+\.(md|json)$/u.test(resource))) {
      await cp(join(source, resource), join(stage, resource))
      entries.push(resource)
    }
  }
}
try {
  await copyResources('')
  const omitted = process.argv.slice(2).filter(arg => arg.startsWith('--omit-example='))
    .map(arg => arg.slice('--omit-example='.length))
  const examples = await workedExamples(source, omitted)
  await mkdir(join(stage, exampleDirectory), {recursive: true})
  for (const [name, text] of examples) {
    await writeFile(join(stage, exampleDirectory, name), text, 'utf8')
    entries.push(exampleDirectory + '/' + name)
  }
  // Shared public lifecycle adapter. It is executable code, never a Skill resource.
  await cp(join(source,'..','agent-runtime/src/dsh-task-review.mjs'),join(stage,'dsh-task-review.mjs'))
  await readFile(join(stage, 'SKILL.md'))
  // Publish the same bounded review contract used by the CLI and worker. The
  // desktop installation reads the packaged file; Python is only used here.
  const resource = 'references/app-mechanics/review/tool-contract.json'
  const contract = execFileSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-X', 'utf8', '-B', '-c', "import json, sys; sys.path.insert(0, 'src'); from genshin_app.calculation_review import review_contract; print(json.dumps(review_contract(), ensure_ascii=False, indent=2))"],
    {cwd:join(source, '..'), encoding:'utf8', windowsHide:true, timeout:30000})
  await writeFile(join(stage, resource), contract)
  entries.push(resource)
  await writeFile(join(stage, 'resources.json'), JSON.stringify(entries.sort()))
  await rm(join(generated, 'skill'), { recursive: true, force: true })
  await rename(stage, join(generated, 'skill'))
} finally {
  await rm(stage, { recursive: true, force: true })
}
