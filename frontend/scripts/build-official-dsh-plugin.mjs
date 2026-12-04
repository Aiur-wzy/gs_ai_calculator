import {copyFile,mkdir,readFile,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {join,dirname,isAbsolute} from 'node:path'
import {build} from 'vite'
import {editorAssets} from './official-editor-assets.mjs'

const root=fileURLToPath(new URL('../../plugins/dsh-genshin/',import.meta.url))
const packageName='@genshin-calc/dsh-genshin'
const runtime=createRequire(new URL('../../agent-runtime/package.json',import.meta.url))
const protocol='@deepseek-ai/dsh-typert-protocol/remote-info'
const {platformModules}=JSON.parse(await readFile(new URL('../dsh-client-composition.json',import.meta.url),'utf8'))
const outDir=join(root,'client')
await mkdir(outDir,{recursive:true})
// Attribute code that Rollup actually ships. Host-provided modules stay external.
// The protocol validator is built from the pinned runtime lockfile. A clean
// offline profile must not need to resolve packages or edit its pnpm settings.
const notices=new Map()
async function optionalText(path) {
  try { return (await readFile(path,'utf8')).trim() }
  catch (error) { if(error.code!=='ENOENT') throw error; return '' }
}
async function includeNotice(id) {
  const source=id.replace(/^\0/,'').split('?')[0]
  if(!isAbsolute(source)||!/[\\/]node_modules[\\/]/.test(source)) return
  for(let dir=dirname(source);dirname(dir)!==dir;dir=dirname(dir)){
    const raw=await optionalText(join(dir,'package.json'))
    if(!raw)continue
    const meta=JSON.parse(raw)
    if(!meta.name||!meta.version)continue
    const key=meta.name+'@'+meta.version
    if(notices.has(key))return
    const texts=await Promise.all(['LICENSE','LICENSE.txt','LICENSE.md','COPYING','NOTICE','NOTICE.txt'].map(n=>optionalText(join(dir,n))))
    if(!texts.slice(0,4).some(Boolean))throw Error('Missing redistribution text for '+key)
    notices.set(key,texts.filter(Boolean).join('\n\n'))
    return
  }
  throw Error('No package identity for bundled dependency '+source)
}
const validator=join(dirname(runtime.resolve('zod/package.json')),'index.js')
await copyFile(new URL('../../agent-runtime/node_modules/@deepseek-ai/dsh-typert-protocol/LICENSE',import.meta.url),
  join(outDir,'DSH-Typert-LICENSE.txt'))
// The classic App exposes two read-only presentation helpers on its own window.
// Statically link those same sources in a module-local scope. The DSH window
// receives no globals and the plugin cannot call the standalone App's data API.
const presentationId='virtual:genshin-readonly-presentation'
const presentation={
  name:'genshin-readonly-presentation',
  resolveId(id){return id===presentationId?'\0'+id:null},
  async load(id){
    if(id!=='\0'+presentationId)return null
    const [effects,display]=await Promise.all(['effect-description.js','display.js'].map(name=>
      readFile(new URL('../../src/genshin_app/gui/web/'+name,import.meta.url),'utf8')))
    return `let DS;
      const window={get DS(){return DS},set DS(service){DS=service}};
      ${effects}
      ${display}
      export default {effects:window.EFX,display:{renderEffectDescription:DS.renderEffectDescription}};`
  },
}
for (const [source,output,isBrowser] of [['workbench.tsx','index.mjs',true],['remote.mjs','typert.mjs',false]]) {
  const artifacts=await build({
    configFile:false,plugins:isBrowser?[presentation,editorAssets]:[],resolve:{alias:{[protocol]:runtime.resolve(protocol),zod:validator}},
    build:{write:false,minify:true,rollupOptions:{
      input:join(root,'client-src',source),external:isBrowser?platformModules:[],preserveEntrySignatures:'strict',
      output:{format:isBrowser?'cjs':'es',exports:'named',inlineDynamicImports:true,
        banner:isBrowser?'window.__ModuleLoader__.load({id:'+JSON.stringify(packageName)+',factory:function(require){var module={exports:{}};var exports=module.exports;':'',
        footer:isBrowser?'return module.exports;}});':''},
    }},
  })
  const chunks=artifacts.output
  if(chunks.length!==1 || chunks[0].type!=='chunk') throw new Error('Unexpected DSH plugin build artifacts')
  if(!isBrowser&&(chunks[0].imports.length||chunks[0].dynamicImports.length))throw Error('Unexpected offline protocol dependency')
  for(const [id,info] of Object.entries(chunks[0].modules))if(info.renderedLength)await includeNotice(id)
  await writeFile(join(outDir,output),chunks[0].code)
}
await writeFile(join(outDir,'THIRD-PARTY.txt'),[...notices.keys()].sort().map(name=>name+'\n\n'+notices.get(name)+'\n').join('\n'))
