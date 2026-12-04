import {buildTimelineProjection} from '../../../frontend/src/business/timeline/index'
import {projectWhiteboardActions} from '../../../frontend/src/business/whiteboard/projection'
import {actionNames} from '../../../frontend/src/business/timeline/shared'
import type {TimelineViews, TimelineInput} from '../../../frontend/src/business/timeline/context'

export const PAGE_SIZE = 60
export const FILE_LIMIT_BYTES = 96 * 1024 * 1024

export interface PlanView {
  title: string
  kind: string
  calculated: boolean
  duration: number
  characters: Map<string, string>
  views: TimelineViews
  projection: ReturnType<typeof buildTimelineProjection>
  actionTypes: Map<string, string>
  summary: {total_damage?: number; dps?: number} | null
}

export function readPlanDocument(document: any, describeEffect?: TimelineInput['describeEffect']): PlanView {
  if (!document || typeof document !== 'object') throw new Error('请选择白板、原生方案或计算结果包。')
  if (document.kind === 'genshin-whiteboard' && Array.isArray(document.team) && Array.isArray(document.actions)) {
    const {lanes, events} = projectWhiteboardActions(document, action => action.label || actionNames[action.action_type_id] || action.action_type_id)
    const duration = events.reduce((last: number, event: any) => Math.max(last, event.start, event.action.occupation_end || 0), 0)
    const views: TimelineViews = {
      actions: {notes: [], events: events.map((event: any) => ({...event, kind: 'action', end: event.action.occupation_end,
        sourceKey: event.character, sourceLabel: event.label, detail: event.action}))},
      effects: {events: [], notes: ['白板输入不含已计算的增益。']},
      damage: {events: [], notes: ['白板输入不含已计算的伤害。']},
    }
    return {title: document.title || document.name || document.board_id, calculated: false, kind: '白板', duration,
      characters: new Map(lanes.map((lane: any) => [lane.id, lane.label])), views, actionTypes: new Map(), summary: null,
      projection: {duration, characters: lanes, views, reportWindow: null, explanationDocument: null, explanationFingerprint: null}}
  }
  const historical = document.kind === 'historical_calculation_snapshot'
  const saved = historical ? document.calculated : null
  if (historical && !Array.isArray(saved?.result?.hits)) throw new Error('计算包缺少命中记录。')
  const plan = historical ? saved.plan : document
  if (plan?.kind !== 'genshin-plan' || !plan.manual_template) throw new Error('文件中缺少原生方案。')
  const projection = buildTimelineProjection({describeEffect, template: plan.manual_template, plan, result: saved?.result, current: historical,
    executionModel: saved?.report?.mechanics_model,
    executionTemplate: saved?.report?.mechanics_input_template || (saved && plan.resolved_template)})
  // This surface inspects a file. The projector creates new events; omit editor controls while
  // preserving per-recipient identities for the inspector's exact effect-to-hit navigation.
  for (const view of Object.values(projection.views)) for (const event of view.events) delete event.edit
  const rotation = saved?.result?.rotation_check?.resolved_rotation_model || plan.rotation_model
  return {title: plan.manual_template.meta?.name || plan.manual_template.name || plan.plan_id,
    kind: historical ? '历史计算结果' : '原生方案输入', calculated: historical, duration: projection.duration,
    characters: new Map(projection.characters.map((row: any) => [row.id, row.label || row.name || row.id])),
    views: projection.views, projection, summary: saved?.result?.summary || null,
    actionTypes: new Map((rotation?.abilities || []).map((row: any) => [row.id, row.action_type_id]))}
}
