// Preload for every tab. On kite:// pages it exposes the settings bridge;
// on all pages it adds mouse gestures and mouse back/forward buttons.
const { contextBridge, ipcRenderer } = require('electron')

const internal = location.protocol === 'kite:'

if (internal) {
  const listeners = new Map()
  ipcRenderer.on('wz:event', (_e, name, payload) => {
    for (const cb of listeners.get(name) || []) cb(payload)
  })
  contextBridge.exposeInMainWorld('kite', {
    call: (method, ...args) => ipcRenderer.invoke('wz', method, ...args),
    on: (name, cb) => {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(cb)
      return () => listeners.get(name).delete(cb)
    },
  })
}

let cfg = { gestures: false }
try {
  cfg = ipcRenderer.sendSync('wz:page-config') || cfg
} catch {}

// ---- mouse back / forward buttons ----
window.addEventListener(
  'mouseup',
  (e) => {
    if (e.button === 3 || e.button === 4) {
      e.preventDefault()
      ipcRenderer.send('wz:page', 'mouse-nav', e.button === 3 ? 'back' : 'forward')
    }
  },
  true
)

// ---- right-drag mouse gestures ----
if (cfg.gestures) {
  const STEP = 30
  let down = null // { x, y }
  let dirs = ''
  let last = null
  let ctxEvent = null
  let pending = false
  let justGestured = false
  let trail = null

  const showTrail = () => {
    if (trail) return
    trail = document.createElement('div')
    trail.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;'
    trail.innerHTML = '<svg width="100%" height="100%" style="position:absolute;inset:0"><polyline fill="none" stroke="#3b82f6" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" stroke-opacity=".8" points=""/></svg>'
    document.documentElement.appendChild(trail)
  }
  const addPoint = (x, y) => {
    if (!trail) return
    const pl = trail.querySelector('polyline')
    pl.setAttribute('points', pl.getAttribute('points') + ` ${x},${y}`)
  }
  const clearTrail = () => {
    trail?.remove()
    trail = null
  }

  window.addEventListener(
    'mousedown',
    (e) => {
      if (e.button !== 2) return
      down = { x: e.clientX, y: e.clientY }
      last = { ...down }
      dirs = ''
    },
    true
  )

  window.addEventListener(
    'mousemove',
    (e) => {
      if (!down || !(e.buttons & 2)) return
      const dx = e.clientX - last.x
      const dy = e.clientY - last.y
      if (Math.abs(dx) < STEP && Math.abs(dy) < STEP) return
      const d = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'R' : 'L') : dy > 0 ? 'D' : 'U'
      if (dirs[dirs.length - 1] !== d) dirs += d
      if (!trail) {
        showTrail()
        addPoint(down.x, down.y)
      }
      addPoint(e.clientX, e.clientY)
      last = { x: e.clientX, y: e.clientY }
    },
    true
  )

  const ctxParams = (e) => {
    const t = e.target instanceof Element ? e.target : document.body
    const a = t.closest('a[href]')
    const media = t.closest('img, video, audio')
    const editable = t.closest('input, textarea, [contenteditable=""], [contenteditable="true"]')
    const sel = String(window.getSelection() || '')
    return {
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      clientX: e.clientX,
      clientY: e.clientY,
      linkURL: a ? a.href : '',
      linkText: a ? a.textContent.trim().slice(0, 200) : '',
      srcURL: media ? media.currentSrc || media.src || '' : '',
      mediaType: media ? media.tagName.toLowerCase().replace('img', 'image') : 'none',
      selectionText: sel,
      isEditable: !!editable && !(editable.tagName === 'INPUT' && /^(button|checkbox|radio|submit|reset|file|range|color)$/i.test(editable.type)),
      editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true, canUndo: true, canRedo: true },
      menuSourceType: 'mouse',
      dictionarySuggestions: [],
      misspelledWord: '',
    }
  }

  window.addEventListener(
    'contextmenu',
    (e) => {
      if (e.defaultPrevented) return // page has its own menu
      e.preventDefault()
      if (down) {
        // Linux: contextmenu fires on mousedown — wait for mouseup.
        ctxEvent = ctxParams(e)
        pending = true
      } else if (!justGestured) {
        ipcRenderer.send('wz:page', 'contextmenu', ctxParams(e))
      }
      justGestured = false
    },
    false // bubble phase, so pages with their own menus can preventDefault first
  )

  window.addEventListener(
    'mouseup',
    (e) => {
      if (e.button !== 2 || !down) return
      down = null
      clearTrail()
      if (dirs) {
        ipcRenderer.send('wz:page', 'gesture', dirs)
        justGestured = true
        setTimeout(() => (justGestured = false), 400)
        pending = false
      } else if (pending) {
        ipcRenderer.send('wz:page', 'contextmenu', ctxEvent)
        pending = false
        justGestured = true // swallow a following contextmenu (Windows order)
        setTimeout(() => (justGestured = false), 400)
      }
      dirs = ''
    },
    true
  )
}

// ---- saved passwords: "Save password?" after signing in, and fill-in
// suggestions under sign-in fields. Runs in the preload's isolated world, so
// page scripts can't call into it; filling needs a real click on a suggestion.
if (!internal && /^https?:$/.test(location.protocol) && cfg.passwords) setupPasswords()

function setupPasswords() {
  const TEXTY = /^(text|email|tel|)$/i
  const USERISH = /user|login|email|e-mail|account|identifier|phone|handle/i
  const visible = (el) => el.isConnected && !el.disabled && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
  const isPw = (el) => el instanceof HTMLInputElement && el.type === 'password'
  const isText = (el) => el instanceof HTMLInputElement && TEXTY.test(el.type)
  const isUser = (el) => isText(el) && (el.type === 'email' || /username|email/i.test(el.autocomplete) || USERISH.test([el.name, el.id, el.placeholder, el.getAttribute('aria-label')].join(' ')))
  const scopeOf = (el) => el.form || el.closest?.('form') || document
  const inputsIn = (scope) => [...scope.querySelectorAll('input')]

  // The username box that goes with a password box: the nearest text box
  // before it (hidden ones only when they say they hold the username).
  function userFieldFor(pw) {
    const all = inputsIn(scopeOf(pw))
    const before = all
      .slice(0, all.indexOf(pw))
      .filter((i) => isText(i) && (visible(i) || (i.value && /username|email/i.test(i.autocomplete))))
      .reverse()
    return before.find(isUser) || before[0] || null
  }
  // GUESS: sign-up and change-password forms have several password boxes;
  // the new password is the one marked new-password, else the last one.
  function passwordIn(scope) {
    const pws = inputsIn(scope).filter((i) => isPw(i) && i.value)
    if (!pws.length) return null
    return pws.find((i) => i.autocomplete === 'new-password') || pws[pws.length - 1]
  }

  let lastKey = ''
  let lastAt = 0
  function capture(scope) {
    const pw = passwordIn(scope)
    let msg
    if (pw) msg = { username: (userFieldFor(pw)?.value || '').trim(), password: pw.value }
    else {
      // first step of a two-step sign-in: only the username is on the page
      if (inputsIn(scope).some(isPw)) return
      const u = inputsIn(scope).find((i) => isUser(i) && i.value && visible(i))
      if (!u) return
      msg = { username: u.value.trim(), usernameOnly: true }
    }
    const key = JSON.stringify(msg)
    if (key === lastKey && Date.now() - lastAt < 3000) return
    lastKey = key
    lastAt = Date.now()
    ipcRenderer.send('wz:pw-submit', msg)
  }

  document.addEventListener('submit', (e) => e.target instanceof HTMLFormElement && capture(e.target), true)
  // Many sign-in pages never submit a form; catch the button click or Enter.
  const SUBMITISH = /log ?in|sign ?in|sign ?up|continue|next|submit|register|create|save|weiter|anmelden|connexion|entrar|iniciar|accedi/i
  document.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted || !(e.target instanceof Element) || e.target.closest('kite-pw')) return
      const btn = e.target.closest('button, input[type="submit"], input[type="button"], input[type="image"], [role="button"], a')
      if (!btn) return
      const inForm = !!(btn.form || btn.closest('form'))
      if ((btn.type === 'submit' && inForm) || SUBMITISH.test((btn.innerText || btn.value || btn.getAttribute('aria-label') || '').slice(0, 60))) capture(btn.form || btn.closest('form') || document)
    },
    true
  )
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && e.isTrusted && e.target instanceof HTMLInputElement && (isPw(e.target) || isText(e.target))) capture(scopeOf(e.target))
    },
    true
  )

  // ---------- fill-in suggestions ----------
  let logins = null // Promise of [{ id, username, host, exact }]
  const getLogins = () => (logins ||= ipcRenderer.invoke('wz:pw', 'list').catch(() => []))
  let box = null
  let target = null

  function setValue(el, v) {
    if (!el) return
    el.focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }

  async function fill(id) {
    const field = target
    hide()
    const r = await ipcRenderer.invoke('wz:pw', 'fill', id).catch(() => null)
    if (!r || !field?.isConnected) return
    if (isPw(field)) {
      const u = userFieldFor(field)
      if (u && r.username) setValue(u, r.username)
      setValue(field, r.password)
    } else {
      setValue(field, r.username)
      const all = inputsIn(scopeOf(field))
      const pw = all.slice(all.indexOf(field) + 1).find((i) => isPw(i) && visible(i))
      if (pw) setValue(pw, r.password)
    }
  }

  function hide() {
    box?.remove()
    box = null
    target = null
  }

  function place() {
    if (!box || !target) return
    const r = target.getBoundingClientRect()
    if (!r.width || r.bottom < 0 || r.top > innerHeight) return hide()
    const host = box
    host.style.left = Math.max(4, Math.min(r.left, innerWidth - 284)) + 'px'
    host.style.top = Math.min(r.bottom + 4, innerHeight - 40) + 'px'
    host.style.width = Math.max(220, Math.min(r.width, 360)) + 'px'
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  const KEY = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>'

  async function show(field) {
    const list = await getLogins()
    if (!list.length || document.activeElement !== field) return
    hide()
    target = field
    box = document.createElement('kite-pw')
    box.style.cssText = 'all:initial;position:fixed;z-index:2147483647;display:block;'
    const root = box.attachShadow({ mode: 'closed' })
    root.innerHTML = `<style>
      .m{font:13px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;background:#fff;color:#1f2328;border:1px solid rgba(0,0,0,.12);border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:4px;max-height:240px;overflow:auto}
      .i{display:flex;align-items:center;gap:10px;padding:7px 9px;border-radius:7px;cursor:pointer}
      .i:hover,.i.on{background:rgba(59,130,246,.12)}
      .k{color:#3b82f6;display:flex}
      .t{min-width:0;flex:1}.u{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500}.s{color:#6b7280;font-size:11.5px}
      .f{border-top:1px solid rgba(0,0,0,.08);margin-top:4px;padding:6px 9px 3px;color:#6b7280;font-size:11.5px}
      @media (prefers-color-scheme:dark){.m{background:#202124;color:#e8eaed;border-color:rgba(255,255,255,.14)}.s,.f{color:#9aa0a6}.f{border-color:rgba(255,255,255,.1)}}
    </style><div class="m">${list
      .map((l) => `<div class="i" data-id="${esc(l.id)}"><span class="k">${KEY}</span><div class="t"><div class="u">${esc(l.username || '(no username)')}</div><div class="s">${l.exact ? '••••••••' : esc(l.host)}</div></div></div>`)
      .join('')}<div class="f">Saved in Kite</div></div>`
    // mousedown so the field keeps focus; only real clicks fill anything
    root.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!e.isTrusted) return
      const row = e.composedPath().find((n) => n.dataset?.id)
      if (row) fill(row.dataset.id)
    })
    document.documentElement.appendChild(box)
    place()
  }

  const wantsSuggestions = (el) => isPw(el) || (isUser(el) && (inputsIn(scopeOf(el)).some(isPw) || /username|email/i.test(el.autocomplete) || el.type === 'email'))
  document.addEventListener('focusin', (e) => {
    if (e.target instanceof HTMLInputElement && e.target !== target && wantsSuggestions(e.target)) show(e.target)
  }, true)
  document.addEventListener('focusout', () => setTimeout(() => box && document.activeElement !== target && hide(), 150), true)
  document.addEventListener('input', (e) => e.isTrusted && e.target === target && hide(), true)
  document.addEventListener('keydown', (e) => e.key === 'Escape' && box && hide(), true)
  addEventListener('scroll', place, true)
  addEventListener('resize', place)
  // a sign-in field that already has focus when the page loads
  const check = () => document.activeElement instanceof HTMLInputElement && wantsSuggestions(document.activeElement) && show(document.activeElement)
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', check)
  else check()
}
