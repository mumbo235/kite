// Tiny JSON-file store.
//
// Writes are debounced, asynchronous and atomic: the JSON goes to a temp file,
// is fsynced, then renamed over the real file, so a crash mid-write leaves the
// old file intact. A backup copy (file.bak) of the last good file is kept and
// used when the main file can't be read. A file that fails to parse is never
// overwritten: it is moved aside to file.corrupt-<time> first.
const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')

const BACKUP_EVERY = 10 * 60 * 1000 // refresh file.bak at most this often
let tmpCounter = 0

class JsonStore {
  constructor(file, defaults) {
    this.file = file
    this.backup = file + '.bak'
    this.defaults = defaults
    this.timer = null
    this.dirty = false
    this.writing = Promise.resolve() // chain of writes, so they never overlap
    this.lastBackup = 0
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const saved = this.load()
    this.savedVersion = saved.settingsVersion || 0 // version of the file on disk
    this.data = merge(structuredClone(defaults), saved)
    // Last chance to save if the process exits without a flush (async writes
    // can't finish at that point, so this one is synchronous).
    process.once('exit', () => this.dirty && this.writeSync())
  }

  load() {
    const main = readJson(this.file)
    if (main.ok) {
      // the main file is good: keep it as the backup
      fsp.copyFile(this.file, this.backup).then(() => (this.lastBackup = Date.now()), () => {})
      return main.value
    }
    if (main.exists) {
      // Don't let the next save destroy whatever is in there.
      const aside = `${this.file}.corrupt-${Date.now()}`
      try {
        fs.renameSync(this.file, aside)
        console.error(`[store] ${path.basename(this.file)} could not be read (${main.error}); moved it to ${aside}`)
      } catch (e) {
        console.error(`[store] ${path.basename(this.file)} could not be read and could not be moved aside:`, e.message)
      }
    }
    const bak = readJson(this.backup)
    if (bak.ok) {
      if (main.exists) console.error(`[store] restored ${path.basename(this.file)} from its backup`)
      this.dirty = true
      this.save()
      return bak.value
    }
    return {}
  }

  get(key) {
    return key ? this.data[key] : this.data
  }

  set(key, value) {
    if (value === undefined) delete this.data[key]
    else this.data[key] = value
    this.save()
  }

  patch(obj) {
    Object.assign(this.data, obj)
    this.save()
  }

  save() {
    this.dirty = true
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), 300)
  }

  // Write now. Returns a promise that resolves once everything set so far is
  // on disk (or the write failed, which is logged).
  flush() {
    clearTimeout(this.timer)
    this.writing = this.writing.then(() => this.write())
    return this.writing
  }

  serialize() {
    this.dirty = false
    try {
      return JSON.stringify(this.data, null, 2)
    } catch (e) {
      console.error(`[store] could not serialize ${path.basename(this.file)}:`, e.message)
      return null
    }
  }

  async write() {
    if (!this.dirty) return
    const json = this.serialize()
    if (json == null) return
    const tmp = `${this.file}.${process.pid}.${++tmpCounter}.tmp`
    try {
      if (Date.now() - this.lastBackup > BACKUP_EVERY && readJson(this.file).ok) {
        await fsp.copyFile(this.file, this.backup)
        this.lastBackup = Date.now()
      }
      const fh = await fsp.open(tmp, 'w')
      try {
        await fh.writeFile(json)
        await fh.sync()
      } finally {
        await fh.close()
      }
      await fsp.rename(tmp, this.file)
    } catch (e) {
      this.dirty = true // try again with the next save
      console.error(`[store] could not save ${path.basename(this.file)}:`, e.message)
      await fsp.rm(tmp, { force: true }).catch(() => {})
    }
  }

  writeSync() {
    const json = this.serialize()
    if (json == null) return
    const tmp = `${this.file}.${process.pid}.${++tmpCounter}.tmp`
    try {
      const fd = fs.openSync(tmp, 'w')
      try {
        fs.writeFileSync(fd, json)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(tmp, this.file)
    } catch (e) {
      console.error(`[store] could not save ${path.basename(this.file)}:`, e.message)
      fs.rmSync(tmp, { force: true })
    }
  }
}

function readJson(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return { ok: false, exists: e.code !== 'ENOENT', error: e.message }
  }
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a JSON object')
    return { ok: true, exists: true, value }
  } catch (e) {
    return { ok: false, exists: true, error: e.message }
  }
}

// Deep-merge saved values over defaults so new settings appear after upgrades.
function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over ?? base
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      base[k] = merge(base[k], v)
    } else {
      base[k] = v
    }
  }
  return base
}

module.exports = { JsonStore }
