import assert from 'node:assert/strict'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'

// Exercise the same command registry that drives menus and keyboard shortcuts.
// Record availability separately from actually invoking a command.
export function menuAudit(frame,page,dir,calls=[]) {
  const snapshots={}, ran=[], verified={}
  const save=()=>writeFile(join(dir,'menu.json'),JSON.stringify({snapshots,ran,verified},null,2))
  const snapshot=async name=>{
    const result=await frame.evaluate(()=>WS.registerCommands().list(WS.commandContext(),{includeHidden:true})
      .map(x=>({id:x.id,label:x.label,enabled:x.enabled,hidden:x.hidden,reason:x.disabledReason,shortcut:x.shortcut})))
    assert.equal(new Set(result.map(r=>r.id)).size,41)
    snapshots[name]=result
    await save()
  }
  const invoke=async id=>{
    assert.equal(await frame.evaluate(id=>WS.invoke(id),id),true,id)
    ran.push(id)
    await save()
  }
  const completed=async(id,method)=>{
    const next=calls.length
    await invoke(id)
    for(let i=0;i<300;i++){
      const reply=calls.slice(next).find(x=>x.method===method)
      if(reply){assert.equal(reply.code,0,id);return}
      await new Promise(resolve=>setTimeout(resolve,50))
    }
    throw Error(id+' did not complete '+method+': '+JSON.stringify(calls.slice(next))+
      ' '+await frame.locator('dialog[open]').allInnerTexts())
  }
  async function board(){
    await snapshot('blank-board')
    for(const id of ['view-data','view-rotation','view-result','view-whiteboard']){
      await invoke(id)
      await frame.locator('#tab-'+id.slice(5)+'.active').waitFor({timeout:4000})
    }
    await invoke('agent-complete')
    await page.waitForFunction(()=>events.some(x=>x.event==='assistant'),null,{timeout:3000})
    for (const id of ['agent-chat','view-agent']) {
      const count=await page.evaluate(()=>events.filter(x=>x.event==='assistant').length)
      await invoke(id)
      await page.waitForFunction(n=>events.filter(x=>x.event==='assistant').length>n,count,{timeout:3000})
    }
    await invoke('view-whiteboard')
    await invoke('help')
    await frame.locator('dialog[open] .workspace-help-list').waitFor({timeout:4000})
    await page.keyboard.press('Escape')
    await frame.locator('dialog[open] .workspace-help-list').waitFor({state:'hidden',timeout:4000})
    const click=async (root,re)=>root.getByRole('button',{name:re}).first().click({timeout:3500})
    await click(frame.locator('#tab-whiteboard'),/添加角色/)
    const dialog=frame.locator('dialog[open]').last()
    const search=dialog.locator('input').first()
    await search.fill('神里绫华',{timeout:3500})
    await search.press('Enter')
    await click(dialog,/神里绫华/)
    await frame.waitForFunction(()=>WB.state.board.team.length===1,null,{timeout:6000})
    assert.equal(await frame.evaluate(()=>WB.state.board.team[0].db_character_id),10000002)
    await invoke('add-action')
    await click(frame.locator('#tab-whiteboard'),/^元素战技$/)
    await frame.waitForFunction(()=>WB.state.board.actions.length===1,null,{timeout:4000})
    const change=async(label,value)=>{
      const input=frame.locator('#tab-whiteboard input').filter({visible:true})
      const i=await input.evaluateAll((xs,name)=>xs.findIndex(x=>x.parentElement.innerText.includes(name)),label)
      assert.ok(i>=0,label)
      await input.nth(i).fill(String(value))
      await input.nth(i).press('Tab')
    }
    await change('释放时点 / 秒',1.25)
    const first=()=>frame.evaluate(()=>WB.state.board.actions[0])
    assert.equal((await first()).start,1.25)
    const rect=frame.locator('#tab-whiteboard g.wb-action rect').first()
    await rect.hover({timeout:5000})
    const area=await rect.boundingBox()
    await page.mouse.move(area.x+7,area.y+area.height/2)
    await page.mouse.down()
    await page.mouse.move(area.x+65,area.y+area.height/2,{steps:8})
    await page.mouse.up()
    const moved=await first()
    assert.ok(moved.start>1.25,'drag must move the action')
    await change('轴长 / 秒',1)
    assert.ok(await frame.evaluate(()=>WB.state.board.duration>1))
    assert.deepEqual(await first(),moved)
    await frame.evaluate(()=>{
      const run=id=>{
        const item=WB.actionMenuItems(WB.state.selectedAction).find(x=>x.id===id)
        if(!item || item.enabled===false) throw Error('Unavailable '+id)
        item.run()
      }
      run('duplicate-action')
      run('move-action-earlier')
      run('move-action-later')
      run('remove-action')
    })
    assert.equal(await frame.evaluate(()=>WB.state.board.actions.length),1)
    assert.deepEqual(await first(),moved)
    await completed('validate-board','whiteboard_validate')
    await invoke('handoff')
    await click(dialog,/生成交接文件/)
    await frame.waitForFunction(()=>document.querySelector('dialog[open]')?.innerText.includes('Agent 完成后'),null,{timeout:6000})
    await click(dialog,/返回白板/)
    verified.handoff='wrote'
    const before=await frame.evaluate(()=>JSON.stringify(WB.state.board))
    const cursor=calls.length
    await invoke('return')
    for(let i=0;i<120&&!calls.slice(cursor).some(c=>c.method==='whiteboard_read_result');i++)
      await new Promise(resolve=>setTimeout(resolve,100))
    assert.ok(calls.slice(cursor).some(c=>c.method==='whiteboard_read_result'&&c.code===1))
    assert.equal(await frame.evaluate(()=>JSON.stringify(WB.state.board)),before)
    verified.return='unrelated report refused'
    if(await dialog.count())await page.keyboard.press('Escape')
    await writeFile(join(dir,'board-edit.json'),JSON.stringify({actor:10000002,precise:1.25,dragged:moved.start,
      rejectedShortening:true,duplicateMoveRemove:true,assistantNavigation:true}))
    await snapshot('incomplete-board')
  }
  async function model(){
    await snapshot('native')
    for(const id of ['axis-actions','axis-effects','axis-damage','axis-actions','team','details','team','details','reset-layout'])await invoke(id)
  }
  async function report(){
    await snapshot('calculated')
    await invoke('view-data')
    await snapshot('catalog')
    await invoke('data-search')
    await invoke('annotations')
    await frame.locator('#annotation-panel').waitFor({timeout:3000})
    await invoke('check-updates')
    await frame.waitForFunction(()=>document.querySelector('#db-update-status')?.textContent.includes('组件更新'),null,{timeout:3000})
    await invoke('view-result')
  }
  async function extra(fresh){
    // Fresh scopes exercise real discard/copy rules without mutating the
    // earlier handoff, the user's documents or a restored approval.
    page.on('dialog',async d=>{
      if(/手工数值副本/.test(d.message()))await d.accept()
      else {console.log('unexpected fixture prompt',d.message().slice(0,120));await d.dismiss()}
    })
    frame=await fresh('new-plan')
    await completed('new-plan','new_plan')
    await frame.waitForFunction(()=>PL.state.plan?.kind==='genshin-plan',null,{timeout:4000})
    verified['new-plan']=true
    frame=await fresh('new-template')
    await completed('new-template','new_template')
    await frame.waitForFunction(()=>!PL.state.plan&&!!RT.tpl(),null,{timeout:4000})
    verified['new-template']=true
    frame=await fresh('reopen-board')
    await invoke('view-whiteboard')
    await invoke('open')
    await frame.waitForFunction(()=>WB.state.board?.team[0]?.db_character_id===10000002&&WB.state.board.actions.length===1,null,{timeout:6000})
    verified['reopen-board']=true
    frame=await fresh('reopen')
    await invoke('view-rotation')
    await invoke('open')
    await frame.waitForFunction(()=>PL.state.plan?.kind==='genshin-plan',null,{timeout:6000})
    verified.open=true
    await invoke('checks')
    assert.ok(await frame.evaluate(()=>RC.shown))
    await invoke('mechanics')
    assert.ok(await frame.evaluate(()=>MC.shown&&!RC.shown))
    await invoke('mechanics')
    await invoke('equipment')
    await frame.waitForFunction(()=>EQ.showing,null,{timeout:3000})
    verified.inspection=true
    frame=await fresh('manual')
    await invoke('view-rotation')
    await invoke('open')
    await frame.waitForFunction(()=>PL.state.plan?.kind==='genshin-plan',null,{timeout:6000})
    await invoke('manual-copy')
    await frame.waitForFunction(()=>!PL.state.plan&&RT.tpl()?.meta?.name?.includes('手工数值副本'),null,{timeout:30000})
    verified['manual-copy']=true
    for(const [id,key] of [['add-hit','hits'],['add-buff','buffs'],['add-switch','switches']]){
      const before=await frame.evaluate(k=>RT.tpl()[k]?.length||0,key)
      await invoke(id)
      assert.equal(await frame.evaluate(k=>RT.tpl()[k].length,key),before+1)
      verified[id]=true
    }
    await save()
  }
  return {snapshot,board,model,report,invoke,completed,extra,mounted(next){frame=next}}
}
