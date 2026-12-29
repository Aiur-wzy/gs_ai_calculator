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
  const fixture=resolve(process.cwd(),'../tests/fixtures/dsh_plugin/two-noblesse-7.3.52.plan.json')
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('crypto',webcrypto)
  vi.stubGlobal('Blob', StreamBlob)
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
  const actual={runtime:{state:'ready',worker_version:'1.0.8',database_version:'db-7.3.52-r1',workbench:{features:['calculate-native-v1',
    'calculate-native-bytes-v1','read-reviewed-result-v1']}},updates:{state:'available',components:[]}}
  const install=vi.fn(()=>success({started:false,reason:'confirmation_declined'}))
  const source=readFileSync(fixture)
  const digest=createHash('sha256').update(source).digest('hex')
  const card={ticket:'review1',session:'对话一',title:'双宗室',targetId:'noblesse',kind:'native',state:'pending',accepted:true,revision:1,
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
    const button=(text:string)=>Array.from(target.querySelectorAll('button')).find(b=>b.textContent===text&&!b.closest('[hidden]'))
    const click=async(text:string)=>{
      const current=button(text)
      expect(current?.disabled,'enabled button: '+text).toBe(false)
      await act(async()=>current!.click())
    }
    const context=()=>target.querySelector('.gs-context')?.textContent
    // Decompression and digest verification both finish outside the click.
    // Flush each update through React until the requested document is visible.
    const waitForContext=async(expected:RegExp)=>{
      const deadline=Date.now()+3000
      while(!expected.test(context()??'')&&Date.now()<deadline){
        await act(async()=>{await new Promise<void>(resolve=>setTimeout(resolve,10))})
      }
      expect(context()).toMatch(expected)
    }
    await click('快速看轴')
    await click('查看内置计算示例')
    await waitForContext(/内置示例.*历史计算结果/)
    expect(target.querySelector('.gs-sample-note')?.textContent).toContain(actual.runtime.database_version)
    expect(target.querySelector('.gs-sample-note')?.textContent).not.toContain('仅供查看')
    expect(target.querySelector('.gs-summary')?.textContent).toContain('384.75')
    await click('查看示例输入')
    expect(context()).toMatch(/内置示例.*原生方案输入/)
    expect(button('计算当前方案')?.disabled).toBe(false)
    const file=target.querySelector('input[type=file]')!
    Object.defineProperty(file,'files',{value:[{size:source.length,arrayBuffer:async()=>Uint8Array.from(source).buffer}]})
    await act(async()=>file.dispatchEvent(new Event('change',{bubbles:true})))
    expect(context()).toMatch(/本地文件.*原生方案输入/)
    expect(target.querySelectorAll('svg rect').length).toBeGreaterThan(0)
    await click('方案审核')
    expect(target.querySelector('[data-ticket="review1"]')?.textContent).toContain('待审核')
    await click('查看完整方案')
    await waitForContext(/审核列表.*原生方案输入/)
    expect(nativeChunk).toHaveBeenCalledWith('review1',0)
    expect(approve).not.toHaveBeenCalled()
    await click('方案审核')
    await click('确认保存方案…')
    expect(approve).toHaveBeenCalledWith('review1')
    expect(approve).toHaveBeenCalledOnce()
    expect(target.querySelector('[data-region="review"]')?.textContent).toContain('已取消确认。本次没有保存')
    expect(target.querySelector('[data-ticket="review1"]')?.textContent).toContain('待审核')
    await click('组件更新')
    expect(target.querySelector('[data-region="updates"]')?.textContent).toContain('计算引擎已连接 · 1.0.8')
    await click('查看更新内容')
    expect(install).not.toHaveBeenCalled()
    await click('确认组件并打开系统确认窗口')
    expect(install).toHaveBeenCalledOnce()
    expect(install).toHaveBeenCalledWith('plan','digest')
    expect(target.querySelector('[data-region="updates"]')?.textContent).toContain('已取消安装')
  }finally{
    await act(async()=>root.unmount());target.remove();await dispose?.();logged.mockRestore();vi.unstubAllGlobals()
  }
})
