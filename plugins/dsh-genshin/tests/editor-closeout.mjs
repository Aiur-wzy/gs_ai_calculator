import assert from 'node:assert/strict'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {encodeBytes} from '../client-src/editor-wire.mjs'

export async function exerciseCloseout({page,mount,send,selected,native,dir,readFile,check}){
  let frame=await mount()
  const bytes=await readFile(native)
  const input=JSON.parse(bytes)
  const outcomes={}
  const run=caseName=>!process.argv.some(a=>a.startsWith('--closeout-case=')) ||
    process.argv.includes('--closeout-case='+caseName)
  const wait=(predicate,arg)=>frame.waitForFunction(predicate,arg,{timeout:20000})
  const openInput=async()=>{
    await page.evaluate(()=>events.length=0)
    await send('import',encodeBytes(bytes))
    await page.waitForFunction(()=>events.some(e=>e.event==='imported'),null,{timeout:25000})
  }
  const path=selected('native',run('rotation')?'open':'save')
  const prompts=[]
  page.on('dialog',async dialog=>{
    if(dialog.type()==='prompt'){
      prompts.push(dialog.message())
      // A typed path is not an authorization from the file selector.
      await dialog.accept(path)
    }else await dialog.accept()
  })
  try{
    if(run('rotation')){
      await openInput()
      const rotation=structuredClone(input.rotation_model)
      const first=rotation.actions[0]
      first.occupation_end=0.11
      await writeFile(path,JSON.stringify(rotation),{flag:'wx'})
      await frame.evaluate(()=>WS.invoke('checks'))
      const tools=frame.locator('.rc-toolbar-more')
      await tools.getByText('更多',{exact:true}).click()
      await tools.getByRole('button',{name:'导入动作模型'}).click()
      await wait(end=>PL.state.plan.rotation_model.actions[0].occupation_end===end,first.occupation_end)
      assert.deepEqual(await frame.evaluate(()=>JSON.stringify(PL.state.plan.manual_template.hits)),
        JSON.stringify(input.manual_template.hits))
      assert.equal(await readFile(path,'utf8'),JSON.stringify(rotation))
      outcomes.importedRotation=true
    }
    if(run('handoff')||run('restore')){
      if(run('rotation'))await page.reload()
      if(run('rotation'))frame=await mount()
      if(!run('rotation'))await openInput()
      const actor=input.manual_template.characters[0].id
      const draftAtk=await frame.evaluate(async id=>{
        if(!await PL.begin(id))throw Error('未打开配装')
        const character=PL.state.draft.manual_template.characters.find(c=>c.id===id)
        character.stats.atk+=100
        PL.touch()
        return character.stats.atk
      },actor)
      if(run('handoff')){
        const saved=await frame.evaluate(()=>EQ.saveAgentCopy())
        assert.equal(saved,true)
        const copy=JSON.parse(await readFile(selected('native','save'),'utf8'))
        assert.equal(copy.manual_template.characters[0].stats.atk,draftAtk)
        assert.equal(await frame.evaluate(()=>PL.draftChanged()),true)
        assert.deepEqual(await readFile(native),bytes)
        outcomes.gearCopy=true
      }
      if(run('restore')){
        await page.evaluate(()=>events.length=0)
        await send('save')
        await page.waitForFunction(()=>events.some(e=>e.event==='saved'))
        await page.reload()
        frame=await mount()
        assert.equal(await frame.evaluate(()=>PL.draftChanged()),true)
        assert.equal(await frame.evaluate(()=>PL.state.draft.manual_template.characters[0].stats.atk),draftAtk)
        assert.equal(await frame.evaluate(()=>WS.invoke('equipment')),true)
        await wait(()=>EQ.showing&&!!EQ.characterId)
        assert.equal(await frame.evaluate(()=>PL.apply()),true)
        assert.equal(await frame.evaluate(()=>PL.state.plan.manual_template.characters[0].stats.atk),draftAtk)
        await wait(()=>RS.isCurrent())
        assert.equal(await frame.evaluate(()=>PL.draftChanged()),false)
        assert.deepEqual(await readFile(native),bytes)
        outcomes.resumedGear=true
      }
    }
    assert.deepEqual(prompts,[])
    await check()
    await writeFile(join(dir,'closeout.json'),JSON.stringify(outcomes,null,2))
  }catch(error){
    await writeFile(join(dir,'closeout-failed.json'),JSON.stringify({
      outcomes,prompts,
      problem:String(error),details:await frame.evaluate(()=>({
        notice:document.querySelector('#workspace-notice-list')?.innerText.slice(-550),
        page:WS.tab(),hasDraft:PL.draftChanged(),baseBound:!!PL.state.draftBase,
        activeDialog:window.AppDialogKernel?.getActive()?.innerText?.slice(0,250)
      })).catch(()=>null)
    },null,2))
    throw error
  }
}
