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
 * El protocolo es el del messenger, tal cual: `{ type: 'DM', mid, text, ts, file? }` y el acuse
 * `{ type: 'DM_ACK', id }`. Va sellado con el sobre de persona a persona (`@dotrino/identity/e2e`)
 * y la marca `messenger`, que es la que el messenger abre. Por pubkey, así que si el teléfono
 * está apagado espera en la cola del proxio (24 h, hasta 8 MB) y lo despierta el timbre.
 *
 * Sin estado en disco: lo que llega se le entrega a quien arrancó el agente (`onMessage`).
 */
import { samePubkey } from '@dotrino/identity/acta'

/** La marca del sobre: la del messenger, que es quien enseña estos mensajes. */
export const OWN_APP = 'messenger'
export const DM = 'DM'
export const DM_ACK = 'DM_ACK'

/**
 * @typedef {{ pub: string, encPub?: string, label?: string, cn?: string, caps?: string[], vault?: string }} Member
 * @typedef {{ name: string, mime: string, data: Uint8Array, w?: number, h?: number }} OwnFile
 * @typedef {{ id: string, from: string, label: string | null, text: string, ts: number, file: OwnFile | null, queued: boolean }} OwnMessage
 */

/** @type {(code: string, message: string) => Error & { code: string }} */
const fail = (code, message) => Object.assign(new Error(message), { code })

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
 * @returns {{ mid: string, text: string, ts: number, file: OwnFile | null } | null}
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
  return {
    mid: typeof p.mid === 'string' && p.mid ? p.mid : globalThis.crypto.randomUUID(),
    text: p.text.slice(0, 20000),
    ts: Number(p.ts) || Date.now(),
    file
  }
}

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
 */
export function ownMessages ({ client, myPub, acta, catchUp, isBlocked = () => false, onMessage, onAck, warn = () => {} }) {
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
    if (!meta?.sealed || (payload?.type !== DM && payload?.type !== DM_ACK)) return false
    const m = await senderOf(from, meta)
    if (!m) return true
    if (payload.type === DM_ACK) {
      if (typeof payload.id === 'string') onAck?.(payload.id, m.pub)
      return true
    }
    const dm = validDm(payload)
    if (!dm) { warn('own message with an invalid shape: dropped'); return true }
    try { onMessage?.({ id: dm.mid, from: m.pub, label: m.label || null, text: dm.text, ts: dm.ts, file: dm.file, queued: !!meta.queued }) }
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
   * @param {{ text?: string, file?: OwnFile | null, to?: string | null }} msg
   * @returns {Promise<{ id: string, sentTo: Array<{ pub: string, label: string | null }>, failed: Array<{ pub: string, label: string | null, code: string, error: string }> }>}
   */
  const send = async ({ text = '', file = null, to = null }) => {
    if (typeof text !== 'string') throw fail('bad-request', 'send: text must be a string')
    if (!text && !file) throw fail('bad-request', 'send: nothing to send (text or file)')
    let all = ownRecipients(acta(), myPub)
    if (!all.length && await catchUp().catch(() => false)) all = ownRecipients(acta(), myPub)
    if (!all.length) throw fail('no-devices', 'there is no other device in the record to send to')
    const wanted = to ? all.filter((m) => m.pub === to || (m.label || '').toLowerCase() === String(to).toLowerCase()) : all
    if (!wanted.length) throw fail('no-match', `no device in the record matches "${to}"`)
    const id = globalThis.crypto.randomUUID()
    /** @type {Record<string, unknown>} */
    const payload = { type: DM, mid: id, text, ts: Date.now() }
    if (file) payload.file = { name: file.name, mime: file.mime, data: file.data, w: file.w || 0, h: file.h || 0 }
    const sentTo = []
    const failed = []
    for (const m of wanted) {
      try {
        await client.sendSealed([m.pub], payload, { peerEncPub: m.encPub, app: OWN_APP })
        sentTo.push({ pub: m.pub, label: m.label || null })
      } catch (thrown) {
        const e = /** @type {Error & { code?: string }} */ (thrown)
        failed.push({ pub: m.pub, label: m.label || null, code: e.code || 'send-failed', error: e.message })
      }
    }
    if (!sentTo.length) throw fail(failed[0]?.code || 'send-failed', failed[0]?.error || 'could not send to any device')
    return { id, sentTo, failed }
  }

  /** Los aparatos a los que se puede escribir, para enseñarlos. */
  const devices = () => ownRecipients(acta(), myPub).map((m) => ({ pub: m.pub, label: m.label || null }))

  return { handle, send, devices }
}
