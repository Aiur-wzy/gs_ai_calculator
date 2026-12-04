import {readFileSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {createHash} from 'node:crypto'
import {resolve} from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {readPlanDocument} from '../../../../plugins/dsh-genshin/client-src/plan'
import {bindAxis} from '../../../../plugins/dsh-genshin/client-src/axis-surface'

const archive = resolve(process.cwd(), '../plugins/dsh-genshin/client-src/sample/two-noblesse.calculated.json.gz')
const bytes = gunzipSync(readFileSync(archive))
const snapshot = JSON.parse(bytes.toString('utf8'))
const fixture = readPlanDocument(snapshot)
let dispose: (() => void) | undefined
afterEach(() => {dispose?.(); dispose = undefined; document.body.replaceChildren()})

function start() {
  document.body.innerHTML = `<section id="host"><nav id="timeline-modes"></nav><div id="timeline-filters"></div>
    <button id="timeline-zoom-out"></button><output id="timeline-scale"></output><button id="timeline-zoom-in"></button><button id="timeline-fit"></button>
    <div class="tl-axis-shell"><div class="tl-label-pane"><svg></svg></div><div id="timeline-wrap" tabindex="0"><svg id="timeline"></svg></div></div>
    <section class="genshin-axis-detail" hidden><button id="axis-close-detail"></button><div id="timeline-detail"></div></section>
    <span id="timeline-stats"></span><div id="timeline-note"></div></section>`
  const plot = document.querySelector('#timeline-wrap')!
  Object.defineProperties(plot, {clientWidth: {value: 960}, clientHeight: {value: 440}})
  const mode = vi.fn()
  dispose = bindAxis(document.querySelector('#host')!, fixture, mode)
  const go = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('#timeline-modes button')).find(b => b.textContent === name)!.click()
  const select = (el: Element) => el.dispatchEvent(new MouseEvent('click', {bubbles: true}))
  return {go, select, mode}
}

describe('DSH 排轴工作台与独立 App 视图', () => {
  it('keeps the record table on the exact chart selection, including character and calculation filters', () => {
    const {go,mode}=start()
    const selected=()=>mode.mock.calls.at(-1)![1]
    const count=()=>Number.parseInt(document.querySelector('#timeline-stats')!.textContent!)
    go('伤害轴')
    expect(selected()).toEqual(fixture.views.damage.events.filter(e=>e.kind==='damage'))
    expect(selected()).toHaveLength(count())
    const all=Array.from(document.querySelectorAll<HTMLButtonElement>('#timeline-filters button')).find(b=>b.textContent==='含计算记录')!
    all.click()
    expect(selected()).toHaveLength(count())
    expect(selected().some((e:any)=>e.kind==='calculation')).toBe(true)
    const filter=document.querySelector<HTMLSelectElement>('#timeline-filters select[aria-label="角色"]')!
    filter.value=selected()[0].character
    filter.dispatchEvent(new Event('change'))
    expect(selected()).toHaveLength(count())
    expect(selected().every((e:any)=>e.character===filter.value)).toBe(true)
    expect(count()).toBeGreaterThan(0)
  })
  it('ships the complete accepted snapshot for a reproducible example', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('2a05613ca485c765cc49d580e12475ddccb18e836e1bc829d025d15a7a66d7fe')
    expect(snapshot.calculated.completion.task_admission).toBe('accepted')
    expect(fixture.summary).toMatchObject({total_damage: 6156, dps: 384.75})
    expect(fixture.views.damage.events.filter(event => event.kind === 'damage')).toHaveLength(6)
    expect(fixture.actionTypes.size).toBe(4)
  })
  it('starts with action lanes, keeps the viewport at the selected zoom and opens calculated formulas', () => {
    const {go, select, mode} = start()
    expect(document.querySelector('#timeline-stats')!.textContent).toContain('2 条泳道')
    expect(document.querySelectorAll('.tl-action-caption').length).toBeGreaterThan(0)
    expect(document.querySelector('.tl-mode-permission')!.textContent).toBe('只读查看')
    document.querySelector<HTMLButtonElement>('#timeline-zoom-in')!.click()
    expect(document.querySelector('#timeline-scale')!.textContent).toBe('150%')
    go('伤害轴')
    expect(mode).toHaveBeenLastCalledWith('damage',expect.any(Array))
    const marks = document.querySelectorAll('#timeline .tl-view-event')
    select(marks[marks.length - 1])
    const details = document.querySelector<HTMLElement>('.genshin-axis-detail')!
    expect(details.hidden).toBe(false)
    expect(details.textContent).toContain('本段面板与倍率组成')
    expect(details.textContent).toContain('基础区、公式与各乘区')
    expect(details.textContent).not.toContain('编辑此事件')
    go('效果轴')
    expect(details.hidden).toBe(true)
    expect(document.querySelectorAll('#timeline [data-event-id]').length).toBeGreaterThan(0)
    document.querySelector<HTMLButtonElement>('#timeline-fit')!.click()
    expect(document.querySelector('#timeline-scale')!.textContent).toBe('100%')
  })
  it('leaves the selected file and the host untouched on disposal', () => {
    const {select} = start()
    select(document.querySelector('#timeline .tl-view-event')!)
    expect(document.querySelector('#timeline-detail')!.textContent).not.toContain('输入可编辑')
    expect(snapshot.calculated.plan.plan_id).toBe('d7c9e1fa-67d9-55c2-a783-b4d9c6db7a62')
    dispose?.()
    expect(() => window.dispatchEvent(new Event('pointerdown'))).not.toThrow()
  })
})
