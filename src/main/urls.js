const { SEARCH_ENGINES } = require('./defaults')

function engines(settings) {
  const all = { ...SEARCH_ENGINES }
  for (const e of settings.customEngines || []) all[e.id] = e
  return all
}

function currentEngine(settings) {
  const all = engines(settings)
  return all[settings.searchEngine] || all.duckduckgo
}

function searchURL(settings, query, engine = currentEngine(settings)) {
  return engine.url.replace('%s', encodeURIComponent(query))
}

const LOCAL_RE = /^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+\.(localhost|test|local))(:\d+)?(\/.*)?$/i
const DOMAIN_RE = /^([\w-]+\.)+[a-z]{2,}(:\d+)?(\/.*)?$/i
const IP_RE = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/

// Turn whatever the user typed in the address bar into a URL.
function toURL(settings, input) {
  const text = String(input || '').trim()
  if (!text) return null

  // Search keywords, e.g. "yt cats" when a custom engine has keyword "yt".
  const [kw, ...rest] = text.split(/\s+/)
  if (rest.length) {
    const eng = Object.values(engines(settings)).find((e) => e.keyword && e.keyword === kw)
    if (eng) return searchURL(settings, rest.join(' '), eng)
  }

  if (/^(https?|kite|file|chrome-extension|view-source|about|data):/i.test(text)) return upgradeInsecure(settings, text)
  if (/\s/.test(text)) return searchURL(settings, text)
  // Local hosts and IP addresses rarely have certificates, so they get http://
  // (HTTPS-only mode still upgrades public IPs). Domains always get https://.
  if (LOCAL_RE.test(text) || IP_RE.test(text)) return upgradeInsecure(settings, 'http://' + text)
  if (DOMAIN_RE.test(text)) return 'https://' + text
  return searchURL(settings, text)
}

// Hosts HTTPS-only mode leaves alone: this machine, *.localhost/.test/.local,
// single-label names (intranet hosts) and private network addresses.
function isLocalHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h === '::1' || !h.includes('.')) return true
  if (/\.(localhost|test|local|internal|lan|home\.arpa)$/.test(h)) return true
  const ip = h.match(/^(\d+)\.(\d+)\.\d+\.\d+$/)
  if (ip) {
    const [a, b] = [+ip[1], +ip[2]]
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || a === 0
  }
  return /^f[cd][0-9a-f]{2}:|^fe80:/.test(h) // IPv6 unique-local and link-local
}

// In HTTPS-only mode, turn http:// URLs to public hosts into https://.
function upgradeInsecure(settings, url) {
  if (!settings?.httpsOnly || typeof url !== 'string' || !/^http:\/\//i.test(url)) return url
  try {
    const u = new URL(url)
    if (isLocalHost(u.hostname)) return url
    u.protocol = 'https:'
    if (u.port === '80') u.port = ''
    return u.toString()
  } catch {
    return url
  }
}

function isInternal(url) {
  return typeof url === 'string' && url.startsWith('kite://')
}

function hostOf(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

module.exports = { toURL, upgradeInsecure, isLocalHost, searchURL, currentEngine, engines, isInternal, hostOf }
