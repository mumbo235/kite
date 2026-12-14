// Split view: the two pages are native views placed by the main process.
// The UI draws what sits around them inside #content: a strip above each page
// (accent over the side the toolbar is driving) and the divider between them.
// Dragging the divider swaps the pages for screenshots (native views would
// swallow the mouse), resizes those live, then puts the real pages back.
import { S, api, $, h } from './main.js'

let els = null
let dragging = false

function ensure() {
  if (els) return els
  const root = h(`<div id="split-ui" hidden>
    <div class="split-bar" data-side="left"></div>
    <div class="split-bar" data-side="right"></div>
    <div class="split-divider" title="Drag to resize · double-click to reset"><span class="grip"></span></div>
  </div>`)
  $('#content').appendChild(root)
  els = {
    root,
    left: root.querySelector('[data-side="left"]'),
    right: root.querySelector('[data-side="right"]'),
    divider: root.querySelector('.split-divider'),
  }
  // the strips are clickable: focus that side
  for (const side of ['left', 'right']) els[side].addEventListener('mousedown', () => S.split && api.call('split.focus', S.split[side]))
  els.divider.addEventListener('pointerdown', startDrag)
  els.divider.addEventListener('dblclick', () => api.call('split.ratio', 0.5))
  new ResizeObserver(() => S.split?.showing && !dragging && place(S.split.ratio)).observe($('#content'))
  return els
}

// Same maths as Browser.splitRects() in the main process.
function geometry(ratio, width) {
  const s = S.split
  const usable = Math.max(0, width - s.gap)
  const min = usable > 2 * 220 ? 220 / usable : 0.5
  const r = Math.min(1 - min, Math.max(min, ratio || 0.5))
  const lw = Math.round(r * usable)
  return { ratio: r, lw, rw: usable - lw, gap: s.gap, bar: s.bar }
}

function place(ratio) {
  const e = ensure()
  const g = geometry(ratio, $('#content').getBoundingClientRect().width)
  e.root.style.setProperty('--split-bar', g.bar + 'px')
  e.left.style.cssText = `left:0;width:${g.lw}px`
  e.right.style.cssText = `left:${g.lw + g.gap}px;width:${g.rw}px`
  e.divider.style.cssText = `left:${g.lw}px;width:${g.gap}px`
  return g
}

export function renderSplit() {
  const s = S.split
  const on = !!(s && s.showing)
  document.body.classList.toggle('split-on', on)
  if (!on) {
    if (els) els.root.hidden = true
    return
  }
  const e = ensure()
  e.root.hidden = false
  if (!dragging) place(s.ratio)
  e.left.classList.toggle('active', S.activeId === s.left)
  e.right.classList.toggle('active', S.activeId === s.right)
}

async function startDrag(e) {
  if (e.button !== 0 || !S.split) return
  e.preventDefault()
  const div = els.divider
  try {
    div.setPointerCapture(e.pointerId)
  } catch {}
  dragging = true
  document.body.classList.add('split-dragging')
  const content = $('#content')
  let ratio = S.split.ratio
  let shots = []
  const snapsReady = api.call('split.dragStart').then((r) => {
    if (!r) return
    shots = ['left', 'right'].map((side) => {
      const shot = r[side]
      if (!shot) return null
      const el = h(`<div class="snap split-snap"><img alt=""></div>`)
      el.querySelector('img').src = shot.src
      el.querySelector('img').style.width = shot.width + 'px'
      content.appendChild(el)
      return el
    })
    position()
  })
  const position = () => {
    const g = place(ratio)
    const [l, r] = shots
    if (l) l.style.cssText = `inset:auto;top:${g.bar}px;bottom:0;left:0;width:${g.lw}px`
    if (r) r.style.cssText = `inset:auto;top:${g.bar}px;bottom:0;left:${g.lw + g.gap}px;width:${g.rw}px`
  }
  const move = (ev) => {
    const c = content.getBoundingClientRect()
    const usable = c.width - S.split.gap
    ratio = geometry((ev.clientX - c.left - S.split.gap / 2) / usable, c.width).ratio
    position()
  }
  let ended = false
  const end = async () => {
    if (ended) return
    ended = true
    removeEventListener('pointermove', move)
    removeEventListener('pointerup', end)
    removeEventListener('pointercancel', end)
    removeEventListener('blur', end)
    await snapsReady.catch(() => {})
    await api.call('split.dragEnd', ratio)
    dragging = false
    document.body.classList.remove('split-dragging')
    requestAnimationFrame(() => shots.forEach((s) => s?.remove()))
  }
  // on the window, not the divider: the pointer soon leaves the thin divider
  addEventListener('pointermove', move)
  addEventListener('pointerup', end)
  addEventListener('pointercancel', end)
  addEventListener('blur', end)
}

// Screenshots of both sides for overlay mode (command palette etc.), placed
// where each page sits. Returns the elements so the caller can remove them.
export function showSplitSnaps(split) {
  if (!split) return []
  return [split.left, split.right].map((shot) => {
    if (!shot) return null
    const el = h(`<div class="snap split-snap"><img alt=""></div>`)
    el.querySelector('img').src = shot.src
    el.querySelector('img').style.width = shot.width + 'px'
    el.style.cssText = `inset:auto;left:${shot.x}px;top:${shot.y}px;width:${shot.width}px;height:${shot.height}px`
    $('#content').appendChild(el)
    return el
  })
}
