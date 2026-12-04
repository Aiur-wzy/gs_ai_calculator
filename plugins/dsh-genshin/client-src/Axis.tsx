import React, {useLayoutEffect, useRef, useState} from 'react'
import {bindAxis} from './axis-surface'
import {PAGE_SIZE, type PlanView} from './plan'
import type {ViewName} from '../../../frontend/src/business/timeline/context'

const seconds = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 3})
const labels = {actions: '动作', effects: '效果', damage: '伤害'}

export function Axis({plan, initialMode = 'actions', services}: {plan: PlanView; initialMode?: ViewName; services?: object}) {
  const root = useRef<HTMLElement>(null)
  const [{mode,events}, setRows] = useState<{mode:ViewName;events:PlanView['views'][ViewName]['events']}>({mode:initialMode, events:[]})
  const [page, setPage] = useState(0)
  const [showTable, setShowTable] = useState(false)
  useLayoutEffect(() => {
    if (!root.current) return
    let lastMode:ViewName | undefined
    let last:typeof events = []
    return bindAxis(root.current, plan, (next, rows) => {
      if (next === lastMode && rows.length === last.length && rows.every((item,i) => item === last[i])) return
      lastMode = next
      last = rows
      setRows({mode:next,events:rows})
      setPage(0)
    }, initialMode, services)
  }, [plan, initialMode, services])
  const pages = Math.ceil(events.length / PAGE_SIZE)
  return <section className="genshin-axis" ref={root} aria-label="时间轴">
    <header className="gs-axis-bar">
      <nav id="timeline-modes" aria-label="排轴视图"/>
      <div className="gs-zoom" aria-label="时间轴缩放">
        <button type="button" id="timeline-zoom-out" aria-label="缩小时间轴">−</button>
        <output id="timeline-scale" aria-label="缩放比例">100%</output>
        <button type="button" id="timeline-zoom-in" aria-label="放大时间轴">＋</button>
        <button type="button" id="timeline-fit">适应全轴</button>
      </div>
    </header>
    <div id="timeline-filters" className="timeline-filters"/>
    <div className="gs-inspection">
      <div className="tl-axis-shell">
        <div className="tl-label-pane"><svg aria-label="时间轴来源与角色"/></div>
        <div id="timeline-wrap" tabIndex={0} role="region" aria-label="时间刻度与事件，左右滚动查看">
          <svg id="timeline" role="group" aria-label="排轴事件"/>
        </div>
      </div>
      <section className="genshin-axis-detail" aria-label="所选时间轴事件" hidden>
        <button id="axis-close-detail" aria-label="关闭事件详情" type="button">关闭</button>
        <div id="timeline-detail" className="timeline-detail"/>
      </section>
    </div>
    <footer className="gs-axis-footer"><span id="timeline-stats"/>
      <details><summary>操作与说明</summary>
        <p>点角色、区间或命中可查看详情。密集标记按时间聚合，点开可逐条查看。按住 Ctrl 滚动缩放，Shift 滚动平移。</p>
        <div id="timeline-note"/></details>
    </footer>
    <details className="gs-records" onToggle={e => setShowTable(e.currentTarget.open)}>
      <summary>{labels[mode]}记录明细（{events.length}）</summary>
      {showTable && !events.length && <p>当前筛选下没有记录。</p>}
      {showTable && events.length > 0 && <><table><thead><tr><th>时间（秒）</th><th>角色</th><th>事件</th></tr></thead>
        <tbody>{events.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row, i) => <tr key={i}>
          <td>{seconds.format(row.start)}{typeof row.end === 'number' && row.end > row.start ? ' – ' + seconds.format(row.end) : ''}</td>
          <td>{plan.characters.get(row.character) || row.character || '全队'}</td><td>{row.label}</td></tr>)}</tbody></table>
        {pages > 1 && <nav aria-label="记录分页"><button disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
          <span>{page + 1} / {pages}</span><button disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button></nav>}
      </>}
    </details>
  </section>
}
