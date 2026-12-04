import {describe,expect,it} from 'vitest'
import {readPlanDocument} from '../../../../plugins/dsh-genshin/client-src/plan'
import plan from '../../../../plugins/dsh-genshin/client-src/sample/two-noblesse.plan.json'

describe('官方插件的用户文件预览',()=>{
  it('uses the shared action projection and marks a native file as input',()=>{
    const result=readPlanDocument(plan)
    expect(result.calculated).toBe(false)
    expect(result.views.actions.events.map((row:{detail:any})=>row.detail.action_id)).toEqual(plan.rotation_model.actions.map((a:any)=>a.id))
  })
  it('distinguishes an incomplete calculation package from a plan',()=>{
    expect(()=>readPlanDocument({kind:'historical_calculation_snapshot',calculated:{plan}})).toThrow('计算包缺少命中记录')
    expect(()=>readPlanDocument({kind:'unknown'})).toThrow('缺少原生方案')
  })
})
