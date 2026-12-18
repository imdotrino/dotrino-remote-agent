/**
 * agent.js — lado del AGENTE (Node) de `@dotrino/remote-agent`.
 *
 * Abre sesiones cifradas punto a punto SOLO para dispositivos enlazados al mismo
 * vault. Puede correr en CUALQUIER máquina: se enrola con el vault como un
 * dispositivo más (ver link.js), así que NO necesita la maestra — solo su propia
 * sub-clave `D` + `cert` y la pública maestra pineada (`iss`).
 *
 * Autorización = el vault. Cada `ra.hs` llega firmado por la `D` del cliente con su
 * `cert`; el agente verifica la cadena `D_cliente ← maestra` (misma maestra que la
 * suya) con `verifyChain`. Ambas puntas son peers certificados por el mismo vault;
 * ninguna tiene la clave maestra. El ack lo firma el agente con SU `D` y adjunta su
 * `cert`, para que el cliente compruebe que habla con un agente que el vault certificó
 * (anti-MITM del relay).
 *
 * Transporte = el proxy (`@dotrino/proxy-client`): el agente se identifica bajo SU
 * pubkey y el cliente lo direcciona por ella. Revocación: refresca la lista del vault
 * por el proxy; si está offline, usa la última cacheada + el TTL del cert acota el
 * riesgo. Los payloads de dominio viajan cifrados E2E (../e2e.js) dentro del tipo
 * `DATA` genérico — el agente NO sabe nada de PTY ni de IA.
 */
import { capOwnLog } from './logcap.js'
import fs from 'node:fs'
import path from 'node:path'
import { verifyChain, signWithDevice, verifyDeviceSig, pubkeyId, keyLabel } from '@dotrino/identity/capabilities'
import { sealersOf, memberCan, checkVaultReply } from '@dotrino/identity/acta'
import { sendToVault, acceptReply } from '@dotrino/identity/vault-seal'
import { adoptRecord } from './record.js'
import { canGreet, missingCaps } from './membership.js'
import { hasOwnProfile, openOwnVault } from './own-profile.js'
import { installNodeGlobals } from '../node-globals.js'
import { makeEphemeral, deriveKey, seal, open } from '../e2e.js'
import { makeCatchUp, makeThrottle } from './catch-up.js'
import { ownMessages, FILE_ASK } from './own.js'
import { sentFileStore } from './sent-files.js'

/** Fallos de `verifyChain` que un acta más nueva no arregla: el saludo no prueba ni quién lo firmó. */
const PRE_AUTH = new Set(['shape', 'no-device-pubkey', 'bad-action-signature', 'cert-device-mismatch'])
import { HS, ACK, DATA, PING, PONG, ERROR, VMSG, SIGN_SCOPE, SESSION_TTL_MS, SESSION_GONE_MS, REVOKE_REFRESH_MS, DEFAULT_PROXY } from '../protocol.js'
import { loadLink, saveLink, dataDir, renewalReason, storeRenewedCert } from './link.js'
import { linkTransport } from './transport.js'
import { declare } from '@dotrino/compat'
import { VAULT_PROTOCOL, VAULT_SPEAKS } from '@dotrino/vault/protocol'
/** @typedef {import('./shapes.js').DotrinoActa} DotrinoActa */

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

/** Sesión cifrada con un dispositivo cliente. La app recibe esto en `onSession`. */
export class AgentSession {
  /**
   * @param {{ sid: string, key: CryptoKey, from: string, device: string,
   *   send: (to: string, obj: object) => void, isDirect?: ((token: string) => boolean) | null }} o
   */
  constructor ({ sid, key, from, device, send, isDirect = null }) {
    this.sid = sid
    this.key = key
    this.from = from                  // token del cliente en el proxy
    this.device = device              // pubkey del dispositivo cliente
    this._send = send                 // (to, obj) => void
    this._isDirect = isDirect         // (token) => boolean, o null si el transporte no lo sabe
    /** @type {{ message: Array<(msg: any) => void>, close: Array<() => void> }} */
    this._h = { message: [], close: [] }
    this._closed = false
    /** @type {Promise<void> | undefined} */
    this._out = undefined
    /** @type {Promise<void> | undefined} */
    this._in = undefined
    /** Cuándo caduca sin mensajes (ms epoch). Lo pone el agente. */
    this._exp = 0
    /**
     * El nonce del papel del cliente, para cortarla si se revoca.
     * @type {string | null}
     */
    this._certNonce = null
    /**
     * El cliente se desconectó: se le espera hasta que salte.
     * @type {ReturnType<typeof setTimeout> | null}
     */
    this._gone = null
  }

  /**
   * Envía un payload de dominio cifrado al cliente.
   * @param {unknown} payload
   * @returns {Promise<void>}
   */
  send (payload) {
    if (this._closed) return Promise.resolve()
    // SALEN EN EL ORDEN EN QUE SE PIDIERON. Cifrar tarda según el tamaño: sin esta cola, un
    // mensaje pequeño adelantaba a uno grande pedido antes (en la terminal, lo que la consola
    // pintaba llegaba antes que su pantalla inicial, y esta lo tapaba después).
    const sealed = seal(this.key, payload).catch(() => null)
    this._out = (this._out || Promise.resolve()).then(() => sealed).then((env) => {
      if (env && !this._closed) this._send(this.from, { type: DATA, sid: this.sid, env })
    })
    return this._out
  }

  /**
   * ¿VA YA POR EL CANAL DIRECTO (WebRTC) lo que se le mande a este cliente? Mientras sea
   * `false`, cada `send` da la vuelta por el proxio. Sirve para que la app decida qué manda
   * YA y qué puede esperar: nunca para dejar de mandar (subir de escalón no bloquea).
   */
  direct () {
    if (this._closed || !this._isDirect) return false
    try { return !!this._isDirect(this.from) } catch (_) { return false }
  }

  /**
   * Espera a que abra el canal directo, como mucho `ms`. Resuelve `true` si abrió y `false`
   * si se acabó el plazo o la sesión se cerró — en los dos casos se sigue, por donde haya.
   */
  /** @param {number} [ms] @returns {Promise<boolean>} */
  whenDirect (ms = 8000) {
    return new Promise((resolve) => {
      const until = Date.now() + ms
      const look = () => {
        if (this.direct()) return resolve(true)
        if (this._closed || Date.now() >= until) return resolve(false)
        const t = setTimeout(look, 100)
        t.unref?.()
      }
      look()
    })
  }

  /**
   * @param {'message' | 'close'} ev  `message` recibe lo que mandó el cliente, ya descifrado
   * @param {(msg?: any) => void} cb
   * @returns {this}
   */
  on (ev, cb) { this._h[ev]?.push(cb); return this }

  /** Lo que llega se entrega en el orden en que llegó, tarde lo que tarde en descifrarse cada uno. */
  /** @param {{ iv: string, ct: string }} env */
  /** @param {any} env @param {() => void} [onOpen]  solo si el sobre abre, antes de repartirlo */
  _ingest (env, onOpen) {
    const opened = open(this.key, env).then((msg) => ({ msg }), () => null)
    this._in = (this._in || Promise.resolve()).then(() => opened).then((r) => {
      if (!r) return
      if (onOpen) onOpen()
      for (const h of this._h.message) { try { h(r.msg) } catch (_) {} }
    })
    return this._in
  }

  close () {
    if (this._closed) return
    this._closed = true
    if (this._gone) clearTimeout(this._gone)
    for (const h of this._h.close) { try { h() } catch (_) {} }
  }
}

/**
 * Arranca el agente. Devuelve `{ machine, machineId, master, client, reportIncident, isBlocked, checkCap, record, sendOwn, ownDevices, close }`.
 *
 * @param {object} [opts]
 * @param {string} [opts.label]       qué agente es (`terminal-agent`, `ia-agent`…): lo contesta el pong
 *   para que las apps lo encuentren (`probeAgents`). El nombre del acta es del dueño.
 * @param {string} [opts.proxyUrl]    default wss://proxy.dotrino.com.
 * @param {string} [opts.dir]         dir del enlace (default dataDir()).
 * @param {import('./link.js').AgentLink | null} [opts.link]  enlace ya cargado (override de dir).
 * @param {(session:AgentSession)=>void} [opts.onSession]  cada handshake exitoso abre una sesión.
 * @param {()=>void} [opts.onRevoked] se llamó al auto-borrarse por revocación.
 * @param {(o: { machine: string, machineId: string, master: string }) => void} [opts.onReady]   agente listo y escuchando.
 * @param {boolean} [opts.quiet]      sin logs.
 * @param {number} [opts.sessionGoneMs]  cuánto se espera a un cliente cuya conexión se fue (`SESSION_GONE_MS`).
 * @param {number} [opts.sessionTtlMs]   cuánto dura una sesión sin mensajes (`SESSION_TTL_MS`, 30 min).
 * @param {number} [opts.netLogMs]    cada cuánto van al log las estadísticas de red (5 min).
 * @param {import('@dotrino/proxy-client').WebSocketProxyClient} [opts.client]  transporte ya conectado (SOLO pruebas).
 * @param {string} [opts.product]     qué producto es (`accounts`, `terminal-agent`…), para el anuncio a la bóveda.
 * @param {string} [opts.version]     su versión. Sin `product`/`version` se anuncia como `remote-agent`.
 * @param {(m: import('./own.js').OwnMessage) => void} [opts.onOwnMessage]  un mensaje de otro aparato de la
 *   cuenta (own.js): ya autenticado contra el acta y con su acuse mandado.
 * @param {(id: string, from: string) => void} [opts.onOwnAck]  un aparato de la cuenta acusó un mensaje de `sendOwn`.
 * @param {string[]} [opts.needs]     los permisos del acta que necesita, además de `sign`, que lo
 *   añade este pilar: sin él no se abre ninguna sesión (`@dotrino/compat` ≥ 0.5.0). Desde 0.38.0
 *   también se EXIGEN a quien saluda: un aparato sin ellos no abre sesión (`missing-cap`), y si
 *   se los quitan con la sesión abierta, se le cierra.
 *
 * Devuelve además el **`client`** (el `WebSocketProxyClient` ya conectado e
 * identificado bajo la pubkey de esta máquina). Se expone a propósito: un agente
 * que necesite algo más del transporte —anunciarse en un canal, por ejemplo— debe
 * reusar ESTA conexión y no abrir otra. Dos conexiones del mismo aparato al proxy
 * son dos identidades de transporte, dos `identify` y dos colas: exactamente el
 * lío que este middleware existe para evitar.
 */
export async function startRemoteAgent (opts = {}) {
  const dir = opts.dir || dataDir()
  const loaded = opts.link || loadLink(dir)
  if (!loaded?.device?.privateJwk || !loaded?.cert || !loaded?.iss) {
    throw new Error('this machine is not linked: enroll your agent first')
  }
  /**
   * LA BÓVEDA DEL PERFIL PROPIO (`own-profile.js`), si esta carpeta la tiene: el agente es la
   * bóveda de su perfil. Corre en este proceso mientras vive el agente, y se abre ANTES de
   * conectar, porque el agente le pregunta (acta, papel) al arrancar.
   */
  const ownVault = !opts.link && hasOwnProfile(dir)
    ? await openOwnVault({
      dir, product: opts.product || 'remote-agent', version: opts.version || PKG_VERSION, proxyUrl: opts.proxyUrl,
      log: opts.quiet ? () => {} : (/** @type {any[]} */ ...a) => console.log('[remote-agent]', ...a)
    })
    : null
  // El registro (`agent.log`, la salida de este proceso) no crece sin tope: ver `logcap.js`.
  if (!opts.link) capOwnLog()
  try {
    return await runRemoteAgent(opts, dir, loaded, ownVault)
  } catch (e) { ownVault?.close(); throw e }
}

/**
 * @param {Parameters<typeof startRemoteAgent>[0]} opts
 * @param {string} dir
 * @param {import('./link.js').AgentLink} loaded
 * @param {import('./own-profile.js').OwnVault | null} ownVault
 */
async function runRemoteAgent (opts = {}, dir, loaded, ownVault) {
  const link = loaded
  const MY_DECL = declare({
    product: opts.product || 'remote-agent', version: opts.version || PKG_VERSION,
    protocol: VAULT_PROTOCOL, speaks: VAULT_SPEAKS, needs: ['sign', ...(opts.needs || [])]
  })
  /** Lo que se exige a quien saluda, además de `sign` (`terminal`, `desktop`…). */
  const NEEDS = Object.freeze([...(opts.needs || [])])
  const master = /** @type {string} */ (link.iss)  // comprobado arriba
  const myPub = link.device.publickey
  const myId = await keyLabel(myPub)

  installNodeGlobals(dir)

  // sid -> AgentSession
  /** @type {Map<string, AgentSession>} */
  const sessions = new Map()
  const hasSessionFrom = (/** @type {string} */ token) => { for (const s of sessions.values()) if (s.from === token) return true; return false }
  /** Lo pone own.js cuando está montado; hasta entonces, nadie es aparato de la cuenta. @type {(token: string) => boolean} */
  let isOwnToken = () => false

  const proxyUrl = opts.proxyUrl || process.env.PROXY_URL || link.proxy || DEFAULT_PROXY
  // `client` inyectado: solo para las pruebas (transporte de mentira). En producción se
  // levanta el del ecosistema — no hay otro transporte.
  // EL TURN Y EL BUZÓN DEL PERFIL (el proxio ya no da TURN ni lleva más de 768 KB): del cajón
  // `transport` de la bóveda, abierto con la llave de cifrado de este enlace. Un enlace propio
  // no tiene perfil del que sacarlo y sigue por directo y por el proxio.
  const transport = opts.client ? null : linkTransport(link)
  const client = opts.client || await (async () => {
    const [{ getWebSocketProxyClient }, { fileCdnStore }] = await Promise.all([
      import('@dotrino/proxy-client'), import('@dotrino/proxy-client/cdn-file')
    ])
    // SIEMPRE EL CAMINO MÁS DIRECTO: WebRTC encendido (si la máquina tiene con qué: el
    // pilar carga `@dotrino/webrtc` si está instalado, y si no sigue por el proxio).
    // Solo negocia canal directo quien YA tiene una sesión abierta o es un aparato de la
    // cuenta (own.js): negociar arranca DTLS/ICE/SCTP, y eso no lo dispara cualquiera que
    // conozca el token.
    const c = getWebSocketProxyClient({
      url: proxyUrl, autoReconnect: true,
      maxReconnectAttempts: 100000, reconnectDelay: 4000,
      acceptDirectFrom: (token) => hasSessionFrom(token) || isOwnToken(token),
      // LA ESCALERA COMPLETA (CLAUDE.md, regla dura 2026-12-08): Bluetooth y red local
      // encendidos; donde no hay con qué (BlueZ solo en Linux), el pilar sigue sin ellos.
      bluetooth: true, lan: true,
      // EL CDN DE LA CUENTA (proxy-client docs/cdn-de-la-cuenta.md, dueño 2026-12-11): todo aparato
      // Node guarda 7 días lo que manda sellado, y se lo vuelve a dar al aparato que no lo tenga.
      cdnStore: fileCdnStore(path.join(dir, 'cdn'))
    })
    if (transport) c.setTransport(transport)
    await c.connect()
    return c
  })()

  // LOS MENSAJES ENTRE APARATOS DE LA CUENTA (own.js) van sellados con el sobre de persona a
  // persona y la llave de cifrado de ESTA máquina, que es la que el acta tiene apuntada. Se pone
  // antes de identificarse: así `identify` anuncia la llave (`myEncPub`) y los demás la
  // encuentran. Lo que no va sellado (el saludo y la sesión, que cifran por su cuenta) sigue
  // igual: el cliente no exige sellado.
  if (link.enc?.publickey && link.enc?.privateJwk && !opts.client) {
    const [{ identitySealing, importEncPrivate }, { keyIdentity }] = await Promise.all([
      import('@dotrino/proxy-client'), import('@dotrino/identity/e2e')
    ])
    const privateKey = await importEncPrivate(link.enc.privateJwk)
    client.updateConfig({
      myEncPub: link.enc.publickey,
      sealing: identitySealing(keyIdentity({ encPub: link.enc.publickey, privateKey }), { app: 'messenger' }),
      // LAS SEÑALES POR LA RED LOCAL CON LOS DEMÁS APARATOS DE LA CUENTA (proxy-client
      // docs/senales-locales.md): cifradas con la llave de cifrado de esta máquina y la de cada
      // miembro del acta. Solo con el acta de confianza del enlace; sin ella, todo por el proxio.
      myEncPrivateKey: privateKey,
      accountMembers: () => (link.actaTrusted === true && Array.isArray(link.acta?.members) ? link.acta.members : [])
        .filter((/** @type {any} */ m) => m?.pub && m?.encPub)
        .map((/** @type {any} */ m) => ({ pub: m.pub, encPub: m.encPub }))
    })
  }

  // Identificarse bajo la pubkey de ESTA máquina (firmado con su D).
  const identify = async () => {
    if (!client.token) return
    // El sobre lo arma el pilar (`identifyAs`), que le pone el destinatario.
    await client.identifyAs({ publickey: myPub, sign: (/** @type {object} */ d) => signWithDevice({ privateJwk: link.device.privateJwk, data: d }) })
  }
  await identify()
  client.on('token', () => { identify().catch(() => {}) })

  // Bitácora persistente (sessions.log, JSONL): qué dispositivo abrió sesión y cuándo
  // — auditoría local si un dispositivo tuyo cae en malas manos.
  const sessionsLog = path.join(dir, 'sessions.log')
  const audit = (/** @type {string} */ op, /** @type {object} */ info = {}) => {
    try { fs.appendFileSync(sessionsLog, JSON.stringify({ ts: Date.now(), op, ...info }) + '\n') } catch (_) {}
  }

  const send = (/** @type {string} */ to, /** @type {object} */ obj) => { try { client.send(to, obj) } catch (e) { if (!opts.quiet) console.error('[remote-agent] send:', /** @type {Error} */ (e).message) } }

  /**
   * Petición firmada a la bóveda por el proxy, dirigida a su pubkey maestra. Es el
   * mismo sobre para todo (`data` firmado con la D + el cert de esta máquina): lo
   * comparten el refresco de revocaciones y la renovación del cert.
   */
  /**
   * @param {string} sendType @param {string} okType @param {object} payload @param {number} [timeoutMs]
   * @returns {Promise<any>} la respuesta de la bóveda; cada llamador lee sus campos con guardas
   */
  async function vaultRpc (sendType, okType, payload, timeoutMs = 15000) {
    // SELLADA (`dotrino-vault/docs/sealed-requests.md`): la petición entera a las bóvedas del
    // acta, y la respuesta a una llave de un solo uso (`rek`) que va dentro de lo firmado. Por
    // eso va por una conexión PROPIA y corta: el cliente compartido no puede abrir lo sellado a
    // una llave que no es la suya. Con `opts.client` (solo pruebas, una bóveda de mentira) va
    // por ese transporte tal cual.
    const { makeEncKeypair, WebSocketProxyClient } = await import('@dotrino/proxy-client')
    const rk = opts.client ? null : await makeEncKeypair()
    // QUÉ SOY Y QUÉ NECESITO DEL ACTA, dentro de lo firmado: la bóveda lo apunta y enseña lo que
    // falta en la fila de este aparato (dueño, 2026-10-27). `accounts` se pasó días sin `sign`,
    // renovando un papel que no le servía, sin que ninguna pantalla lo dijera.
    const data = { ...payload, ...(rk ? { rek: rk.encPub } : {}), v: MY_DECL }
    const { signature } = await signWithDevice({ privateJwk: link.device.privateJwk, data })
    const message = { type: sendType, data, signature, cert: link.cert }
    /** @type {any} */
    // `inbox: false`: una consulta, no el buzón del agente (si no, se tragaría lo que va a él).
    const via = opts.client || new WebSocketProxyClient({ url: proxyUrl, autoReconnect: false, inbox: false, myEncPrivateKey: rk?.privateKey })
    const warn = (/** @type {string} */ line) => { if (!opts.quiet) console.error('[remote-agent] ' + line) }
    try {
      if (!opts.client) await via.connect()
      return await new Promise((resolve, reject) => {
        // UN «NO» DE UNA BÓVEDA NO ES EL DE LA CUENTA (2026-12-07): la petición va a todas las
        // del acta, y una atrasada niega con «stale-record» un papel más nuevo que su acta
        // mientras otra al día contesta bien. Un error solo cierra la petición cuando han
        // fallado todas a las que se escribió; al vencer el plazo, se rechaza con el último.
        /** @type {number | null} */
        let expected = null
        /** @type {string[]} */
        const errors = []
        // El temporizador se LIMPIA al contestar (y no retiene el bucle de eventos):
        // sin eso, cada consulta al vault dejaba 15 s de espera pendiente y un proceso
        // corto que solo quería preguntar algo se quedaba colgado hasta que vencía.
        const done = (/** @type {(v: any) => void} */ fn, /** @type {unknown} */ v) => { off(); clearTimeout(timer); fn(v) }
        const off = via.on('message', (/** @type {any} */ _f, /** @type {any} */ p, /** @type {any} */ meta) => {
          if (p?.type === okType) {
            if (!opts.client && !acceptReply({ meta, type: okType, warn })) return
            done(resolve, p)
          } else if (p?.type === VMSG.ERROR) {
            errors.push(p.error)
            if (expected !== null && errors.length >= expected) done(reject, new Error(p.error))
          }
        })
        const timer = setTimeout(() => done(reject, new Error(errors.length ? errors[errors.length - 1] : 'timeout')), timeoutMs)
        timer.unref?.()
        if (opts.client) { via.sendByPubkey(master, message); expected = 1 }
        else {
          sendToVault(via, { dest: master, acta: /** @type {Parameters<typeof sendToVault>[1]['acta']} */ (/** @type {unknown} */ (link.acta || null)), payload: message, warn })
            .then((sent) => {
              expected = Math.max(1, sent?.sealed || 1)
              if (errors.length >= expected) done(reject, new Error(errors[errors.length - 1]))
            })
            .catch((e) => done(reject, e))
        }
      })
    } finally { if (!opts.client) { try { via.close() } catch (_) {} } }
  }

  // --- Revocación: refrescar la lista del vault por el proxy (best-effort) ---
  /** @type {Set<string>} */
  let revokedSet = new Set()
  // LOS BLOQUEADOS (dueño, 2026-10-07): un aprobador bloqueó a ese aparato tras un incidente.
  // No es una revocación —sigue en el acta, y se deshace en la bóveda—, así que va aparte y
  // viaja con la lista de revocados. Se PERSISTE en el enlace: con la bóveda apagada, el
  // agente tiene que seguir cerrándole la puerta a quien ya estaba bloqueado.
  /** @type {Set<string>} */
  let blockedSet = new Set(Array.isArray(link.blocked) ? link.blocked : [])
  async function refreshRevocations () {
    try {
      const res = await vaultRpc(VMSG.DEVICES, VMSG.DEVICES_RESULT, { op: 'devices', publickey: myPub, ts: Date.now() })
      revokedSet = new Set((res.revoked || []).map((/** @type {any} */ r) => r.nonce || r))
      if (Array.isArray(res.blocked)) takeBlocked(res.blocked)
      // El acta viaja con la lista. Apuntar su `seq` es lo que dispara la renovación en el
      // mismo tic si el dueño nos cambió los permisos.
      await recordActa(res.acta)
      evictOutsiders()
    } catch (e) {
      if (!opts.quiet) console.error('[remote-agent] could not refresh revocations (using cache):', /** @type {Error} */ (e).message)
    }
  }

  /** La lista nueva de bloqueados: se guarda, y a quien acaba de entrar en ella se le cierra la sesión. */
  /** @param {unknown[]} pubs */
  function takeBlocked (pubs) {
    const next = new Set(/** @type {string[]} */ (pubs.filter((p) => typeof p === 'string')))
    const same = next.size === blockedSet.size && [...next].every((p) => blockedSet.has(p))
    blockedSet = next
    if (same) return
    link.blocked = [...next]
    try { saveLink(dir, link) } catch (_) {}
    for (const [sid, s] of sessions) {
      if (!blockedSet.has(s.device)) continue
      s.close(); sessions.delete(sid)
      audit('session-blocked', { sid: sid.slice(0, 8) })
      if (!opts.quiet) console.log(`[remote-agent] session ${sid.slice(0, 8)} closed: that device is blocked`)
    }
  }

  /**
   * REPORTAR UN INCIDENTE sobre otro aparato de la cuenta (`about`, su pubkey): la bóveda lo
   * pone en la mesa de quien aprueba, que bloquea o ignora. Devuelve lo que contestó la
   * bóveda: `{ id, approvers, blocked }` (`id: null` si nadie aprueba o ya está bloqueado).
   * No decide nada aquí: un incidente es información, y el freno local es cosa de la app.
   */
  /** @param {{ kind: string, about: string, tries?: number | null }} o */
  async function reportIncident ({ kind, about, tries = null }) {
    if (typeof kind !== 'string' || !kind || typeof about !== 'string' || !about) throw new Error('reportIncident: kind and about are required')
    audit('incident', { kind, device: (await pubkeyId(about).catch(() => '')).slice(0, 8).toUpperCase(), tries })
    const res = await vaultRpc(VMSG.INCIDENT, VMSG.INCIDENT_RESULT, { op: 'incident', kind, about, tries, publickey: myPub, ts: Date.now() })
    return { id: res.id ?? null, approvers: res.approvers ?? 0, blocked: !!res.blocked }
  }

  /**
   * RENOVACIÓN del cert (`vault.renew`). YA NO ES UNA TAREA DE CALENDARIO: el papel no
   * vence, lleva el `seq` del acta con el que se emitió. Se pide uno nuevo cuando el ACTA
   * dice algo distinto de lo que lleva escrito — o sea, cuando el dueño cambió permisos.
   *
   * Antes se pedía al acercarse la caducidad, y eso obligaba a que la bóveda pudiera firmar
   * sola cada mes; era el último motivo por el que la maestra tenía que estar disponible sin
   * nadie delante. Ahora renovar ocurre justo cuando ya hay una selladora abierta, porque
   * cambiar el acta ES tenerla abierta.
   *
   * El cert nuevo se VERIFICA antes de guardarlo, contra el ACTA que viene con él: quien lo
   * firmó tiene que ser selladora de ESTE perfil. Ya no se compara con una llave fija, para
   * que una segunda bóveda pueda emitir; lo que se fija es el perfil.
   */
  async function renewCertIfNeeded () {
    // La regla de cuándo toca (papel del modelo viejo, o acta por delante) es UNA, en link.js.
    if (!renewalReason(link)) return
    try {
      const res = await vaultRpc(VMSG.RENEW, VMSG.RENEWED, { op: 'renew', publickey: myPub, ts: Date.now() })
      const cert = res?.cert
      const acta = res?.acta
      // La regla del pilar, contra la bóveda a la que se le pidió (`master`). Aquí se exigía
      // `acta.profileId === master`, que con una segunda bóveda nunca es verdad.
      const chk = await checkVaultReply({ acta, cert, vault: master, sub: myPub, scope: SIGN_SCOPE })
      if (!chk.ok) throw new Error('invalid renewed cert: ' + chk.reason)
      await storeRenewedCert({ dir, link, cert, acta })
      audit('cert-renew', { seq: cert.seq })
      // Un papel nuevo puede traer el permiso `transport` (se dio después de emparejar): el pilar
      // no reintenta un «sin permiso», así que se le vuelve a dar el transporte para que pregunte.
      if (transport) client.setTransport(transport)
      if (!opts.quiet) console.log(`[remote-agent] cert renewed against record #${cert.seq}`)
    } catch (e) {
      // No es fatal: el papel de antes sigue sirviendo para todo lo que el acta le siga
      // permitiendo, y el próximo tic reintenta. Se avisa igual: si esto falla, lo que el
      // dueño acaba de conceder no llega.
      if (!opts.quiet) console.error('[remote-agent] could not renew the cert:', /** @type {Error} */ (e).message)
    }
  }

  /**
   * Guarda el acta que manda la bóveda, SOLO SI SE PUEDE COMPROBAR (`record.js`). Hace dos
   * cosas, y las dos hacen falta:
   *   · dispara la renovación cuando su `seq` pasa al del papel que tenemos;
   *   · es CON LO QUE SE JUZGA a quien nos habla — quien firma tiene que ser selladora de
   *     este perfil, y eso solo lo dice el acta. Por eso se PERSISTE: si viviera en memoria,
   *     al reiniciar el agente no podría atender a nadie hasta el primer tic.
   *
   * Antes se guardaba lo que llegara, de quien llegara: la respuesta de la bóveda no trae
   * remitente comprobable, así que cualquiera que conociera la llave de esta máquina podía
   * mandar un acta inventada y nombrarse miembro. Ahora el acta tiene que encadenar desde la
   * que ya se dio por buena, o venir firmada por la bóveda con la que se enroló.
   */
  /** @param {any} acta  lo que llegó: se comprueba antes de adoptarlo @returns {Promise<boolean>} */
  async function recordActa (acta) {
    if (typeof acta?.seq !== 'number') return false
    const r = await adoptRecord({ link, candidate: acta, me: myPub })
    if (!r.adopt) {
      if (r.reason !== 'same-record') {
        audit('record-rejected', { seq: acta.seq, reason: r.reason })
        if (!opts.quiet) console.error(`[remote-agent] record #${acta.seq} rejected (${r.reason}); keeping the one already trusted`)
      }
      return false
    }
    link.acta = acta
    link.actaSeq = acta.seq
    link.actaTrusted = true
    try { saveLink(dir, link) } catch (_) {}
    evictOutsiders()
    shareActa(acta)
    return true
  }

  /**
   * LA CACHÉ DE ACTAS DEL PROXIO (websocket-proxy ≥ 1.10.0). Quien adopta un acta nueva se la
   * deja al proxio, así el siguiente aparato de la cuenta se entera sin despertar a la bóveda;
   * y antes de preguntarle a la bóveda se mira ahí. Lo que llega del proxio pasa por
   * `recordActa`, o sea que se adopta solo si encadena desde la de confianza: el proxio no
   * puede colar nada, como mucho no tener la más nueva.
   */
  const actaCacheProblems = new Set()
  /** @param {string} what @param {any} e */
  function noteActaCache (what, e) {
    const code = e?.code || 'error'
    if (actaCacheProblems.has(what + code)) return
    actaCacheProblems.add(what + code)
    if (!opts.quiet) console.error(`[remote-agent] record cache on the proxy (${what}): ${code} · ${e?.message || ''}`)
  }
  /** @param {DotrinoActa} acta */
  function shareActa (acta) {
    // Por detrás y sin tumbar a quien adopta: si falla, se dice una vez y sigue.
    Promise.resolve().then(() => client.putActa(acta)).catch((e) => noteActaCache('put', e))
  }
  /** Adopta la más nueva del proxio que encadene. `true` si el acta avanzó. */
  async function actaFromProxy () {
    const profileId = trustedActa()?.profileId
    if (!profileId) return false
    /** @type {object[]} */
    let list
    try { list = await client.getActas(profileId, { sinceSeq: link.actaSeq ?? -1 }) } catch (e) { noteActaCache('get', e); return false }
    for (const a of list) if (await recordActa(a)) return true
    return false
  }

  /**
   * CIERRA LAS SESIONES DE QUIEN YA NO PUEDE ESTAR: el acta de confianza ya no lo nombra (o
   * le quitó `sign`), o su papel se retiró. Se juzgaba solo al saludar, así que un aparato
   * quitado del acta conservaba su consola mientras siguiera escribiendo (cada mensaje
   * renueva la sesión). Se le avisa con el mismo error que recibiría al saludar.
   */
  function evictOutsiders () {
    const acta = trustedActa()
    for (const [sid, s] of sessions) {
      const reason = !canGreet(acta, s.device) ? 'not-in-record'
        : missingCaps(acta, s.device, NEEDS).length ? 'missing-cap'
          : (s._certNonce && revokedSet.has(s._certNonce)) ? 'revoked' : null
      if (!reason) continue
      send(s.from, { type: ERROR, code: 'unauthorized', reason, sid, error: 'unauthorized: ' + reason })
      s.close(); sessions.delete(sid)
      audit('session-evicted', { sid: sid.slice(0, 8), reason })
      if (!opts.quiet) console.log(`[remote-agent] session ${sid.slice(0, 8)} closed: ${reason}`)
    }
  }

  /**
   * El acta con la que se juzga un papel. Sin ella no se atiende a nadie — y un acta que
   * nunca se comprobó (la que guardó una versión anterior) cuenta como no tenerla.
   */
  /** @returns {DotrinoActa | null} */
  const trustedActa = () => (link.actaTrusted === true && link.acta ? link.acta : null)
  const actaContext = () => {
    const acta = trustedActa()
    return acta ? { actaSeq: acta.seq, sealers: sealersOf(acta) } : { actaSeq: null, sealers: null }
  }

  const vaultTick = async () => { await refreshRevocations(); await renewCertIfNeeded() }
  // En cada tic se mira también la caché del proxio: si el agente se perdió el aviso de que
  // quitaron un aparato y la bóveda está apagada, esa sesión no espera a que la bóveda vuelva.
  const tick = async () => { try { await actaFromProxy() } catch (_) {} await vaultTick() }
  /** Trae el acta ahora (con freno) y dice si AVANZÓ: solo entonces merece juzgar otra vez. */
  // Ponerse al día mira primero la caché del proxio y, si no trae nada que encadene, la bóveda.
  const catchUp = makeCatchUp({ refresh: async () => { if (!await actaFromProxy()) await vaultTick() }, seq: () => link.actaSeq ?? null })
  tick()
  const revTimer = setInterval(tick, REVOKE_REFRESH_MS); revTimer.unref?.()
  // Un aviso de bloqueo lo puede mandar cualquiera: trae la lista firmada, pero con freno.
  const refreshBlocked = makeThrottle(() => refreshRevocations())

  const ttlMs = opts.sessionTtlMs ?? SESSION_TTL_MS
  // UNA SESIÓN QUE VENCE SE LE DICE AL CLIENTE en ese momento, con el mismo `unknown-session`
  // que recibiría al mandar algo. Antes vencía callada: la ventana de una consola quieta seguía
  // pareciendo abierta y solo se enteraba al teclear, con la consola ya perdida (2026-11-04).
  // Así el cliente vuelve a saludar enseguida y la app decide qué enseña.
  const sweeper = setInterval(() => {
    const now = Date.now()
    for (const [sid, s] of sessions) {
      if (now > s._exp) {
        s.close(); sessions.delete(sid); audit('session-expire', { sid: sid.slice(0, 8) })
        if (!s._gone) send(s.from, { type: ERROR, code: 'unknown-session', sid, error: 'unknown or expired session' })
      }
    }
  }, Math.min(60 * 1000, ttlMs)); sweeper.unref?.()

  /** @param {string} from @param {any} p  el saludo tal como llegó: se comprueba campo a campo */
  async function handleHandshake (from, p) {
    const { data, signature, cert } = p
    if (!data || !signature || !cert) return send(from, { type: ERROR, error: 'incomplete handshake' })
    // FRESCURA anti-replay: el HS debe ser reciente (±5 min); sin esto un relay
    // malicioso podía reproducir handshakes viejos (sesiones huérfanas / DoS).
    if (typeof data.ts !== 'number' || Math.abs(Date.now() - data.ts) > 5 * 60 * 1000) {
      return send(from, { type: ERROR, error: 'stale handshake (possible replay, or the device clock is off)' })
    }
    // Manda el acta, no una llave fija: con varias selladoras el papel de un peer puede
    // venir firmado por otra bóveda del mismo perfil. Sin acta no se atiende — no hay con
    // qué decidir, así que no se decide que sí.
    // SE JUZGA, Y SI NO PASA SE PREGUNTA A LA BÓVEDA ANTES DE DECIR QUE NO. El acta se trae cada
    // `REVOKE_REFRESH_MS` (5 min), así que un aparato recién emparejado era un desconocido hasta
    // el siguiente tic: «este perfil no reconoce a ese aparato» nada más emparejar (un iPhone, el
    // 2026-10-07). Ahora, ante un rechazo, se trae el acta EN EL MOMENTO y se juzga otra vez, una
    // sola — y solo si el acta avanzó. Con freno (`catchUp`): cualquiera puede mandar saludos, y
    // no por eso se le pregunta a la bóveda cada vez.
    /** @returns {Promise<{ chk: { ok: boolean, device: string }, error?: undefined, code?: undefined, reason?: undefined } | { chk?: undefined, code: string, reason?: string, error: string }>} */
    const judge = async () => {
      const chk = await verifyChain({ data, signature, cert, expectedScope: SIGN_SCOPE, ...actaContext(), revoked: revokedSet })
      if (!chk.ok) return { code: 'unauthorized', reason: chk.reason, error: 'unauthorized: ' + chk.reason }
      return { chk: { ...chk, device: /** @type {string} */ (chk.device) } }  // ok: verifyChain dice qué aparato firmó
    }
    let verdict = await judge()
    const known = (/** @type {Awaited<ReturnType<typeof judge>>} */ v) => !!v.chk && canGreet(trustedActa(), v.chk.device) && !missingCaps(trustedActa(), v.chk.device, NEEDS).length
    // Solo se pregunta a la bóveda si un acta más nueva podría cambiar el veredicto: un saludo
    // cuya firma no vale (o mal formado) no la despierta, por mucho que lleguen.
    const couldChange = (/** @type {Awaited<ReturnType<typeof judge>>} */ v) => v.chk ? !known(v) : !PRE_AUTH.has(/** @type {string} */ (v.reason))
    if (couldChange(verdict) && await catchUp()) verdict = await judge()
    if (verdict.error) return send(from, { type: ERROR, code: verdict.code, reason: verdict.reason, error: verdict.error })
    const chk = /** @type {NonNullable<typeof verdict.chk>} */ (verdict.chk)  // sin error hay chk
    // CERT ∩ ACTA. `verifyChain` comprueba QUIÉN EMITIÓ el papel; que el APARATO siga siendo
    // isMember y pueda firmar lo dice el acta, y hay que preguntárselo aparte. Sin esto, un
    // papel bien firmado por una selladora abría sesión aunque el acta no nombrara a ese
    // aparato — o ya no lo nombrara. Bajo el modelo viejo daba igual, porque el papel ERA la
    // autoridad y caducaba; con el papel atado al acta, el acta tiene que decidir.
    //
    // SE PREGUNTA POR EL PERMISO, NO POR «FIRMA POR LA PERSONA». Aquí se usaba
    // `memberCanSign`, que a un isMember CON `cn` le dice que no salvo que se le nombre su
    // cajón — y con razón: un servicio habla por la bóveda, no por su dueño. Pero eso es la
    // pregunta de OTRO mostrador. Lo que pasa aquí es un saludo, y lo que prueba es «soy
    // este aparato», no «hablo por ti»: exigirle lo segundo dejaba a TODO servicio sin poder
    // abrir sesión con otro agente. El bot social se pasó así el 1 de septiembre, con un
    // node de contenido encendido a su lado que le contestaba «ese aparato no firma por este
    // perfil». Se le pide lo que corresponde: que el acta lo nombre y le reconozca `sign`.
    if (!canGreet(trustedActa(), chk.device)) {
      return send(from, { type: ERROR, code: 'unauthorized', reason: 'not-in-record', error: 'unauthorized: not-in-record' })
    }
    // EL PERMISO DEL PRODUCTO (`terminal`, `desktop`…). Se dice cuál falta, para que la app
    // pueda enseñar la orden que lo concede (`dotrino-vault caps <ID> +desktop`).
    const lacking = missingCaps(trustedActa(), chk.device, NEEDS)
    if (lacking.length) {
      audit('session-refused', { reason: 'missing-cap', caps: lacking, device: (await pubkeyId(chk.device)).slice(0, 8).toUpperCase() })
      return send(from, { type: ERROR, code: 'unauthorized', reason: 'missing-cap', caps: lacking, error: 'unauthorized: missing-cap ' + lacking.join(',') })
    }
    // BLOQUEADO por un aprobador: está en el acta y su papel vale, y aun así no entra. Se le
    // dice con su código, que no es lo mismo que un papel viejo ni que una revocación.
    if (blockedSet.has(chk.device)) {
      audit('session-refused', { reason: 'blocked', device: (await pubkeyId(chk.device)).slice(0, 8).toUpperCase() })
      return send(from, { type: ERROR, code: 'blocked', reason: 'blocked', error: 'unauthorized: blocked' })
    }
    if (data.op !== HS || typeof data.eph !== 'string') return send(from, { type: ERROR, error: 'invalid handshake' })

    const eph = await makeEphemeral()
    const sid = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('')
    const key = await deriveKey(eph.privateKey, data.eph, sid)
    // Ack firmado con la D de ESTA máquina + su cert: el cliente verifica la cadena
    // a la maestra y que la pub efímera viene de un agente certificado. `publickey`
    // va DENTRO del dato firmado (verifyChain lo exige: firma contra data.publickey
    // y cert.sub === data.publickey).
    const ack = { op: ACK, sid, seph: eph.pub, ceph: data.eph, machine: myPub, publickey: myPub, ts: Date.now() }
    const { signature: ackSig } = await signWithDevice({ privateJwk: link.device.privateJwk, data: ack })

    const session = new AgentSession({ sid, key, from, device: chk.device, send, isDirect: typeof client.isWebRTCOpen === 'function' ? (/** @type {string} */ t) => client.isWebRTCOpen(t) : null })
    session._exp = Date.now() + ttlMs
    // El papel con que entró: si después se retira (`revoked`), la sesión se cierra.
    session._certNonce = cert.nonce || null
    sessions.set(sid, session)
    audit('session-open', { sid: sid.slice(0, 8), device: (await pubkeyId(chk.device)).slice(0, 8).toUpperCase() })
    send(from, { type: ACK, sid, ack, signature: ackSig, cert: link.cert })
    // EL SALUDO DEL PILAR: le dice a la otra punta qué entiende este cliente del transporte, y
    // ella contesta con lo suyo. Con eso el pilar trocea lo grande que se manda por la sesión
    // (proxy-client ≥ 0.49.0, `parts`) solo si la otra punta sabe rearmarlo. No bloquea: si no
    // se puede saludar, todo va entero como antes.
    try { client.helloTo(from) } catch (_) {}
    if (!opts.quiet) console.log(`[remote-agent] session ${sid.slice(0, 8)} authorized (device ${chk.device?.slice?.(0, 8) || '?'})`)
    if (opts.onSession) { try { opts.onSession(session) } catch (e) { if (!opts.quiet) console.error('[remote-agent] onSession:', /** @type {Error} */ (e).message) } }
  }

  /** @param {string} from @param {any} p */
  function handleData (from, p) {
    const s = sessions.get(p.sid)
    // Con `code` y el `sid`: así el cliente sabe que es SU sesión la que se perdió (el agente
    // se reinició, o venció) y vuelve a saludar solo, en vez de quedarse con un error. Se
    // comprueba por el código, no por la frase.
    if (!s) return send(from, { type: ERROR, code: 'unknown-session', sid: p.sid, error: 'unknown or expired session' })
    // Quién es, por dónde contestarle y que sigue vivo cambian SOLO con un sobre que abre la
    // llave de la sesión: el `sid` viaja a la vista, y con él cualquiera desviaba la salida a su
    // token, mantenía viva la sesión o se colaba en `acceptDirectFrom`.
    s._ingest(p.env, () => {
      s._exp = Date.now() + ttlMs
      s.from = from
      if (s._gone) { clearTimeout(s._gone); s._gone = null }
    }).catch(() => send(from, { type: ERROR, error: 'invalid envelope' }))
  }

  // LA CONEXIÓN DEL CLIENTE SE FUE: su sesión no se queda 30 minutos. El proxio avisa de que ese
  // token murió (`peer_disconnected`); un token no vuelve, así que quien sigue vivo manda desde
  // otro y la sesión se queda (`handleData`). Si en `SESSION_GONE_MS` no llega nada, se cierra.
  // Antes solo vencía por `SESSION_TTL_MS`: un teléfono que volvía del fondo abría sesión nueva
  // y la vieja seguía enganchada a su consola (seis del mismo aparato en una, el 2026-10-09).
  const goneMs = opts.sessionGoneMs ?? SESSION_GONE_MS
  client.on('peer_disconnected', (/** @type {string} */ token) => {
    for (const [sid, s] of sessions) {
      if (s.from !== token || s._gone) continue
      s._gone = setTimeout(() => {
        s.close(); sessions.delete(sid)
        audit('session-gone', { sid: sid.slice(0, 8) })
      }, goneMs)
      s._gone?.unref?.()
    }
  })

  // POR DÓNDE VA EL TRÁFICO, AL LOG. Un agente no tiene topbar: sin esto, saber si una
  // sesión subió a WebRTC o sigue dando la vuelta por el proxio pedía una prueba aparte.
  // Lo escribe el pilar (`logStats`), que lee los clientes del proceso; aquí solo se enciende.
  let net = null
  if (!opts.quiet) {
    const { logStats } = await import('@dotrino/proxy-client')
    net = logStats({ label: 'remote-agent', everyMs: opts.netLogMs })
  }

  const stop = () => {
    clearInterval(revTimer); clearInterval(sweeper)
    own.close()
    if (net) net.stop().catch(() => {})
    for (const s of sessions.values()) s.close()
    try { client.close() } catch {}
    ownVault?.close()
  }

  // AUTO-BORRADO al ser REVOCADA: la bóveda envía un REVOKED FIRMADO por la maestra
  // dirigido a ESTA máquina (al revocar, o cuando reaparece). Solo nos borramos si la
  // firma valida y el body es para nuestra pubkey → un proxy/peer malicioso NO puede
  // borrarnos con un mensaje falso (cierra el wipe-DoS). Borra el enlace (link.json) y
  // detiene el agente.
  /** @param {any} p  el aviso de revocación: se comprueba su firma */
  async function handleRevoked (p) {
    const b = p?.body
    if (!b || b.op !== 'revoke' || b.sub !== myPub) return
    if (typeof b.exp === 'number' && Date.now() > b.exp) return
    if (!await verifyDeviceSig({ publickey: master, data: b, signature: p.signature })) return
    audit('revoked', { nonce: b.nonce })
    if (!opts.quiet) console.log('\n[remote-agent] your vault REVOKED this machine → deleting the link and exiting.')
    try { fs.rmSync(path.join(dir, 'link.json'), { force: true }) } catch (_) {}
    stop()
    if (opts.onRevoked) { try { opts.onRevoked() } catch (_) {} }
  }

  /**
   * LA BÓVEDA AVISA DE QUE EL PERFIL CAMBIÓ (`vault.admin.event`, con el acta nueva). El aviso
   * no se cree: el acta que trae solo se adopta si encadena desde la de confianza
   * (`recordActa`), y si no encadena (faltan eslabones) se trae de la bóveda, con freno. Así
   * quitar un aparato le cierra la consola en el acto, sin esperar al tic de cinco minutos.
   * Un bloqueo no cambia el acta: va en la lista, que sí se pide.
   */
  /** @param {any} payload */
  async function onAdminEvent (payload) {
    const ev = payload.body?.ev
    if (ev === 'blocked' || ev === 'unblocked') return refreshBlocked()
    if (payload.acta && await recordActa(payload.acta)) return
    if (typeof payload.acta?.seq === 'number' && payload.acta.seq > (link.actaSeq ?? -1)) await catchUp()
  }

  // Lo que se manda y se recibe entre los aparatos de la cuenta (own.js).
  const own = ownMessages({
    client, myPub, acta: trustedActa, catchUp,
    isBlocked: (pub) => blockedSet.has(pub),
    onMessage: opts.onOwnMessage, onAck: opts.onOwnAck,
    sentFiles: sentFileStore(dir),
    warn: (line) => { if (!opts.quiet) console.error('[remote-agent] ' + line) }
  })
  isOwnToken = own.isOwnToken

  client.on('message', (/** @type {string} */ from, /** @type {any} */ payload, /** @type {any} */ meta) => {
    if (!payload || typeof payload !== 'object') return
    // Un mensaje de otro aparato de la cuenta (own.js): sellado, y solo DM o su acuse.
    if (meta?.sealed && (payload.type === 'DM' || payload.type === 'DM_ACK' || payload.type === FILE_ASK)) {
      own.handle(from, payload, meta).catch((e) => { if (!opts.quiet) console.error('[remote-agent] own message:', /** @type {Error} */ (e).message) })
      return
    }
    if (payload.type === HS) handleHandshake(from, payload).catch((e) => send(from, { type: ERROR, error: e.message }))
    else if (payload.type === DATA) handleData(from, payload)
    // Sonda de presencia (liveness): el cliente hace ping y respondemos pong con el
    // mismo nonce → así la app sabe que el agente está online (sin abrir sesión).
    // El pong dice además QUÉ agente es (`kind`, el label con que arrancó): el nombre que
    // tiene en el acta lo pone el dueño al emparejar y no sirve para saber qué atiende.
    else if (payload.type === PING) send(from, { type: PONG, n: payload.n, kind: opts.label || null })
    else if (payload.type === VMSG.REVOKED) handleRevoked(payload).catch(() => {})
    // Un aviso de bloqueo o desbloqueo (`vault.admin.event`) no se cree: dispara traer la
    // lista de la bóveda, que sí va firmada. Así el bloqueo cierra la sesión en el acto, en
    // vez de esperar al tic de cinco minutos.
    else if (payload.type === 'vault.admin.event') onAdminEvent(payload).catch(() => {})
  })

  /**
   * ¿PUEDE ESTE APARATO `cap` según el acta? Para la app que atiende la sesión y tiene que
   * decidir algo más que «abrir sesión» (un servicio que solo deja administrar a quien tiene
   * `admin`). Se pregunta en CADA petición contra el acta de confianza del agente —la misma
   * con la que se juzga el saludo—, nunca contra lo que diga el cliente.
   *
   * Si no pasa, se trae el acta en el momento y se juzga otra vez (con el freno de `catchUp`):
   * un permiso recién concedido no espera al tic de cinco minutos.
   *
   * Sin repliegue: sin acta no se sabe, y se dice con su código.
   * @returns {Promise<{ ok: true, seq: number } | { ok: false, code: 'no-record'|'not-in-record'|'missing-cap' }>}
   */
  /** @param {string} pub @param {string} cap */
  async function checkCap (pub, cap) {
    if (typeof pub !== 'string' || !pub || typeof cap !== 'string' || !cap) throw Object.assign(new Error('checkCap: pub and cap are required'), { code: 'bad-request' })
    /** @returns {{ ok: true, seq: number } | { ok: false, code: 'no-record'|'not-in-record'|'missing-cap' }} */
    const look = () => {
      const acta = trustedActa()
      if (!acta) return { ok: false, code: 'no-record' }
      if (!(acta.members || []).some((m) => m?.pub === pub)) return { ok: false, code: 'not-in-record' }
      if (!memberCan(acta, pub, cap)) return { ok: false, code: 'missing-cap' }
      return { ok: true, seq: acta.seq }
    }
    let r = look()
    if (!r.ok && await catchUp()) r = look()
    return r
  }

  if (!opts.quiet) {
    console.log(`[remote-agent] agent running · machine ${myId} · vault ${(await pubkeyId(master)).slice(0, 16)} · proxy ${proxyUrl}`)
  }
  if (opts.onReady) { try { opts.onReady({ machine: myPub, machineId: myId, master }) } catch (_) {} }

  return { machine: myPub, machineId: myId, master, client, reportIncident, isBlocked: (/** @type {string} */ pub) => blockedSet.has(pub), checkCap, record: trustedActa, sendOwn: own.send, ownDevices: own.devices, ownVault, close: stop }
}

export default { startRemoteAgent }
