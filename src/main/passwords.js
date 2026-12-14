// Saved passwords: encrypted with Electron safeStorage (the OS keychain:
// Keychain on macOS, DPAPI on Windows, Secret Service / KWallet on Linux) and
// kept in the profile's passwords.json. Only the encrypted blobs are written to
// disk; plain passwords exist only in memory while a page is being filled or a
// "Save password?" box is open.
const { safeStorage, ipcMain, dialog } = require('electron')
const fs = require('fs')
const path = require('path')

// Same "site" = same registrable domain, so a login saved on
// accounts.example.com is offered on www.example.com too (marked with its
// host). GUESS: a small heuristic instead of the full public suffix list;
// two-letter country domains with a short second level (co.uk, com.au...)
// keep three labels.
function siteOf(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean)
  if (parts.length <= 2 || /^\d+$/.test(parts[parts.length - 1])) return parts.join('.')
  const tld = parts[parts.length - 1]
  const sld = parts[parts.length - 2]
  const keep = tld.length === 2 && sld.length <= 3 ? 3 : 2
  return parts.slice(-keep).join('.')
}

const originOf = (url) => {
  try {
    const u = new URL(url)
    return /^https?:$/.test(u.protocol) ? u.origin : null
  } catch {
    return null
  }
}

class Passwords {
  constructor(ctx) {
    this.ctx = ctx
    this.file = path.join(ctx.profileDir, 'passwords.json')
    this.pending = null // { tabId, origin, username, password, existingId }
    this.lastUser = new Map() // tabId -> { site, username, at } (two-step sign-ins)
    this.data = { version: 1, entries: [], never: [] }
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (Array.isArray(saved.entries)) this.data.entries = saved.entries
      if (Array.isArray(saved.never)) this.data.never = saved.never
    } catch {}
    // GUESS: on Linux with no keyring (GNOME Keyring / KWallet), still allow
    // saving with Chromium's fixed fallback key, like Chrome does, and warn
    // about it in settings. Without this, saving would just be unavailable.
    try {
      if (process.platform === 'linux' && !safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend() === 'basic_text') safeStorage.setUsePlainTextEncryption(true)
    } catch {}
    this.wirePages()
  }

  // ---------- storage ----------
  available() {
    try {
      return safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  // On Linux without a keyring Electron falls back to a fixed key
  // ("basic_text"), which is obfuscation rather than real protection.
  status() {
    let backend = null
    try {
      if (process.platform === 'linux') backend = safeStorage.getSelectedStorageBackend()
    } catch {}
    return { available: this.available(), weak: backend === 'basic_text', backend, count: this.data.entries.length, enabled: this.enabled() }
  }

  enabled() {
    return this.ctx.settings.data.savePasswords !== false
  }

  encrypt(s) {
    return safeStorage.encryptString(String(s)).toString('base64')
  }

  decrypt(b64) {
    try {
      return safeStorage.decryptString(Buffer.from(b64, 'base64'))
    } catch {
      return null
    }
  }

  save() {
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, this.file)
    this.ctx.browser?.emit('passwords:changed')
  }

  // Entries without the passwords.
  list() {
    return this.data.entries
      .map(({ password, ...e }) => ({ ...e, host: hostOf(e.origin) }))
      .sort((a, b) => a.host.localeCompare(b.host) || a.username.localeCompare(b.username))
  }

  never() {
    return [...this.data.never]
  }

  reveal(id) {
    const e = this.data.entries.find((x) => x.id === id)
    return e ? this.decrypt(e.password) : null
  }

  add({ origin, username = '', password }) {
    if (!this.available()) throw new Error('Password encryption isn’t available on this computer.')
    origin = originOf(origin) || originOf('https://' + String(origin || '').replace(/^\w+:\/\//, ''))
    if (!origin || !password) throw new Error('A website and a password are needed.')
    username = String(username)
    const now = Date.now()
    const existing = this.data.entries.find((x) => x.origin === origin && x.username === username)
    if (existing) Object.assign(existing, { password: this.encrypt(password), updated: now })
    else this.data.entries.push({ id: 'p' + now.toString(36) + Math.random().toString(36).slice(2, 6), origin, username, password: this.encrypt(password), created: now, updated: now, lastUsed: 0 })
    this.save()
    return existing?.id || this.data.entries[this.data.entries.length - 1].id
  }

  update(id, patch = {}) {
    const e = this.data.entries.find((x) => x.id === id)
    if (!e) return
    if (typeof patch.username === 'string') e.username = patch.username
    if (typeof patch.password === 'string' && patch.password) e.password = this.encrypt(patch.password)
    e.updated = Date.now()
    this.save()
  }

  remove(id) {
    this.data.entries = this.data.entries.filter((x) => x.id !== id)
    this.save()
  }

  removeNever(origin) {
    this.data.never = this.data.never.filter((o) => o !== origin)
    this.save()
  }

  // Logins offered on a page: exact origin first, then the same site.
  matches(origin) {
    let site
    try {
      site = siteOf(new URL(origin).hostname)
    } catch {
      return []
    }
    const out = []
    for (const e of this.data.entries) {
      if (e.origin === origin) out.push({ id: e.id, username: e.username, host: '', exact: true })
      else {
        try {
          const u = new URL(e.origin)
          // never offer an https login on a plain http page
          if (siteOf(u.hostname) === site && !(u.protocol === 'https:' && origin.startsWith('http:'))) out.push({ id: e.id, username: e.username, host: u.host, exact: false })
        } catch {}
      }
    }
    return out.sort((a, b) => b.exact - a.exact)
  }

  // ---------- pages: save prompt and autofill ----------
  wirePages() {
    const tabFor = (event) => {
      const b = this.ctx.browser
      const tab = b?.byWebContents(event.sender)
      // only the tab's top frame; sign-in forms inside iframes are not handled
      if (!tab || event.senderFrame !== event.sender.mainFrame) return null
      const origin = originOf(event.senderFrame.url)
      return origin ? { tab, origin } : null
    }

    // logins for the page asking, without the passwords
    ipcMain.handle('wz:pw', (event, kind, arg) => {
      const t = tabFor(event)
      if (!t || !this.enabled() || !this.available()) return kind === 'list' ? [] : null
      if (kind === 'list') return this.matches(t.origin)
      // The page script only sends this after a real (trusted) click on one
      // of Kite's suggestions; the id must belong to this page's site.
      if (kind === 'fill') {
        const m = this.matches(t.origin).find((x) => x.id === arg)
        if (!m) return null
        const e = this.data.entries.find((x) => x.id === m.id)
        const password = this.decrypt(e.password)
        if (password == null) return null
        e.lastUsed = Date.now()
        this.save()
        return { username: e.username, password }
      }
      return null
    })

    ipcMain.on('wz:pw-submit', (event, payload) => {
      const t = tabFor(event)
      if (!t || !payload || typeof payload !== 'object') return
      const username = String(payload.username || '').slice(0, 500)
      const password = String(payload.password || '').slice(0, 1000)
      const site = siteOf(new URL(t.origin).hostname)
      if (payload.usernameOnly) {
        // first step of a two-step sign-in (email page, then password page)
        if (username) this.lastUser.set(t.tab.id, { site, username, at: Date.now() })
        return
      }
      let user = username
      const prev = this.lastUser.get(t.tab.id)
      if (!user && prev && prev.site === site && Date.now() - prev.at < 10 * 60 * 1000) user = prev.username
      this.offer(t.tab, t.origin, user, password)
    })
  }

  offer(tab, origin, username, password) {
    if (!password || !this.enabled() || !this.available()) return
    if (this.data.never.includes(origin)) return
    const existing = this.data.entries.find((x) => x.origin === origin && x.username === username)
    if (existing) {
      const same = this.decrypt(existing.password) === password
      if (same) {
        existing.lastUsed = Date.now()
        return this.save()
      }
    }
    // a login saved without a username: offer to add the username to it
    const noName = !existing && username ? this.data.entries.find((x) => x.origin === origin && !x.username && this.decrypt(x.password) === password) : null
    this.pending = { tabId: tab.id, origin, username, password, existingId: existing?.id || noName?.id || null }
    // GUESS: wait a moment so the sign-in can go through first (and a second
    // submit replaces the first), then ask.
    clearTimeout(this.offerTimer)
    this.offerTimer = setTimeout(() => {
      const p = this.pending
      if (!p) return
      this.ctx.browser?.emit('password-prompt', { origin: p.origin, host: hostOf(p.origin), username: p.username, update: !!p.existingId, tabId: p.tabId })
    }, 900)
  }

  // Answer from the "Save password?" box: save | never | dismiss
  answer(choice, username) {
    const p = this.pending
    this.pending = null
    if (!p) return
    if (choice === 'never') {
      if (!this.data.never.includes(p.origin)) this.data.never.push(p.origin)
      return this.save()
    }
    if (choice !== 'save') return
    const name = typeof username === 'string' ? username : p.username
    if (p.existingId && this.data.entries.some((x) => x.id === p.existingId)) this.update(p.existingId, { username: name, password: p.password })
    else this.add({ origin: p.origin, username: name, password: p.password })
    this.ctx.browser?.emit('toast', { text: 'Password saved' })
  }

  // ---------- import / export (Chrome, Edge, Brave, Bitwarden, 1Password CSV) ----------
  async importCsv() {
    if (!this.available()) throw new Error('Password encryption isn’t available on this computer.')
    const r = await dialog.showOpenDialog({ title: 'Import passwords', filters: [{ name: 'CSV', extensions: ['csv'] }] })
    if (r.canceled) return null
    const rows = parseCsv(fs.readFileSync(r.filePaths[0], 'utf8'))
    const head = (rows.shift() || []).map((h) => h.trim().toLowerCase())
    const col = (...names) => head.findIndex((h) => names.includes(h))
    const iu = col('url', 'login_uri', 'website', 'origin', 'web site')
    const in_ = col('username', 'login_username', 'user', 'email', 'login')
    const ip = col('password', 'login_password')
    if (iu < 0 || ip < 0) throw new Error('This file has no “url” and “password” columns.')
    let added = 0
    let skipped = 0
    const now = Date.now()
    for (const row of rows) {
      const origin = originOf((row[iu] || '').trim())
      const password = row[ip] || ''
      if (!origin || !password) {
        skipped++
        continue
      }
      const username = in_ >= 0 ? row[in_] || '' : ''
      const existing = this.data.entries.find((x) => x.origin === origin && x.username === username)
      if (existing) Object.assign(existing, { password: this.encrypt(password), updated: now })
      else this.data.entries.push({ id: 'p' + now.toString(36) + added.toString(36) + Math.random().toString(36).slice(2, 5), origin, username, password: this.encrypt(password), created: now, updated: now, lastUsed: 0 })
      added++
    }
    this.save()
    return { added, skipped }
  }

  async exportCsv() {
    const r = await dialog.showSaveDialog({ title: 'Export passwords', defaultPath: 'kite-passwords.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] })
    if (r.canceled) return null
    const q = (v) => (/[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v)
    const lines = ['name,url,username,password']
    for (const e of this.data.entries) lines.push([hostOf(e.origin), e.origin, e.username, this.decrypt(e.password) ?? ''].map((v) => q(String(v))).join(','))
    fs.writeFileSync(r.filePath, lines.join('\n') + '\n', { mode: 0o600 })
    return r.filePath
  }
}

function hostOf(origin) {
  try {
    return new URL(origin).host.replace(/^www\./, '')
  } catch {
    return String(origin)
  }
}

// RFC 4180 CSV (quoted fields, "" escapes, newlines inside quotes).
function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  text = text.replace(/^﻿/, '')
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"'
        i++
      } else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      if (row.some((f) => f !== '')) rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  row.push(field)
  if (row.some((f) => f !== '')) rows.push(row)
  return rows
}

module.exports = { Passwords, siteOf, parseCsv }
