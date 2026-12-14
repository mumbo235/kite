// "Save password?" box, shown under the address bar after you sign in.
// Uses the same floating popup layer as the bookmark box.
import { api, esc } from './main.js'
import { icon } from './icons.js'
import { cssVars } from './toolbar.js'

let box = null // { origin, host, username, update }

const CSS = `<style>
  .pw { display: flex; flex-direction: column; gap: 10px; padding: 8px 8px 6px; }
  .pw-h { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; }
  .pw-h .icon { color: var(--accent); width: 17px; height: 17px; }
  .pw-sub { font-size: 12px; color: var(--muted); margin-top: -4px; }
  .pw-l { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--muted); }
  .pw .input { height: 32px; font-size: 13px; }
  .pw-dots { height: 32px; display: flex; align-items: center; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--text); letter-spacing: 2px; }
  .pw-row { display: flex; gap: 8px; align-items: center; padding-top: 2px; }
  .pw-row .spacer { flex: 1; }
</style>`

export const passwordBoxOpen = () => !!box

export function closePasswordBox(already, answer = 'dismiss') {
  if (!box) return
  box = null
  api.call('passwords.answer', answer).catch(() => {})
  if (!already) api.call('popup.hide')
}

export function passwordPrompt(d) {
  if (!d?.origin) return
  box = d
  const html = `${CSS}<form class="pw" autocomplete="off">
      <div class="pw-h">${icon('key')} ${d.update ? 'Update saved password?' : 'Save password?'}</div>
      <div class="pw-sub">${esc(d.host)}</div>
      <label class="pw-l">Username<input class="input" name="username" value="${esc(d.username || '')}" placeholder="(no username)" spellcheck="false" autofocus></label>
      <div class="pw-l">Password<div class="pw-dots">••••••••••</div></div>
      <div class="pw-row">${d.update ? '' : '<button type="button" class="btn ghost" data-act="pw:never">Never for this site</button>'}<div class="spacer"></div><button type="button" class="btn" data-act="pw:cancel">Not now</button><button class="btn primary" type="submit">${d.update ? 'Update' : 'Save'}</button></div>
    </form>`
  // under the right end of the address bar
  const addr = document.querySelector('.address')
  const r = addr?.getBoundingClientRect()
  const pad = 14
  const width = 330
  const right = r && r.width ? r.right : innerWidth - 12
  const top = r && r.width ? r.bottom + 4 : 90
  api.call('popup.show', { x: Math.max(0, Math.round(right - width - pad)), y: Math.round(top), width: width + pad * 2, maxHeight: Math.round(innerHeight - top - 10) }, html, cssVars(), true, 'form')
}

// Buttons and the submitted form from the box
export function passwordPick(what) {
  if (!box) return
  if (what === 'esc' || what === 'pw:cancel') return closePasswordBox()
  if (what === 'pw:never') return closePasswordBox(false, 'never')
  if (!what.startsWith('form:')) return
  let v = {}
  try {
    v = JSON.parse(what.slice(5))
  } catch {
    return
  }
  box = null
  api.call('passwords.answer', 'save', String(v.username ?? '').trim()).catch(() => {})
  api.call('popup.hide')
}
