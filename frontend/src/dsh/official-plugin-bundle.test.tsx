import React,{act} from 'react'
import * as jsx from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import {createRoot} from 'react-dom/client'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createHash,webcrypto} from 'node:crypto'
import {Blob as StreamBlob} from 'node:buffer'
import * as zod from 'zod'
import {it,expect,vi} from 'vitest'

it('renders the packaged Client, previews a real input and requests the exact displayed update',async()=>{
  const scripts=resolve(process.cwd(),'../plugins/dsh-genshin/client/index.mjs')
  const fixture=resolve(process.cwd(),'../plugins/dsh-genshin/client-src/sample/two-noblesse.plan.json')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('crypto',webcrypto)
  vi.stubGlobal('Blob', StreamBlob)
  const sampleRead = vi.spyOn(Response.prototype, 'text')
  // jsdom 26 cannot parse the CSS @scope rule. Chromium verifies this stylesheet
  // and its geometry in browser-client.mjs. Forward every other console error.
  const originalError = console.error.bind(console)
  const logged = vi.spyOn(console, 'error').mockImplementation((first, ...rest) => {
    if (String(first).startsWith('Error: Could not parse CSS stylesheet') &&
        typeof rest[0] === 'string' && rest[0].startsWith('@scope (.genshin-dsh-workbench) {')) return
    originalError(first, ...rest)
  })
  const target=document.createElement('div')
  document.body.append(target)
  const root=createRoot(target)
  const platform:Record<string,any>={react:React,'react/jsx-runtime':jsx,'react-dom':ReactDOM,'react-dom/client':ReactDOMClient,zod}
  let plugin:any,Main:any,dispose:any
  const success=(value:any)=>Promise.resolve({ok:true,value})
  const actual={runtime:{state:'ready',worker_version:'1.0.4',workbench:{features:['calculate-native-v1',
    'calculate-native-bytes-v1','read-reviewed-result-v1']}},updates:{state:'available',components:[]}}
  const install=vi.fn(()=>success({started:false,reason:'confirmation_declined'}))
  const source=readFileSync(fixture)
  const digest=createHash('sha256').update(source).digest('hex')
  const card={ticket:'review1',session:'对话一',title:'双宗室',targetId:'noblesse',accepted:true,revision:1,
    changes:{kind:'create',fields:[]},currentVersion:null}
  const nativeChunk=vi.fn((_ticket,offset)=>success({offset,bytes:source.length,sha256:digest,
    next_offset:null,content_base64:source.toString('base64')}))
  const approve=vi.fn(()=>success({applied:false,reason:'confirmation_declined'}))
  const mount=vi.fn(async()=>vi.fn())
  try {
    const load=({id,factory}:any)=>{
      expect(id).toBe('@genshin-calc/dsh-genshin')
      plugin=factory((name:string)=>{if(!(name in platform))throw Error(name);return platform[name]})
    }
    vi.stubGlobal('__ModuleLoader__', {load})
    new Function('window',readFileSync(scripts,'utf8'))(window)
    const view={status:()=>success(actual),nativeChunk,approve,
      inbox:()=>success({available:true,items:[card],saved:[]}),
      preview:()=>success({available:true,planId:'plan',planDigest:'digest',downloadBytes:100,components:[]}),requestComponentUpdate:install}
    let factory:any,cleanup=()=>{}
    const slots={inject:(_:string,fn:any)=>fn(),registerFactory:(_:unknown,fn:any)=>{factory=fn},
      register:({name}:any,render:any)=>{if(name==='main')Main=()=>render({renderFactorySlot:()=>factory({renderSlot:()=>null})})}}
    dispose=await plugin.apply({remote:{$mount:mount},slots,inject:async(keys:string[],fn:any)=>{
      expect(mount).toHaveBeenCalledOnce()
      expect(keys).toContain('remote.genshinPluginView')
      fn({remote:{genshinPluginView:view},slots,inject:()=>{},on:(event:string,fn:()=>void)=>{if(event==='dispose')cleanup=fn}})
      return {dispose:()=>cleanup()}
    }})
    await act(async()=>root.render(<Main/>))
    const click=async(text:string)=>await act(async()=>Array.from(target.querySelectorAll('button')).find(b=>b.textContent===text)!.click())
    await click('快速看轴')
    await click('查看内置计算示例')
    await act(async () => {await sampleRead.mock.results[0]?.value})
    expect(target.querySelector('.gs-context')?.textContent).toContain('历史计算结果')
    expect(target.textContent).toContain('计算引擎已连接')
    expect(target.querySelector('.gs-summary')?.textContent).toContain('384.75')
    const file=target.querySelector('input[type=file]')!
    Object.defineProperty(file,'files',{value:[{size:source.length,arrayBuffer:async()=>Uint8Array.from(source).buffer}]})
    await act(async()=>file.dispatchEvent(new Event('change',{bubbles:true})))
    expect(target.textContent).toContain('原生方案输入')
    expect(target.querySelectorAll('svg rect').length).toBeGreaterThan(0)
    await click('方案审核')
    await click('查看完整方案')
    await vi.waitFor(()=>expect(target.textContent).toContain('已将文件交给工作台。请在对应页面查看。'))
    expect(nativeChunk).toHaveBeenCalledWith('review1',0)
    expect(approve).not.toHaveBeenCalled()
    await click('方案审核')
    await click('核对并打开系统确认窗口')
    expect(approve).toHaveBeenCalledWith('review1')
    await click('组件更新')
    await click('查看更新内容')
    expect(install).not.toHaveBeenCalled()
    await click('确认组件并打开系统确认窗口')
    expect(install).toHaveBeenCalledWith('plan','digest')
    expect(target.textContent).toContain('已取消安装')
  }finally{
    await act(async()=>root.unmount());target.remove();await dispose?.();logged.mockRestore();sampleRead.mockRestore();vi.unstubAllGlobals()
  }
})
