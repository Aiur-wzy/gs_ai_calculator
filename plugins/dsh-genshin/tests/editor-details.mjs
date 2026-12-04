// Optional integration exercise for the shared editor. Uses a fresh test scope.
// Select records through the same controls a person sees. Never change the DB.
import assert from 'node:assert/strict'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'

export async function exerciseDetails(frame,send,native,dir,calls){
  const start=calls.length
  const findings={}
  const save=async()=>writeFile(join(dir,'details.json'),JSON.stringify({findings,calls:calls.slice(start)},null,2))
  const wait=async(predicate,arg)=>frame.waitForFunction(predicate,arg,{timeout:12000})
  const loc=s=>frame.locator(s)
  const click=async item=>item.click({timeout:4600})
  const tab=name=>click(loc('.tab[data-tab="'+name+'"]'))
  const text=()=>loc('#data-detail').innerText()
  const category=kind=>loc('#data-category').selectOption(kind,{timeout:4500})
  const detailButton=label=>loc('#data-detail').getByRole('button',{name:label}).first()
  try{
    await send('import',native)
    await wait(()=>PL.state.plan?.kind==='genshin-plan')
    await tab('data')
    await category('character')
    await frame.evaluate(()=>DV.openCharacter(10000002))
    await wait(()=>document.querySelector('#data-detail')?.innerText.includes('神里绫华'))
    assert.match(await text(),/面板/)
    assert.match(await text(),/固有天赋/)
    findings.character=10000002
    assert.equal(await frame.evaluate(()=>WS.invoke('annotations')),true)
    await wait(()=>DV.state.annManager&&document.querySelector('#annotation-panel')?.innerText.length>0)
    findings.annotationList=true
    for(const [kind,key] of [['set','artifact_set'],['artifact','artifact'],['weapon','weapon']]){
      const before=calls.length
      await category(kind)
      const method={weapon:'list_weapons',artifact:'list_artifacts',set:'list_artifact_sets'}[kind]
      for(let i=0;i<150&&!calls.slice(before).some(c=>c.method===method&&c.code===0);i++)
        await new Promise(resolve=>setTimeout(resolve,50))
      assert.ok(calls.slice(before).some(c=>c.method===method&&c.code===0),kind+' catalogue')
      const first=loc('#data-list [data-equipment-id]').first()
      const id=Number(await first.getAttribute('data-equipment-id',{timeout:5000}))
      await click(first)
      await wait(([key,id])=>ED.detail?.[key]?.id===id&&ED.sameVersion(ED.detail.data_version),[key,id])
      assert.ok((await text()).includes('#'+id))
      const source=loc('#data-detail summary').filter({hasText:'完整来源'}).first()
      await click(source)
      assert.ok(await source.evaluate(el=>el.parentElement.open&&el.parentElement.innerText.trim().length>4))
      await click(detailButton('管理追加机制'))
      await wait(id=>DV.state.annTarget?.target_id===id&&document.querySelector('#annotation-panel')?.innerText.length>0,id)
      findings[kind]={id,source:true,annotationTarget:id}
      await save()
    }
    const versions=await frame.evaluate(()=>({
      file:PL.state.plan.equipment_inputs.a.data_version,live:ED.detail.data_version
    }))
    assert.deepEqual(versions.file,versions.live)
    findings.versionOrderDiffers=JSON.stringify(versions.file)!==JSON.stringify(versions.live)
    await tab('rotation')
    assert.equal(await frame.evaluate(()=>WS.invoke('equipment')),true)
    await wait(()=>EQ.showing&&EQ.loading.size===0&&document.querySelector('#equipment-editor button'))
    // The current equipment panel has its own search drawer. Changing an
    // item must prompt for a panel review without silently applying the draft.
    const before=await frame.evaluate(()=>JSON.stringify(PL.state.plan))
    await click(loc('#equipment-editor').getByRole('button',{name:'选择或更换武器'}))
    await click(loc('.ew-search-item:visible').nth(1))
    await wait(()=>!!EQ.input()?.weapon?.weapon_id||/当前方案与装备资料版本不同|此武器类型不适用|装备资料读取失败/.test(document.querySelector('#equipment-editor').innerText))
    assert.ok(await frame.evaluate(()=>EQ.input()?.weapon?.weapon_id),'drawer failed to apply to draft')
    const chosen=await frame.evaluate(()=>EQ.input().weapon.weapon_id)
    assert.ok(await frame.evaluate(()=>EQ.workbench.validate().some(s=>s.includes('核对'))))
    assert.equal(await frame.evaluate(()=>JSON.stringify(PL.state.plan)),before)
    findings.drawerWeapon=chosen
    // Independent path from the general catalogue back into the active draft.
    await tab('data')
    await category('weapon')
    const weapon=loc('#data-list [data-equipment-id]').first()
    const id=Number(await weapon.getAttribute('data-equipment-id',{timeout:5000}))
    assert.notEqual(id,chosen)
    await click(weapon)
    await wait(id=>ED.detail?.weapon?.id===id,id)
    await click(detailButton('选入当前方案'))
    await wait(id=>EQ.input()?.weapon?.weapon_id===id,id)
    await tab('rotation')
    assert.ok(await loc('#equipment-editor').isVisible())
    assert.equal(await frame.evaluate(()=>EQ.workbench.draft().weapon.weapon_id),id)
    assert.equal(await frame.evaluate(()=>JSON.stringify(PL.state.plan)),before)
    findings.pickedWeapon=id
    findings.draftOnly=true
    findings.passed=true
  }catch(error){
    console.error('Detail step',Object.keys(findings),await frame.evaluate(()=>({
      feedback:document.querySelector('#equipment-editor')?.innerText.split('\n').filter(x=>/版本|不适用|需要|失败|更新草稿|核对|读取/.test(x)).slice(-10),version:EQ.input()?.data_version,chosen:EQ.workbench?.draft()?.weapon?.weapon_id,picking:EQ.picking,category:ED.category,shown:EQ.showing,errors:EQ.error,tab:document.querySelector('.tab.active')?.dataset.tab,
      detail:document.querySelector('#data-detail')?.innerText.slice(0,90),
      dialogs:[...document.querySelectorAll('dialog[open]')].map(d=>d.innerText.slice(0,90)),
      equipment:[...document.querySelectorAll('#equipment-editor button')].slice(0,8).map(b=>b.textContent)
    })))
    throw error
  }finally{await save()}
}
