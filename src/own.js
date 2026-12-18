/**
 * own.js — MENSAJES ENTRE LOS APARATOS DE UNA MISMA CUENTA.
 *
 * Para qué (dueño, 2026-12-04): que lo que corre en una máquina —Claude en una consola, un
 * script— le mande al teléfono del dueño un texto, un audio o un vídeo, y que el dueño le
 * conteste. Llega al messenger como cualquier conversación: un hilo por aparato.
 *
 * Quién es quién lo dice el ACTA, y nada más:
 *   · a quién se manda: los miembros con llave de cifrado, menos yo, los servicios (`cn`) y la
 *     maestra de una bóveda (no es un aparato).
 *   · de quién se acepta: un miembro, y solo si la llave que selló el sobre es SU llave del
 *     acta. El saludo del transporte no autentica; el sobre sí (lo armó quien tiene la privada).
 *
 * El protocolo es el del messenger, tal cual: `{ type: 'DM', mid, text, ts, file?, ctx?, re? }` y el acuse
 * `{ type: 'DM_ACK', id }`. Va sellado con el sobre de persona a persona (`@dotrino/identity/e2e`)
 * y la marca `messenger`, que es la que el messenger abre. Por pubkey, así que si el teléfono
 * está apagado espera en la cola del proxio (24 h, hasta 8 MB) y lo despierta el timbre.
 *
 * Sin estado en disco: lo que llega se le entrega a quien arrancó el agente (`onMessage`).
 *
 * RESPONDER A UN MENSAJE (dueño, 2026-12-06: «que pueda responderle en el messenger y que el
 * terminal sepa coherentemente a qué sesión va la respuesta»). Lo que sale lleva `ctx: { title }`,
 * de dónde viene (la consola: el messenger lo enseña encima de la burbuja), y la respuesta lleva
 * `re: <mid>`, el mensaje al que contesta. Quién manda guarda qué era cada `mid`; al teléfono no le
 * hace falta saber nada más.
 *
 * VARIOS CHATS DESDE UN MISMO APARATO (dueño, 2026-12-11: «mejor que se cree un chat»). Un aparato
 * que habla por varias personas (el agente de WhatsApp) manda `chat: { id, title }`: el messenger
 * abre un hilo por `id` con ese título, y lo que el dueño escribe ahí vuelve con el mismo `chat`.
 * Sin `chat`, el hilo es el del aparato, como siempre.
 */
import { samePubkey } from '@dotrino/identity/acta'

/** La marca del sobre: la del messenger, que es quien enseña estos mensajes. */
export const OWN_APP = 'messenger'
export const DM = 'DM'
/** Un aparato pide el archivo de un mensaje que no tiene (`{ type, id }`), y la respuesta (`{ type, id, file }`). */
export const FILE_ASK = 'FILE_ASK'
export const FILE_GIVE = 'FILE_GIVE'
export const DM_ACK = 'DM_ACK'

/**
 * @typedef {{ pub: string, encPub?: string, label?: string, cn?: string, caps?: string[], vault?: string }} Member
 * @typedef {{ name: string, mime: string, data: Uint8Array, w?: number, h?: number }} OwnFile
 * @typedef {{ id: string, from: string, label: string | null, text: string, ts: number, file: OwnFile | null, queued: boolean, re: string | null, chat: OwnChat | null }} OwnMessage
 * @typedef {{ title: string }} OwnContext
 * @typedef {{ id: string, title: string }} OwnChat
 */

/** @type {(code: string, message: string) => Error & { code: string }} */
const fail = (code, message) => Object.assign(new Error(message), { code })

/**
 * El aviso que recibe un aparato cuando su archivo no salió: qué archivo, cuánto pesa y por qué
 * (el `code` del pilar, que se puede buscar). Lleva el texto que acompañaba al archivo.
 * @param {string} text @param {OwnFile} file @param {Error & { code?: string }} e
 */
export function failureNotice (text, file, e) {
  const mb = (file.data.byteLength / 1048576).toFixed(1)
  const why = e.code || e.message || 'send-failed'
  const lines = [`⚠ No te llegó «${file.name}» (${mb} MB): falló el transporte (${why}).`, `⚠ «${file.name}» (${mb} MB) did not reach you: the transport failed (${why}).`]
  if (text) lines.push('', text)
  return lines.join('\n')
}

/**
 * Los aparatos a los que se les puede escribir: miembros con llave de cifrado, que no son yo
 * ni un servicio. Lo que no tiene `encPub` no puede abrir nada, así que no se cuenta.
 * @param {{ members?: Member[] } | null} acta
 * @param {string} myPub
 * @returns {Member[]}
 */
export function ownRecipients (acta, myPub) {
  if (!acta) return []
  // La MAESTRA de una bóveda no es un aparato: la nombra su llave de comunicación (`cn: 'vault'`,
  // campo `vault`). Solo sella el acta; un mensaje a ella el proxio lo repartiría a todos los
  // aparatos con papel, por duplicado y con un sobre que ninguno abre.
  const masters = (acta.members || []).filter((m) => m?.cn === 'vault' && typeof m.vault === 'string').map((m) => /** @type {string} */ (m.vault))
  return (acta.members || []).filter((m) => m && typeof m.pub === 'string' && typeof m.encPub === 'string' && m.encPub &&
    !m.cn && !samePubkey(m.pub, myPub) && !masters.some((v) => samePubkey(v, m.pub)))
}

/**
 * Lo que llega, ya abierto: un DM válido o null. El archivo viaja como bytes; lo que no tenga
 * la forma se descarta entero (un pie de foto sin la foto no es el mensaje).
 * @param {any} p
 * @returns {{ mid: string, text: string, ts: number, file: OwnFile | null, re: string | null, chat: OwnChat | null } | null}
 */
export function validDm (p) {
  if (!p || p.type !== DM || typeof p.text !== 'string') return null
  /** @type {OwnFile | null} */
  let file = null
  if (p.file !== undefined) {
    const f = p.file
    if (!f || !(f.data instanceof Uint8Array) || f.data.length === 0) return null
    const mime = typeof f.mime === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(f.mime) ? f.mime.toLowerCase() : 'application/octet-stream'
    file = { name: typeof f.name === 'string' ? f.name : 'archivo', mime, data: f.data, w: Number(f.w) || 0, h: Number(f.h) || 0 }
  }
  // Un `chat` que no se entiende no se ignora: lo escrito para una persona acabaría en otro sitio.
  const chat = p.chat === undefined ? null : readChat(p.chat)
  if (p.chat !== undefined && !chat) return null
  return {
    mid: typeof p.mid === 'string' && p.mid ? p.mid : globalThis.crypto.randomUUID(),
    text: p.text.slice(0, 20000),
    ts: Number(p.ts) || Date.now(),
    file,
    re: typeof p.re === 'string' && p.re && p.re.length <= 64 ? p.re : null,
    chat
  }
}

/**
 * El chat de un mensaje: su id (hasta 64 caracteres visibles, sin espacios) y su título.
 * @param {unknown} raw @returns {OwnChat | null}
 */
export function readChat (raw) {
  const c = /** @type {{ id?: unknown, title?: unknown } | null} */ (raw)
  if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !/^[\x21-\x7e]{1,64}$/.test(c.id)) return null
  const title = typeof c.title === 'string' ? c.title.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : ''
  return { id: c.id, title: title || c.id }
}

/**
 * De dónde viene lo que se manda, para enseñarlo encima de la burbuja. Un título vacío no es un
 * contexto: se lanza, no se manda un `ctx` que el messenger pintaría en blanco.
 * @param {unknown} ctx @returns {OwnContext | null}
 */
export function validCtx (ctx) {
  if (ctx === undefined || ctx === null) return null
  const title = typeof ctx === 'object' && typeof (/** @type {any} */ (ctx)).title === 'string' ? (/** @type {any} */ (ctx)).title.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : ''
  if (!title) throw fail('bad-request', 'send: ctx needs a title')
  return { title }
}

/**
 * HASTA QUE EL APARATO DIGA «RECIBIDO» (dueño, 2026-12-06: la tablet recibió un video y el
 * siguiente se quedó a medias). Que el mensaje salga no quiere decir que llegue: el proxio lo
 * entrega en vivo y ya no lo guarda, y si el teléfono muere a mitad (Android lo mató por memoria
 * con las partes en RAM) se pierde para siempre. Por eso lo que no se acusa se manda otra vez, por
 * pubkey: si el aparato está apagado espera en la cola del proxio. El otro lado descarta el
 * repetido por su `mid` y lo acusa igual.
 *
 * LA ESPERA ES LA DE VERDAD, no la optimista (0.43.1). Por el proxio la tablet recibía a unos
 * 80 KB/s (un video de 2 MB tardó 26 s), y con 30 s + 5 s/MB el reintento saltaba cuando el
 * original todavía iba llegando: tres videos a la vez subieron 158 MB al proxio, cada reintento
 * hacía más lento al anterior y el siguiente reintento llegaba antes. Ahora se cuenta a 20 s por MB
 * (≈50 KB/s) y con TODO lo que sigue sin acusar para ese aparato, que comparte el mismo camino. Se
 * duplica en cada intento.
 */
export const ACK_WAIT_MS = 60_000
export const ACK_WAIT_PER_MB_MS = 20_000
export const ACK_TRIES = 5

/** @param {Record<string, unknown>} payload @returns {number} los bytes del archivo, o 0 */
const fileBytes = (payload) => {
  const f = /** @type {{ data?: Uint8Array } | undefined} */ (payload.file)
  return f?.data?.length || 0
}
/** @param {number} bytes lo que hay en camino a ese aparato @returns {number} */
const ackWaitFor = (bytes) => ACK_WAIT_MS + Math.ceil(bytes / (1024 * 1024)) * ACK_WAIT_PER_MB_MS

/**
 * Engancha los mensajes entre aparatos a un agente ya conectado.
 *
 * @param {object} args
 * @param {any} args.client               el `WebSocketProxyClient` del agente, ya con `sealing` puesto
 * @param {string} args.myPub             la llave de este aparato
 * @param {() => ({ members?: Member[] } | null)} args.acta   el acta de confianza del agente
 * @param {() => Promise<boolean>} args.catchUp  trae el acta ya; true si avanzó (un aparato recién emparejado)
 * @param {(pub: string) => boolean} [args.isBlocked]
 * @param {(m: OwnMessage) => void} [args.onMessage]
 * @param {(id: string, from: string) => void} [args.onAck]
 * @param {(line: string) => void} [args.warn]
 * @param {import('./sent-files.js').SentFileStore | null} [args.sentFiles]  lo mandado, para darlo a quien lo pida (`FILE_ASK`)
 * @param {{ set: (f: () => void, ms: number) => any, clear: (t: any) => void }} [args.timers]  solo para las pruebas
 */
export function ownMessages ({ client, myPub, acta, catchUp, isBlocked = () => false, onMessage, onAck, warn = () => {}, sentFiles = null, timers = { set: setTimeout, clear: clearTimeout } }) {
  /** Lo mandado y todavía sin acuse, por `<mid>|<pub>`. @type {Map<string, { timer: any, pub: string, bytes: number, m: Member, payload: Record<string, unknown> }>} */
  const unacked = new Map()
  const keyOf = (/** @type {string} */ id, /** @type {string} */ pub) => `${id}|${pub}`

  /**
   * POR PUBKEY, SIEMPRE. El proxio lo entrega a TODAS las sesiones vivas de ese aparato y, si no
   * hay ninguna, lo deja en su cola (24 h) y lo timbra. El camino más directo (CLAUDE.md, regla
   * dura) lo pone el pilar: desde proxy-client 0.58.0 lo que va por pubkey sale por el canal
   * directo si hay uno abierto con ese aparato, y si no lo abre por debajo.
   *
   * Antes se buscaba su token con `locate` y se mandaba a ESE token. `locate` se queda con el
   * primero que contesta, y al reabrir el messenger contestaba la página que se estaba cerrando:
   * el mensaje se iba a un token muerto y solo llegaba con el reenvío, un minuto después
   * (smoke:messenger-ladder, 2026-12-09).
   * @param {Member} m @param {Record<string, unknown>} payload
   */
  const deliver = (m, payload) => client.sendSealed([m.pub], payload, { peerEncPub: m.encPub, app: OWN_APP, id: payload.mid })

  /**
   * Vigila el acuse de `payload` en `m`; si no llega, lo manda otra vez.
   *
   * SOLO SI EL APARATO ESTÁ CONECTADO (dueño, 2026-12-13: un «archivo fantasma» al abrir el
   * messenger). Apagado, la primera copia ya lo espera en la cola del proxio y en el CDN de la
   * cuenta; reenviarla dejaba hasta cinco copias del mismo archivo por aparato, y al encenderlo las
   * bajaba todas. Apagado se sigue mirando, sin mandar nada.
   * @param {Member} m @param {Record<string, unknown>} payload @param {number} tryNo
   */
  const watch = (m, payload, tryNo) => {
    const key = keyOf(/** @type {string} */ (payload.mid), m.pub)
    let inFlight = fileBytes(payload)
    for (const [k, w] of unacked) if (k !== key && w.pub === m.pub) inFlight += w.bytes
    const wait = ackWaitFor(inFlight) * 2 ** (tryNo - 1)
    const timer = timers.set(async () => {
      if (!unacked.has(key)) return
      if (tryNo >= ACK_TRIES) {
        unacked.delete(key)
        warn(`own message ${payload.mid} to ${m.label || m.pub.slice(0, 12)} was never acknowledged after ${ACK_TRIES} tries`)
        // UN ARCHIVO QUE NUNCA SE ACUSÓ TAMPOCO QUEDA MUDO (dueño, 2026-12-16): cada reenvío ya subió
        // de escalón en el pilar; si ni así llegó, el aparato recibe el aviso de que no le llegó.
        if (payload.file) await tellFailed(m, payload, Object.assign(new Error('never-acknowledged'), { code: 'never-acknowledged' }))
        return
      }
      try { if (await client.locate(m.pub, { app: OWN_APP })) { if (unacked.has(key)) await deliver(m, payload) } }
      catch (e) { warn(`own message ${payload.mid} resend failed: ${/** @type {Error} */ (e).message}`) }
      if (unacked.has(key)) watch(m, payload, tryNo + 1)
    }, wait)
    timer?.unref?.()
    unacked.set(key, { timer, pub: m.pub, bytes: fileBytes(payload), m, payload })
  }

  /**
   * Avisa al aparato de que su archivo no le llegó (`failureNotice`), en el mismo hilo.
   * @param {Member} m @param {Record<string, unknown>} payload @param {Error & { code?: string }} e
   */
  const tellFailed = async (m, payload, e) => {
    const file = /** @type {OwnFile} */ (payload.file)
    /** @type {Record<string, unknown>} */
    const notice = { type: DM, mid: globalThis.crypto.randomUUID(), text: failureNotice(/** @type {string} */ (payload.text || ''), file, e), ts: Date.now() }
    if (payload.ctx) notice.ctx = payload.ctx
    if (payload.chat) notice.chat = payload.chat
    try { await deliver(m, notice); watch(m, notice, 1) }
    catch (e2) { warn(`own failure notice to ${m.label || m.pub.slice(0, 12)} failed too: ${/** @type {Error} */ (e2).message}`) }
  }

  // LO QUE FALLA DESPUÉS DE SALIR TAMBIÉN SE DICE (dueño, 2026-12-15: el túnel vuelve «solamente si
  // al fallar subiera de escalón y no fallara silenciosamente»). El pilar reenvía por el siguiente
  // escalón cuando el aparato no pudo bajar el archivo (`transport_step_failed`, se apunta); si ya no
  // queda escalón (`send_failed`), al aparato le llega el aviso de que no le llegó.
  client.on?.('error', (/** @type {any} */ ev) => {
    if (ev?.type === 'transport_step_failed') {
      warn(`own message ${ev.id || '?'}: the ${ev.step} step failed${ev.remote ? ' on the receiving side' : ''} (${ev.code}); trying the next one`)
      return
    }
    if (ev?.type !== 'send_failed' || typeof ev.id !== 'string') return
    for (const [key, w] of unacked) {
      if (!key.startsWith(`${ev.id}|`) || !samePubkey(w.pub, ev.to)) continue
      unacked.delete(key)
      timers.clear(w.timer)
      warn(`own message ${ev.id} to ${w.m.label || w.pub.slice(0, 12)} did not get there (${ev.code})`)
      if (w.payload.file) tellFailed(w.m, w.payload, Object.assign(new Error(ev.code), { code: ev.code }))
    }
  })

  /**
   * El miembro del acta que selló esto, o null. Si no está, se trae el acta una vez: el aparato
   * puede ser de hace un minuto.
   * @param {string | null} from @param {any} meta
   * @returns {Promise<Member | null>}
   */
  const senderOf = async (from, meta) => {
    const claimed = meta?.fromPubkey || (from && client.pubkeyOfToken?.(from)) || null
    const sealedBy = meta?.senderEncPub || null
    if (!claimed || !sealedBy) return null
    const look = () => ownRecipients(acta(), myPub).find((m) => samePubkey(m.pub, claimed)) || null
    let m = look()
    if (!m && await catchUp().catch(() => false)) m = look()
    if (!m || isBlocked(m.pub)) return null
    // El sobre lo armó quien tiene la privada de `sealedBy`: tiene que ser la de ESE miembro.
    if (!samePubkey(m.encPub, sealedBy)) { warn('own message sealed with a key that is not the sender\'s in the record: dropped'); return null }
    return m
  }

  /**
   * Lo que llega por el transporte. Devuelve true si era un mensaje entre aparatos (atendido o
   * descartado), para que el agente no lo mire más.
   * @param {string | null} from @param {any} payload @param {any} meta
   */
  const handle = async (from, payload, meta) => {
    if (!meta?.sealed || ![DM, DM_ACK, FILE_ASK].includes(payload?.type)) return false
    const m = await senderOf(from, meta)
    if (!m) return true
    // UN APARATO PIDE UN ARCHIVO QUE LE MANDÉ y no tiene (messenger ≥ 0.30.0): si sigue guardado, va
    // otra vez, solo a ese aparato.
    if (payload.type === FILE_ASK) {
      const id = payload.id
      if (typeof id !== 'string' || !id || id.length > 64 || !sentFiles) return true
      let f
      try { f = sentFiles.get(id) } catch (e) { warn(`could not read the kept file ${id}: ${/** @type {Error} */ (e).message}`); return true }
      if (!f) return true
      const give = { type: FILE_GIVE, id, file: { name: f.name, mime: f.mime, size: f.data.length, data: f.data, w: f.w || 0, h: f.h || 0 } }
      try { await client.sendSealed([m.pub], give, { peerEncPub: m.encPub, app: OWN_APP, quiet: true }) }
      catch (e) { warn(`could not give the file ${id} to ${m.label || m.pub.slice(0, 12)}: ${/** @type {Error} */ (e).message}`) }
      return true
    }
    if (payload.type === DM_ACK) {
      if (typeof payload.id === 'string') {
        const w = unacked.get(keyOf(payload.id, m.pub))
        if (w) { timers.clear(w.timer); unacked.delete(keyOf(payload.id, m.pub)) }
        onAck?.(payload.id, m.pub)
      }
      return true
    }
    const dm = validDm(payload)
    if (!dm) { warn('own message with an invalid shape: dropped'); return true }
    try { onMessage?.({ id: dm.mid, from: m.pub, label: m.label || null, text: dm.text, ts: dm.ts, file: dm.file, queued: !!meta.queued, re: dm.re, chat: dm.chat }) }
    catch (e) { warn('onMessage threw: ' + /** @type {Error} */ (e).message) }
    // El acuse sin timbre: el teléfono no tiene que sonar porque la PC dijo «recibido».
    client.sendSealed([m.pub], { type: DM_ACK, id: dm.mid }, { peerEncPub: m.encPub, app: OWN_APP, quiet: true })
      .catch((/** @type {Error} */ e) => warn('own ack failed: ' + e.message))
    return true
  }

  /**
   * Manda un mensaje a los aparatos de la cuenta. `to` elige a quién: la llave, el nombre del
   * acta; sin `to`, a todos. Lanza con `code` si no hay a quién (`no-devices`, `no-match`) o si
   * no salió para nadie (el `code` del primero). El tope de tamaño es del CAMINO de cada aparato
   * (`@dotrino/proxy-client`): 8 MB si espera en la cola (`too-big-for-queue`), 25 MB por el
   * proxio en vivo (`too-big-for-relay`), sin tope por el canal directo. Por eso se mira aparato
   * por aparato: lo que no cabe en la cola de uno apagado sí sale para otro conectado.
   *
   * `mid`: el id del mensaje, si quien manda tiene que conocerlo ANTES de que salga (0.47.0): el
   * terminal apunta de qué consola sale, y mandar a once aparatos tarda más de lo que tarda el dueño en
   * contestar desde el primero. Sin `mid`, se inventa uno.
   * @param {{ text?: string, file?: OwnFile | null, to?: string | null, ctx?: OwnContext | null, chat?: OwnChat | null, mid?: string | null }} msg
   * @returns {Promise<{ id: string, sentTo: Array<{ pub: string, label: string | null }>, failed: Array<{ pub: string, label: string | null, code: string, error: string }> }>}
   */
  const send = async ({ text = '', file = null, to = null, ctx = null, chat = null, mid = null }) => {
    const context = validCtx(ctx)
    const room = chat === null ? null : readChat(chat)
    if (chat !== null && !room) throw fail('bad-request', 'send: chat needs an id of 1 to 64 visible characters')
    if (mid !== null && (typeof mid !== 'string' || !mid || mid.length > 64)) throw fail('bad-request', 'send: mid must be a string of 1 to 64 characters')
    if (typeof text !== 'string') throw fail('bad-request', 'send: text must be a string')
    if (!text && !file) throw fail('bad-request', 'send: nothing to send (text or file)')
    let all = ownRecipients(acta(), myPub)
    if (!all.length && await catchUp().catch(() => false)) all = ownRecipients(acta(), myPub)
    if (!all.length) throw fail('no-devices', 'there is no other device in the record to send to')
    const wanted = to ? all.filter((m) => m.pub === to || (m.label || '').toLowerCase() === String(to).toLowerCase()) : all
    if (!wanted.length) throw fail('no-match', `no device in the record matches "${to}"`)
    const id = mid || globalThis.crypto.randomUUID()
    /** @type {Record<string, unknown>} */
    const payload = { type: DM, mid: id, text, ts: Date.now() }
    // `size`: quien recibe compara con lo que le llegó y dice si está incompleto (messenger ≥ 0.28.0).
    if (file) payload.file = { name: file.name, mime: file.mime, size: file.data.length, data: file.data, w: file.w || 0, h: file.h || 0 }
    // Guardado 7 días (cifrado) para el aparato que no lo reciba y lo pida (`FILE_ASK`).
    if (file && sentFiles) {
      try { sentFiles.put(id, file) } catch (e) { warn(`could not keep the file of ${id} for whoever asks: ${/** @type {Error} */ (e).message}`) }
    }
    if (context) payload.ctx = context
    if (room) payload.chat = room
    const sentTo = []
    const failed = []
    for (const m of wanted) {
      try {
        await deliver(m, payload)
        sentTo.push({ pub: m.pub, label: m.label || null })
        watch(m, payload, 1)
      } catch (thrown) {
        const e = /** @type {Error & { code?: string }} */ (thrown)
        failed.push({ pub: m.pub, label: m.label || null, code: e.code || 'send-failed', error: e.message })
        // SI EL ARCHIVO NO SALE, EL APARATO SE ENTERA (dueño, 2026-12-15: «si falla el transporte
        // debería notificar a messenger»). Un texto corto sí cabe por el proxio aunque el camino
        // del archivo (buzón, TURN) esté caído; en el mismo hilo y con el mismo contexto.
        if (file) await tellFailed(m, payload, e)
      }
    }
    if (!sentTo.length) throw fail(failed[0]?.code || 'send-failed', failed[0]?.error || 'could not send to any device')
    return { id, sentTo, failed }
  }

  /** Los aparatos a los que se puede escribir, para enseñarlos. */
  const devices = () => ownRecipients(acta(), myPub).map((m) => ({ pub: m.pub, label: m.label || null }))

  /** Lo que sigue esperando acuse: `[{ id, pub }]`. */
  const pending = () => [...unacked.keys()].map((k) => { const i = k.indexOf('|'); return { id: k.slice(0, i), pub: k.slice(i + 1) } })

  /** Deja de vigilar acuses (al parar el agente). */
  const close = () => { for (const w of unacked.values()) timers.clear(w.timer); unacked.clear() }

  /** ¿Este token es de un aparato de la cuenta? Para aceptarle un canal directo. @param {string} token */
  const isOwnToken = (token) => {
    const pub = client.pubkeyOfToken?.(token)
    return !!pub && ownRecipients(acta(), myPub).some((m) => samePubkey(m.pub, pub))
  }

  return { handle, send, devices, pending, close, isOwnToken }
}
