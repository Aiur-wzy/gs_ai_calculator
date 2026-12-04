import React from 'react'

const number = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2})
const percent = new Intl.NumberFormat('zh-CN', {style: 'percent', maximumFractionDigits: 2})
const stats = [
  ['atk', '攻击', number], ['hp', '生命', number], ['def', '防御', number],
  ['em', '元素精通', number], ['crit_rate', '暴击率', percent],
  ['crit_dmg', '暴击伤害', percent], ['energy_recharge', '充能效率', percent],
] as const

function label(item:any, key:string, fallback:string) {
  if (typeof item?.display_name === 'string' && item.display_name) return item.display_name
  if (typeof item?.name === 'string' && item.name) return item.name
  return typeof item?.[key] === 'number' ? fallback + ' #' + item[key] : ''
}

export function TeamPanel({document}: {document:any}) {
  const snapshot = document?.kind === 'historical_calculation_snapshot' ? document.calculated : null
  const plan = snapshot?.plan ?? document
  const board = plan?.kind === 'genshin-whiteboard'
  const template = plan?.manual_template
  const team = board ? plan.team : template?.characters
  if (!Array.isArray(team) || !team.length) return null
  const assumptions = template?.meta?.assumptions
  return <details className="gs-team-panel"><summary>队伍与配装（{team.length}）</summary>
    <div className="gs-team-grid">{team.map((person:any, index:number) => {
      if (!person || typeof person !== 'object') return null
      const gear = board ? person : plan.equipment_inputs?.[person.id]
      const panel = board ? person.panel : person.stats
      const equipment = snapshot?.equipment_summary?.characters
      const resolved = Array.isArray(equipment) ? equipment.find(row=>row?.actor_id===person.id) : undefined
      const weapon = resolved?.weapon ?? gear?.weapon
      const weaponLabel = label(weapon, 'weapon_id', '武器')
      const rank = weapon?.refinement ?? weapon?.refinements?.[0]?.refinement
      const constellation = board ? person.constellation : gear?.progression?.constellation
      const configuredSets = resolved?.artifact_sets ?? gear?.artifact_sets
      const sets = Array.isArray(configuredSets) ? configuredSets : []
      const summary = [typeof person.level === 'number' && person.level+'级',
        typeof constellation === 'number' && constellation+'命', weaponLabel,
        typeof rank === 'number' && '精'+rank].filter(Boolean)
      return <article key={person.id ?? index}><h4>{person.name || person.id || '角色'}</h4>
        <p>{summary.join(' · ')}</p>
        {sets.length>0 && <p>{sets.map((s:any)=>[label(s,'set_id','套装'),typeof s?.count==='number'&&s.count+'件'].filter(Boolean).join(' ')).filter(Boolean).join(' ＋ ')}</p>}
        {panel && <dl aria-label="输入面板">{stats.filter(([key])=>Number.isFinite(panel[key])).map(([key,name,format])=>
          <React.Fragment key={key}><dt>{name}</dt><dd>{format.format(panel[key])}</dd></React.Fragment>)}</dl>}
        {typeof gear?.panel_provenance?.note==='string' && <p>{gear.panel_provenance.note}</p>}
      </article>
    })}</div>
    {Array.isArray(assumptions)&&assumptions.some((a:any)=>typeof a==='string') &&
      <details><summary>方案中的计算假设</summary><ul>{assumptions.filter((a:any)=>typeof a==='string')
        .map((note:string,i:number)=><li key={i}>{note}</li>)}</ul></details>}
  </details>
}
