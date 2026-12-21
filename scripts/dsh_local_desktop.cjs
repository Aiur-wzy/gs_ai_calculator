// Run only in the installed Harness executable's Node mode. The desktop
// shell itself is deliberately not loaded by either operation.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { homedir } = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

async function main() {
  const [, , runtime, action] = process.argv
  const base = path.dirname(process.cwd())
  const home = path.join(base, 'home')
  const profile = path.join(home, 'profiles', 'desktop')
  assert.equal(path.dirname(base), path.resolve(__dirname, '../build/dsh-local-sync/desktops'))
  assert.equal(fs.realpathSync(base), base)
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(process.env.DSH_HOME, home)
  assert.equal(process.env.DSH_TELEMETRY_DISABLED, '1')
  assert.equal(homedir(), path.join(base, 'identity'))
  const anchor = path.join(runtime, 'node_modules/@deepseek-ai/dsh/package.json')
  const resolve = createRequire(anchor).resolve
  const load = (name) => import(pathToFileURL(resolve('@deepseek-ai/' + name)).href)
  const boot = await load('dsh-app-boot')
  const { PROFILE_TEMPLATES } = await load('dsh-official-bundles')
  const bundles = [...PROFILE_TEMPLATES.web.bundles, '@deepseek-ai/dsh-desktop-host']
  assert.equal(boot.resolveProfileDir('desktop'), profile)
  const version = JSON.parse(fs.readFileSync(anchor, 'utf8')).version
  if (action === 'init') {
    // Same layers as DesktopProjectManager.applyRelease on a fresh profile.
    assert.equal(fs.existsSync(profile), false)
    boot.initProfile(profile, bundles)
    assert.deepEqual(boot.loadProfileDirectory('dsh', profile, anchor).patches, [])
    return { version, baseBundles: bundles.length }
  }
  assert.equal(action, 'check')
  const name = '@genshin-calc/dsh-genshin'
  const resolved = boot.loadProfileDirectory('dsh', profile, anchor)
  assert.deepEqual(resolved.skippedBundles, [])
  assert.deepEqual(resolved.layers.map(layer => layer.packageName), [...bundles, name])
  const rows = boot.composeEntries([...resolved.layers.map(layer => layer.patches), resolved.patches])
  const matches = rows.filter(row => row.id === 'genshin-calculator')
  assert.equal(matches.length, 1)
  assert.equal(matches[0].name, name)
  assert.ok(!matches[0].disabled)
  return { version, bundles: resolved.layers.length, entries: rows.length, config: matches[0].config }
}

main().then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error)
  process.exitCode = 1
})
