// LO QUE EL AGENTE MANDA A LOS APARATOS DE LA CUENTA SE GUARDA 7 DÍAS, para dárselo a quien lo pida
// (dueño, 2026-12-18: «¿por qué no intenta descargar?»). Un video que la terminal mandó y que a la
// tablet no le llegó (estaba apagada, la copia de la cola se perdió, el historial le llegó por el
// respaldo sin los bytes) no estaba en ningún sitio: el CDN de la cuenta guarda hasta 512 KB. Ahora
// el messenger pide el archivo por el id del mensaje (`FILE_ASK`) y el agente lo da (`FILE_GIVE`).
//
// CIFRADO EN REPOSO, como el enlace (`@dotrino/vault/atrest`, clave de esta máquina): lo que se
// manda puede ser cualquier cosa del dueño, y en el disco no queda nada en claro.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { atRestFor } from '@dotrino/vault/atrest'

export const SENT_KEEP_MS = 7 * 24 * 60 * 60 * 1000
export const SENT_KEEP_BYTES = 512 * 1024 * 1024

/**
 * @typedef {{ name: string, mime: string, data: Uint8Array, w?: number, h?: number }} SentFile
 * @typedef {{ put: (mid: string, file: SentFile) => void, get: (mid: string) => SentFile | null }} SentFileStore
 */

/**
 * @param {string} dir la carpeta del agente (la de su `atrest.salt`); los archivos van en `<dir>/sent`
 * @param {{ keepMs?: number, keepBytes?: number, now?: () => number }} [opts]
 * @returns {SentFileStore}
 */
export function sentFileStore (dir, { keepMs = SENT_KEEP_MS, keepBytes = SENT_KEEP_BYTES, now = Date.now } = {}) {
  const box = atRestFor(dir)
  const root = path.join(dir, 'sent')
  const fileOf = (/** @type {string} */ mid) => path.join(root, crypto.createHash('sha256').update(mid).digest('hex').slice(0, 32))

  /** Borra lo caducado y, si se pasa del tope, lo más viejo. */
  const prune = () => {
    let names
    try { names = fs.readdirSync(root) } catch { return }
    const t = now()
    const all = []
    for (const n of names) {
      const p = path.join(root, n)
      let st
      try { st = fs.statSync(p) } catch { continue }
      if (t - st.mtimeMs > keepMs) { fs.rmSync(p, { force: true }); continue }
      all.push({ p, size: st.size, at: st.mtimeMs })
    }
    let total = all.reduce((s, f) => s + f.size, 0)
    for (const f of all.sort((a, b) => a.at - b.at)) {
      if (total <= keepBytes) break
      fs.rmSync(f.p, { force: true })
      total -= f.size
    }
  }

  return {
    put (mid, file) {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 })
      const json = JSON.stringify({ mid, name: file.name, mime: file.mime, w: file.w || 0, h: file.h || 0, data: Buffer.from(file.data).toString('base64') })
      const tmp = fileOf(mid) + '.tmp'
      fs.writeFileSync(tmp, box.encrypt(json), { mode: 0o600 })
      fs.renameSync(tmp, fileOf(mid))
      prune()
    },
    get (mid) {
      let text
      try { text = fs.readFileSync(fileOf(mid), 'utf8') } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return null
        throw err
      }
      const f = JSON.parse(box.decrypt(text))
      // El nombre del archivo es un hash del id: comprobar que es ESE mensaje.
      if (f.mid !== mid) return null
      if (now() - fs.statSync(fileOf(mid)).mtimeMs > keepMs) return null
      return { name: f.name, mime: f.mime, w: f.w, h: f.h, data: new Uint8Array(Buffer.from(f.data, 'base64')) }
    }
  }
}
