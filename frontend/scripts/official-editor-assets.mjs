// Assemble the standalone editor from its real entry so neither markup nor
// dependency order is maintained twice. No shell, provider or WebView runtime.
import {readFile} from 'node:fs/promises'
import {gzipSync} from 'node:zlib'

const web=new URL('../../src/genshin_app/gui/web/',import.meta.url)
const client=new URL('../../plugins/dsh-genshin/client-src/',import.meta.url)
export async function editorHTML(){
  let html=await readFile(new URL('index.html',web),'utf8')
  const omit=new Set(['dsh-shell.css','dsh-production.css','dsh-production.js','webview-smoke.js'])
  for(const [tag,js,css] of html.matchAll(/<script src="([^"]+)"><\/script>|<link rel="stylesheet" href="([^"]+)">/g)){
    const file=js||css
    if(!/^[a-z0-9.-]+$/.test(file))throw Error('Unexpected editor asset '+file)
    let replacement=''
    if(!omit.has(file)){
      const source=await readFile(new URL(file,web),'utf8')
      replacement=js?'<script nonce="__EDITOR_NONCE__">'+source.replace(/<\/script/gi,'<\\/script')+'</script>':'<style>'+source+'</style>'
    }
    html=html.replace(tag,()=>replacement)
  }
  const bridge=await readFile(new URL('editor-frame.js',client),'utf8')
  const css=await readFile(new URL('editor-frame.css',client),'utf8')
  const csp="default-src 'none'; script-src 'nonce-__EDITOR_NONCE__'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'"
  return html.replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="'+csp+'">')
    .replace('</head>',()=>'<style>'+css+'</style></head>')
    .replace('</body>',()=>'<script nonce="__EDITOR_NONCE__">'+bridge+'</script></body>')
}
export const editorAssets={
  name:'genshin-official-editor',
  resolveId:id=>id==='virtual:genshin-editor'?'\0'+id:null,
  async load(id){
    if(id==='\0virtual:genshin-editor')return 'export default '+JSON.stringify(gzipSync(await editorHTML()).toString('base64'))
  },
}
