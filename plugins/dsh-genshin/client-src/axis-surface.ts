import {createTimelineLayout} from '../../../frontend/src/business/timeline/layout'
import {createTimelineControls} from '../../../frontend/src/business/timeline/controls'
import {createTimelineSvg} from '../../../frontend/src/business/timeline/svg'
import {createTimelineDetail} from '../../../frontend/src/business/timeline/detail'
import {stateName, endReason} from '../../../frontend/src/business/timeline/index'
import {zoomScroll} from '../../../frontend/src/business/timeline/geometry'
import type {ViewName} from '../../../frontend/src/business/timeline/context'
import type {PlanView} from './plan'

/** The standalone App supplies an editor. The DSH host supplies a scoped, read-only viewport. */
export function bindAxis(root: HTMLElement, plan: PlanView, 
  onFilteredEvents: (mode: ViewName, events: PlanView['views'][ViewName]['events']) => void,
  initialMode: ViewName = 'actions', services: object = {}) {
  const find = <E extends Element = HTMLElement>(selector: string) => root.querySelector<E>(selector)!
  const timeline = find<SVGSVGElement>('#timeline')
  const plot = find('#timeline-wrap')
  const details = find('.genshin-axis-detail')
  const win = root.ownerDocument.defaultView!
  const abort = new AbortController()
  const {signal} = abort
  const view: Record<string, any> = {mode: initialMode, modeScroll: {}, kindVisibility: {}, projection: plan.projection,
    characterNames: plan.characters, actionTypes: plan.actionTypes, labelSvg: find<SVGSVGElement>('.tl-label-pane svg'),
    characterFilter: '', sourceFilter: '', effectFocus: 'all', damageFocus: 'damage', expandedRows: new Set<string>()}
  const ports = {view, document: root.ownerDocument, query: (s: string) => root.querySelector(s),
    events: {addEventListener: (type: string, listener: EventListener) => win.addEventListener(type, listener, {signal}),
      removeEventListener: (type: string, listener: EventListener) => win.removeEventListener(type, listener)} as Window,
    projection: {stateName, endReason}, editor: {tpl: () => plan, sel: () => null}, services}
  const controls = createTimelineControls(ports)
  const inspector = createTimelineDetail(ports)
  let zoom = 1
  let frame = 0
  const schedule = () => {
    if (frame || signal.aborted) return
    frame = win.requestAnimationFrame(() => {frame = 0; view.paintProjection()})
  }
  function closeDetails() {
    details.hidden = true
    view.detailSelection = null
    view.updateDetailSelection()
    schedule()
  }
  function renderViewport(_template: unknown, duration: number) {
    const width = Math.max(plot.clientWidth - 16, 64)
    view.duration = duration
    view.pixelsPerSecond = width * zoom / duration
    find('#timeline-scale').textContent = Math.round(zoom * 100) + '%'
    find<HTMLButtonElement>('#timeline-zoom-out').disabled = zoom <= 1
    find<HTMLButtonElement>('#timeline-zoom-in').disabled = zoom >= 32
    return Math.ceil(width * zoom + 16)
  }
  function setZoom(next: number, anchor = plot.clientWidth / 2) {
    const oldScale = view.pixelsPerSecond
    zoom = Math.min(32, Math.max(1, next))
    const width = renderViewport(plan, view.duration)
    timeline.setAttribute('width', String(width))
    plot.scrollLeft = zoomScroll(plot.scrollLeft, anchor, oldScale, view.pixelsPerSecond)
    view.paintProjection()
  }
  Object.assign(view, createTimelineLayout(ports), createTimelineSvg(ports), {
    onFilteredEvents,
    prepare: renderViewport,
    tickStep: (pixelsPerSecond: number) => {
      const minimum = 64 / pixelsPerSecond
      const unit = 10 ** Math.floor(Math.log10(minimum))
      return ([1, 2, 5, 10].find(step => step * unit >= minimum) ?? 10) * unit
    },
    updateOverlays: () => view.ruler?.setAttribute('transform', 'translate(0,' + plot.scrollTop + ')'),
    renderControls: (projected: unknown) => {
      controls.renderControls(projected)
      find('.tl-mode-permission').textContent = '只读查看'
    },
    changeMode: (mode: ViewName) => {
      if (mode === view.mode) return
      closeDetails()
      controls.changeMode(mode)
    },
    showDetail: (selection: unknown, back?: unknown, page?: number) => {
      details.hidden = false
      inspector.showDetail(selection, back, page)
      find('#timeline-detail').scrollTop = 0
      schedule()
    },
  })
  function closeAndFocus() {
    closeDetails()
    plot.focus({preventScroll: true})
  }
  find('#axis-close-detail').addEventListener('click', closeAndFocus, {signal})
  details.addEventListener('keydown', e => {if (e.key === 'Escape') closeAndFocus()}, {signal})
  find('#timeline-fit').addEventListener('click', () => setZoom(1), {signal})
  find('#timeline-zoom-out').addEventListener('click', () => setZoom(zoom / 1.5), {signal})
  find('#timeline-zoom-in').addEventListener('click', () => setZoom(zoom * 1.5), {signal})
  plot.addEventListener('scroll', schedule, {passive: true, signal})
  plot.addEventListener('wheel', e => {
    if (e.ctrlKey) {e.preventDefault(); setZoom(zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX - plot.getBoundingClientRect().left)}
    else if (e.shiftKey && e.deltaY) {e.preventDefault(); plot.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? plot.clientWidth : 1)}
  }, {passive: false, signal})
  plot.addEventListener('keydown', e => {
    if (e.altKey || e.metaKey || e.ctrlKey) return
    if (e.key === '+' || e.key === '=') setZoom(zoom * 1.5)
    else if (e.key === '-') setZoom(zoom / 1.5)
    else if (e.key === '0') setZoom(1)
    else return
    e.preventDefault()
  }, {signal})
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
  observer?.observe(plot)
  view.rebuildRows()
  view.paintProjection()
  return () => {
    abort.abort()
    observer?.disconnect()
    if (frame) win.cancelAnimationFrame(frame)
    view.filterBinding?.destroy()
  }
}
