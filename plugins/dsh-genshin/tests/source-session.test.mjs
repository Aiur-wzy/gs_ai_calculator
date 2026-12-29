import assert from 'node:assert/strict'
import test from 'node:test'
import {openSourceSession} from '../client-src/source-session.mjs'

const store=value=>({getSnapshot:()=>value})
function example(){
  const opened=[]
  const list={phase:'ready',ids:['A','B'],byId:{A:{id:'A'},B:{id:'B'}}}
  const spaces={phase:'ready',archivedSessionIds:[]}
  const layout={activePanelId:'genshin-workbench'}
  const api={sessions:{list:store(list),retainInfo:id=>store({retainedBy:{mainView:opened.at(-1)===id?1:0}})},
    workspaces:{list:store(spaces)},layout:{panelInfo:store(layout)},
    uiWorkspace:{openSession(id){opened.push(id);layout.activePanelId=null}}}
  return {api,list,spaces,opened}
}
test('review returns only to its source main chat',()=>{
  const {api,opened}=example()
  assert.equal(openSourceSession(api,'B'),true)
  assert.deepEqual(opened,['B'])
})
test('cannot pick another chat when the source is gone, archived, non-primary or unverified',()=>{
  const {api,list,spaces,opened}=example()
  assert.equal(openSourceSession(undefined,'A'),false)
  for(const id of ['missing','document:AAA','__proto__','constructor'])assert.equal(openSourceSession(api,id),false)
  for(const origin of ['side','subagent']){
    list.byId.A.origin=origin
    assert.equal(openSourceSession(api,'A'),false)
  }
  delete list.byId.A.origin
  spaces.archivedSessionIds=['A']
  assert.equal(openSourceSession(api,'A'),false)
  spaces.archivedSessionIds=[]
  list.phase='loading'
  assert.equal(openSourceSession(api,'A'),false)
  assert.deepEqual(opened,[])
  list.phase='ready'
  api.uiWorkspace.openSession=()=>{}
  assert.equal(openSourceSession(api,'A'),false)
  api.uiWorkspace.openSession=()=>{throw Error('unavailable')}
  assert.equal(openSourceSession(api,'A'),false)
})
