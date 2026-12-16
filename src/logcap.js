/**
 * logcap.js — EL REGISTRO DEL AGENTE NO CRECE SIN TOPE.
 *
 * Quien lanza el agente (el supervisor de `service.js`, la ventana de Terminal) le pone la salida
 * en `agent.log` en modo «añadir», y nadie lo recortaba: en la PC del dueño llegó a 490 MB
 * (2026-12-16), casi todo reintentos del túnel. Lo recorta el propio agente, porque es el único
 * que vive lo bastante: si su salida es un ARCHIVO y pasa de `maxBytes`, se queda con los últimos
 * `keepBytes` (desde el principio de una línea) y sigue escribiendo detrás.
 *
 * Se hace sobre el descriptor, no por el nombre: el agente no sabe cómo se llama su archivo, y
 * así vale igual en Linux, macOS y Windows. Como el archivo está abierto en modo «añadir», lo que
 * se escribe después del recorte va al final del archivo recortado. Una consola (TTY) o una
 * tubería no se tocan.
 */
import fs from 'node:fs'

export const LOG_MAX_BYTES = 50 * 1024 * 1024
export const LOG_KEEP_BYTES = 5 * 1024 * 1024
export const LOG_CHECK_MS = 10 * 60_000

/**
 * Recorta UNA vez el archivo del descriptor `fd` si pasa de `maxBytes`.
 * @param {number} fd
 * @param {{ maxBytes?: number, keepBytes?: number }} [o]
 * @returns {{ trimmed: false } | { trimmed: true, from: number, to: number }}
 */
export function trimLogFd (fd, { maxBytes = LOG_MAX_BYTES, keepBytes = LOG_KEEP_BYTES } = {}) {
  const st = fs.fstatSync(fd)
  if (!st.isFile() || st.size <= maxBytes) return { trimmed: false }
  const start = st.size - keepBytes
  const buf = Buffer.alloc(keepBytes)
  const n = fs.readSync(fd, buf, 0, keepBytes, start)
  // Desde la primera línea entera: una línea cortada por la mitad no se entiende.
  const nl = buf.subarray(0, n).indexOf(10)
  const tail = buf.subarray(nl >= 0 ? nl + 1 : 0, n)
  const note = Buffer.from(`[remote-agent] log trimmed: it was ${st.size} bytes, kept the last ${tail.length}\n`)
  fs.ftruncateSync(fd, 0)
  fs.writeSync(fd, note)
  fs.writeSync(fd, tail)
  return { trimmed: true, from: st.size, to: note.length + tail.length }
}

/**
 * Recorta la salida del proceso (fd 1, y el 2 si es otro archivo) ahora y cada `everyMs`. El
 * temporizador no retiene el proceso. Un fallo al recortar se dice y no para al agente: el
 * registro es para leerlo, no para funcionar.
 * @param {{ maxBytes?: number, keepBytes?: number, everyMs?: number, fds?: number[], warn?: (m: string) => void }} [o]
 * @returns {() => void} para el temporizador
 */
export function capOwnLog ({ maxBytes, keepBytes, everyMs = LOG_CHECK_MS, fds = [1, 2], warn = (m) => console.error(m) } = {}) {
  const tick = () => {
    /** @type {Set<string>} */
    const seen = new Set()
    for (const fd of fds) {
      try {
        const st = fs.fstatSync(fd)
        const id = `${st.dev}:${st.ino}`
        if (seen.has(id)) continue   // 1 y 2 suelen ser el mismo archivo
        seen.add(id)
        trimLogFd(fd, { maxBytes, keepBytes })
      } catch (e) {
        warn(`[remote-agent] could not trim the log on fd ${fd}: ${/** @type {Error} */ (e).message}`)
      }
    }
  }
  tick()
  const timer = setInterval(tick, everyMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
