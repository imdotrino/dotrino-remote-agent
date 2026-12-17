/**
 * link.js — enrola ESTA máquina como un dispositivo del vault (mismo flujo
 * endurecido que usa el navegador / `dotrino-vault/src/client.js#enroll`). Es lo
 * que vuelve al agente INDEPENDIENTE de la máquina del vault: guarda su propia
 * sub-clave `D` + `cert` (cadena `D ← maestra`); la maestra NUNCA vive aquí, solo
 * su pública pineada (`iss`).
 *
 * Persistencia en un directorio propio (por defecto
 * `~/.local/share/<name>`, override `DOTRINO_REMOTE_AGENT_DIR` o `dir` explícito):
 * NO comparte carpeta con el vault, así el agente puede correr en otro host.
 *
 * El `label` (p. ej. `terminal-agent`, `ia-agent`) viaja en el cert y lo usa el
 * cliente para FILTRAR qué dispositivos son agentes del tipo que busca
 * (listAgentsByLabel).
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { signWithDevice, pubkeyId } from '@dotrino/identity/capabilities'
import { requestDevices, requestRenew } from '@dotrino/identity/vault/remote.js'
import { installNodeGlobals } from '../node-globals.js'
import { adoptRecord } from './record.js'
import { linkTransport } from './transport.js'
import { verifySealerChain } from '@dotrino/identity/acta'
import { DEFAULT_PROXY, RENEW_BEFORE_MS } from '../protocol.js'
// Estático y no perezoso: `loadLink`/`saveLink` son síncronos y así siguen. Necesita
// @dotrino/vault >= 0.115.0 (la primera que exporta `atrest`).
import { atRestFor, isEncrypted } from '@dotrino/vault/atrest'
/** @typedef {import('./shapes.js').AgentIdentity} AgentIdentity */
/** @typedef {import('./shapes.js').DotrinoActa} DotrinoActa */

/**
 * El papel de un aparato: lo firma la bóveda. `seq` es el del acta con que se emitió; `exp`
 * solo lo lleva el modelo viejo (por fecha).
 * @typedef {{ seq?: number, exp?: number } & Record<string, unknown>} AgentCert
 */

/**
 * El enlace de esta máquina con su cuenta (`link.json`): `device`, `enc`, `cert`, `iss`, `proxy`.
 * La bóveda puede ser otra máquina o el propio agente (`own-profile.js`): el enlace es el mismo.
 * @typedef {object} AgentLink
 * @property {{ publickey: string, privateJwk: JsonWebKey }} device
 * @property {{ publickey?: string, privateJwk?: JsonWebKey } & Record<string, unknown>} [enc]
 * @property {AgentCert} [cert]
 * @property {string} [iss]          la bóveda con que se enroló
 * @property {string} [proxy]
 * @property {string} [label]
 * @property {string} [ns]
 * @property {number} [at]
 * @property {DotrinoActa[]} [sealerChain]
 * @property {DotrinoActa} [acta]     el acta de confianza (solo si `actaTrusted`)
 * @property {boolean} [actaTrusted]
 * @property {number} [actaSeq]      la `seq` del acta más nueva que se ha visto
 * @property {string[]} [blocked]   aparatos bloqueados por la bóveda (pubkeys)
 */

/** @param {string} [name] @returns {string} */
export function dataDir (name = 'dotrino-remote-agent') {
  if (process.env.DOTRINO_REMOTE_AGENT_DIR) return process.env.DOTRINO_REMOTE_AGENT_DIR
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
  return path.join(base, name)
}

const linkPath = (/** @type {string} */ dir) => path.join(dir, 'link.json')

/*
 * EL ENLACE VA CIFRADO EN REPOSO (0.30.0). Lleva la llave privada del aparato, y hasta aquí
 * estaba en claro (0600): copiar el archivo bastaba para hacerse pasar por el aparato. Se cifra
 * con `@dotrino/vault/atrest`, el mismo cifrado de la bóveda y de la identidad de un servicio:
 * una clave sacada de esta máquina (`/etc/machine-id` + un salt de la carpeta), así que el
 * archivo copiado a otro equipo no sirve. No protege contra quien ya entra a esta máquina
 * como tu usuario; eso pediría un TPM o el llavero del sistema.
 */

/**
 * Lee el enlace persistido, o `null` si NO EXISTE. Un enlace en claro (anterior a 0.30.0) se
 * lee y se reescribe cifrado en el acto, comprobando antes que se vuelve a leer igual.
 *
 * Si existe y no se puede leer —otro equipo, la máquina cambió, el archivo está roto— LANZA
 * (`link-unreadable`). Devolver `null` diría «no hay enlace», y quien lo llama crearía otro
 * encima del que ya era el aparato: la identidad se perdería en silencio.
 */
export function loadLink (dir = dataDir()) {
  let text
  try { text = fs.readFileSync(linkPath(dir), 'utf8') } catch (err) {
    const e = /** @type {NodeJS.ErrnoException} */ (err)
    if (e?.code === 'ENOENT') return null
    throw Object.assign(new Error(`cannot read the link (${linkPath(dir)}): ${e.message}`), { code: 'link-unreadable' })
  }
  const box = atRestFor(dir)
  /** @type {AgentLink} */
  let link
  try { link = JSON.parse(box.decrypt(text)) } catch (e) {
    throw Object.assign(new Error(`cannot open the link (${linkPath(dir)}): it was encrypted on another machine, or the file is damaged. Enroll this device again.`), { code: 'link-unreadable', cause: e })
  }
  if (!isEncrypted(text)) writeEncrypted(dir, box, link)
  return link
}

/**
 * @param {string} dir
 * @param {ReturnType<typeof atRestFor>} box
 * @param {AgentLink} link
 */
function writeEncrypted (dir, box, link) {
  const json = JSON.stringify(link, null, 2)
  const blob = box.encrypt(json)
  if (box.decrypt(blob) !== json) throw Object.assign(new Error('link: at-rest verification failed, nothing was written'), { code: 'link-unwritable' })
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = linkPath(dir) + '.tmp'
  fs.writeFileSync(tmp, blob, { mode: 0o600 })
  fs.renameSync(tmp, linkPath(dir))
}

/** Persiste el enlace, cifrado (0600). Exportada porque la RENOVACIÓN del cert lo reescribe. */
/** @param {string} dir @param {AgentLink} link */
export function saveLink (dir, link) {
  writeEncrypted(dir, atRestFor(dir), link)
}

/**
 * Parsea una invitación de la bóveda a objeto. Acepta TODAS las formas que imprime
 * `dotrino-vault pair` (URL del QR, código compacto, JSON, base64url): es el mismo
 * `parseInvite` del ecosistema. `enroll` ya lo hace solo; esto es para quien quiera
 * mirar la invitación antes (qué bóveda, qué proxy) sin enrolar.
 * @param {string} text
 */
export async function parseQr (text) {
  const { parseInvite } = await import('@dotrino/vault/invite')
  const qr = parseInvite(String(text ?? '').trim())
  if (!qr?.sn || !(qr.iss || qr.conn)) throw new Error('invalid invitation: paste the output of `dotrino-vault pair`')
  return qr
}

/** base64url → utf8 (lo usan los tests y algún QR viejo). */
/** @param {string} s @returns {string} */
export function b64urlDecode (s) {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(b64, 'base64').toString('utf8')
}

/**
 * Enrola ESTA máquina contra la bóveda y persiste el enlace
 * `{ device, enc, cert, iss, proxy, label, ns?, at }`.
 *
 * El enrolamiento en sí es el del ecosistema —`enrollWithVault` de `@dotrino/vault`—
 * y no se duplica aquí: entiende cualquier invitación, crea las DOS llaves del aparato
 * (firma y **cifrado**: sin la segunda la bóveda no puede sellarle secretos) y
 * verifica el cert. Este módulo solo decide dónde vive.
 *
 * Lo que puede hacer el aparato lo decide la invitación (`dotrino-vault pair --scope …`):
 * no hay tipos de agente, hay permisos. Un bot que publica y lee su cajón se empareja
 * con `pair --service <ns> --scope sign`; pásale `ns` para que el enlace lo recuerde y
 * exija ese permiso en el cert.
 *
 * @param {object} args
 * @param {object|string} args.qr     La invitación, en cualquiera de sus formas.
 * @param {string} [args.label='remote-agent']  label del dispositivo (lo filtra el cliente).
 * @param {string} [args.dir=dataDir()]         dónde persistir el enlace.
 * @param {string | null} [args.ns]             cajón de secretos que lee este agente (si lo hay).
 * @param {(c:{deviceId:string,code:string})=>void} [args.onChallenge]  mostrar el CÓDIGO para
 *        que un humano lo TIPEE en la bóveda al aprobar (el código NO viaja de aquí).
 * @param {number} [args.timeoutMs=180000]
 * @returns {Promise<AgentLink>}
 */
export async function enroll ({ qr, label = 'remote-agent', dir = dataDir(), ns = null, onChallenge, timeoutMs = 180000 } = /** @type {{ qr: string }} */ ({ qr: '' })) {
  installNodeGlobals(dir)
  const { enrollWithVault } = await import('@dotrino/vault/service')
  const res = await enrollWithVault({
    qr,
    label,
    expectedScope: ns ? 'vault:secrets:' + ns : null,
    onCode: onChallenge,
    approveTimeoutMs: timeoutMs
  })
  /** @type {AgentLink} */
  const link = { device: res.device, enc: res.enc, cert: res.cert, iss: res.iss, proxy: res.proxy, label, ...(ns ? { ns } : {}), at: Date.now() }
  await keepRecord(link, res.acta)
  saveLink(dir, link)
  return link
}

/**
 * Guarda en el enlace un acta recién llegada SI se puede comprobar (`record.js`). Es la única
 * puerta por la que entra: el alta, el papel renovado y `ensureRecord` pasan por aquí. Con ella
 * se sabe a qué bóvedas sellar; el alta la tiraba, y el primer arranque salía sin sellar.
 * @param {AgentLink} link  se muta
 * @param {DotrinoActa | null | undefined} candidate
 * @returns {Promise<{ adopt: boolean, reason: string }>}
 */
export async function keepRecord (link, candidate) {
  const r = await adoptRecord({ link, candidate, me: link.device.publickey })
  if (r.adopt && candidate) { link.acta = candidate; link.actaSeq = candidate.seq; link.actaTrusted = true }
  return r
}

/**
 * ENLAZAR PREGUNTANDO EN LA TERMINAL: pide la invitación de `dotrino-vault pair`, la canjea y,
 * mientras espera, enseña el código que hay que aprobar en la bóveda. Es lo que corre un agente
 * la primera vez (`dotrino-terminal-agent`, `dotrino-remote-desktop-agent`): antes cada uno
 * traía su copia. La copy de la terminal va en español, como la de los comandos que la usan.
 *
 * Lanza `no-tty` sin terminal delante (un servicio): enlazar necesita a alguien que pegue la
 * invitación y apruebe el código.
 *
 * @param {{ dir: string, label: string, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} opts
 * @returns {Promise<AgentLink>}
 */
export async function enrollInteractive ({ dir, label, input = process.stdin, output = process.stdout }) {
  if (!(/** @type {any} */ (input)).isTTY && input === process.stdin) {
    throw Object.assign(new Error('this machine is not linked, and linking needs an interactive terminal. Run it once in a terminal, then start it as a service.'), { code: 'no-tty' })
  }
  const say = (/** @type {string} */ t) => { output.write(t + '\n') }
  const readline = await import('node:readline')
  /** @param {string} q @returns {Promise<string>} */
  const ask = (q) => {
    const rl = readline.createInterface({ input, output })
    return new Promise((resolve) => rl.question(q, (a) => { rl.close(); resolve(a) }))
  }
  say('Enlazar esta máquina con tu bóveda.')
  say('En el PC de tu bóveda corre `dotrino-vault pair` y copia la invitación.\n')
  const qr = await parseQr(await ask('Pega la invitación y pulsa Enter:\n> '))
  say('\nConectando…')
  const link = await enroll({
    qr,
    dir,
    label,
    onChallenge: ({ deviceId, code }) => {
      say('\n  Escribe ESTE código en tu bóveda para aprobar esta máquina:')
      say(`    código:  ${code}`)
      say(`    máquina: ${deviceId}`)
      say(`    (en el PC de la bóveda:  dotrino-vault approve ${code})\n`)
      say('  Esperando la aprobación…')
    }
  })
  say('\n  ✓ Máquina enlazada.\n')
  return link
}

/**
 * La IDENTIDAD de un agente a partir de su enlace: lo que un cliente del ecosistema
 * espera como `link.id` (`RemoteAgentClient`, `ContentClient`, `listAgentsByLabel`) —
 * `me.publickey`, `signData`, `listVaultDevices`, `getVaultCert`, `vaultStatus`— pero
 * firmando con la llave del aparato en vez de con el pilar del navegador. Así un agente
 * Node puede ser CLIENTE de otro agente (un bot que guarda en el node de contenido)
 * con el mismo código que usa una app.
 *
 * @param {AgentLink} link  el enlace (`loadLink(dir)`).
 * @param {{ dir?: string }} [opts]  dir para los globals de Node (localStorage del proxy-client).
 * @returns {AgentIdentity}
 */
export function identityFromLink (link, { dir = dataDir() } = {}) {
  if (!link?.device?.privateJwk || !link?.cert || !link?.iss) throw new Error('invalid link: device/cert/iss required')
  installNodeGlobals(dir)
  const device = link.device
  const proxy = link.proxy || DEFAULT_PROXY
  const iss = link.iss  // comprobado arriba
  return {
    me: { publickey: device.publickey },
    // El TURN y el buzón del perfil, con la forma de `identity.transport` del navegador: quien
    // use esta identidad con `@dotrino/proxy-client` se lo pasa como `transport`.
    transport: linkTransport(link),
    /** @param {object} data */
    async signData (data) {
      const signed = await signWithDevice({ privateJwk: device.privateJwk, publickey: device.publickey, data })
      // A NOMBRE DE QUIÉN VA, igual que en el navegador: el `profileId` y la cadena de
      // selladores que lo prueba (`refreshChain`). Sin cadena la firma vale ante la bóveda
      // (que conoce el papel) pero no ante un extraño que use `verifySignedFor`.
      const chain = Array.isArray(link.sealerChain) && link.sealerChain.length ? link.sealerChain : null
      return { ...signed, profileId: chain ? chain[0].profileId : null, chain }
    },
    async getVaultCert () { return { cert: link.cert } },
    async vaultStatus () {
      // `seq` es lo que describe un papel ahora; `exp` solo lo llevan los del modelo viejo
      // y se sigue dando mientras existan, para que quien mire sepa que le falta migrar.
      return {
        paired: true, master: iss, proxy, deviceId: await pubkeyId(device.publickey),
        seq: link.cert?.seq ?? null,
        ...(typeof link.cert?.exp === 'number' ? { exp: link.cert.exp, legacy: true } : {})
      }
    },
    async listVaultDevices () {
      // SIN `sinceSeq`: un agente no guarda el acta ni la encadena —no hay una sola línea
      // aquí que lea `chain`—, así que pedir el historial es traerse cientos de KB para
      // tirarlos. Y pedirlo con 0 era lo peor de todo: quien no tiene acta previa adopta la
      // actual de un salto («sin-acta-previa»), de modo que la cadena no iba a usarse jamás.
      // Costó tenerlo así: la respuesta llegó a 1,03 MB, el proxio corta el frame a 1 MB y
      // la bóveda se quedaba muda para todo el ecosistema (2026-08-24).
      const res = await requestDevices({ master: iss, proxy, device, cert: link.cert, acta: trustedActaOf(link) })
      // EL ACTA QUE SE DEVUELVE ES UNA COMPROBADA, nunca la que llegó por la red: la respuesta
      // no trae remitente comprobable, y con ella se decide quién es de la cuenta (a quién
      // se le abre una consola). Vale la que encadena desde la de confianza del enlace (o la
      // sella la bóveda con la que se enroló, `adoptRecord`); si no, la de confianza que ya había.
      return { ...res, acta: await checkedActa(link, res.acta, device.publickey) }
    },
    /** El acta de confianza del enlace (la que guardó el agente al comprobarla), o `null`. */
    async profileActa () {
      const acta = trustedActaOf(link)
      return acta ? { acta } : null
    }
  }
}

const trustedActaOf = (/** @type {AgentLink} */ link) => (link?.actaTrusted === true && link.acta ? link.acta : null)

/**
 * El acta que `listVaultDevices` puede dar por buena. Exportada para las pruebas.
 * @param {AgentLink} link
 * @param {DotrinoActa | null | undefined} candidate  la que llegó por la red
 * @param {string} me
 * @returns {Promise<DotrinoActa | null>}
 */
export async function checkedActa (link, candidate, me) {
  if (candidate && typeof candidate.seq === 'number') {
    const r = await adoptRecord({ link, candidate, me })
    if (r.adopt) return candidate
  }
  return trustedActaOf(link)
}

// Se reexporta por compatibilidad del subpath '/link'; la definición vive en protocol.js.
export { RENEW_BEFORE_MS }

/**
 * POR QUÉ TOCA PEDIR PAPEL NUEVO, o `null` si no toca. Es la única regla de renovación:
 * la usan `renewLink` (agentes que corren una vez) y el tic de `startRemoteAgent`.
 *   · `'legacy'`: el papel es del MODELO VIEJO (lleva `exp` y no `seq`). Se cambia sí o sí:
 *     se acepta por el repliegue de migración, pero muere en su fecha y con él la máquina.
 *   · `'behind'`: el acta que hemos visto va por delante del papel (el dueño cambió permisos).
 * Nunca por calendario: el papel no vence.
 *
 * @param {AgentLink} link
 * @returns {'legacy'|'behind'|null}
 */
export function renewalReason (link) {
  if (typeof link?.cert?.seq !== 'number') return 'legacy'
  if (typeof link.actaSeq === 'number' && link.actaSeq > link.cert.seq) return 'behind'
  return null
}

/**
 * GUARDA un papel renovado (ya comprobado por quien lo pidió) y lo persiste. SE GUARDA ANTES
 * DE DAR NADA POR BUENO: emitir un papel RETIRA el anterior, así que si esto no se persiste la
 * máquina se queda usando uno revocado y fuera para siempre.
 *
 * El acta que viaja con el papel se adopta SOLO si se puede comprobar (`record.js`): es la que
 * decide quién abre sesión con este agente. El papel sí se guarda siempre.
 */
/** @param {{ dir: string, link: AgentLink, cert: AgentCert, acta: DotrinoActa }} o */
export async function storeRenewedCert ({ dir, link, cert, acta }) {
  link.cert = cert
  link.actaSeq = acta.seq
  await keepRecord(link, acta)
  saveLink(dir, link)
}

/**
 * RENUEVA el cert del enlace si vence pronto y lo persiste. Es lo que hace el agente
 * de larga duración en cada tic (`startRemoteAgent`), sacado aquí para los agentes que
 * corren UNA vez (un bot por cron): sin esto su cert muere a los 30 días y hay que
 * re-emparejar una máquina que nunca dejó de ser tuya.
 *
 * El cert nuevo se VERIFICA antes de guardarlo (misma maestra, misma llave, más vida).
 * Un cert ya vencido no se renueva: ahí toca re-emparejar. No lanza: devuelve qué pasó.
 *
 * @param {AgentLink} link   el enlace (se muta con el cert nuevo).
 * @param {{ dir?: string, force?: boolean }} [opts]
 * @returns {Promise<{ renewed: boolean, seq?: number | null, reason?: string }>}  `seq`: la del papel que queda
 */
export async function renewLink (link, { dir = dataDir(), force = false } = {}) {
  if (!link?.cert) return { renewed: false, seq: null, reason: 'no cert' }
  // EL PAPEL DEL MODELO VIEJO SE CAMBIA SÍ O SÍ. Lleva `exp` y no `seq`; se acepta por el
  // repliegue de migración pero muere en su fecha, y con él la máquina. Los demás se
  // renuevan cuando el acta va por delante — nunca por calendario, que el papel no vence.
  const why = renewalReason(link)
  if (why === 'legacy' && typeof link.cert.exp === 'number' && link.cert.exp <= Date.now()) {
    return { renewed: false, reason: 'expired: enroll again' }
  }
  if (!force && !why) return { renewed: false, seq: link.cert.seq, reason: 'not due' }
  installNodeGlobals(dir)
  try {
    // `requestRenew` ya JUZGA lo que devuelve (`checkVaultReply` del pilar: acta bien
    // firmada, esta bóveda puede sellarla, el papel lo firmó ella y es para esta llave) y
    // lanza si no cuadra. Aquí se comparaba `acta.profileId` con `link.iss`, que solo vale
    // en una cuenta que nació en esa bóveda: con una segunda bóveda no renovaba nunca.
    const { cert, acta } = await requestRenew({ master: /** @type {string} */ (link.iss), proxy: link.proxy || DEFAULT_PROXY, device: link.device, cert: link.cert, acta: trustedActaOf(link) })
    // SE GUARDA ANTES DE DAR NADA POR BUENO. Emitir un papel RETIRA el anterior, así que si
    // esto no se persiste la máquina se queda usando uno revocado y fuera para siempre. Le
    // pasó al registro de selladores en la migración, y por eso está dicho aquí.
    await storeRenewedCert({ dir, link, cert, acta })
    return { renewed: true, seq: cert.seq }
  } catch (e) {
    return { renewed: false, seq: link.cert.seq ?? null, reason: /** @type {Error} */ (e).message }
  }
}

/**
 * TRAE LA CADENA DE SELLADORES de la cuenta y la guarda en el enlace: con ella `signData`
 * firma a nombre de la cuenta de forma que `verifySignedFor` lo compruebe desde el génesis.
 * Se comprueba ANTES de guardarla (`verifySealerChain`): una cadena que no encadena o que es
 * de otra cuenta no entra. Un agente que firma de cara a terceros la pide al arrancar y la
 * refresca de vez en cuando. No lanza: devuelve qué pasó.
 *
 * @param {AgentLink} link
 * @param {{ dir?: string }} [opts]
 * @returns {Promise<{ ok: boolean, seq?: number, reason?: string }>}
 */
export async function refreshChain (link, { dir = dataDir() } = {}) {
  if (!link?.device?.privateJwk || !link?.cert || !link?.iss) return { ok: false, reason: 'invalid link' }
  installNodeGlobals(dir)
  try {
    const res = await requestDevices({ master: link.iss, proxy: link.proxy || DEFAULT_PROXY, device: link.device, cert: link.cert, acta: trustedActaOf(link) })
    const chain = /** @type {DotrinoActa[] | undefined} */ (res.sealerChain)
    if (!Array.isArray(chain) || !chain.length) return { ok: false, reason: 'the vault sent no sealer chain (vaultd < 0.154.0?)' }
    const expected = link.sealerChain?.[0]?.profileId ?? link.acta?.profileId ?? null
    const v = await verifySealerChain(chain, { expectedProfileId: expected })
    if (!v.ok) return { ok: false, reason: 'bad sealer chain: ' + v.reason }
    const head = chain[chain.length - 1]
    const stored = link.sealerChain?.[link.sealerChain.length - 1]
    if (typeof stored?.seq === 'number' && head.seq < stored.seq) {
      return { ok: false, reason: 'older than the chain already stored' }
    }
    link.sealerChain = chain
    saveLink(dir, link)
    return { ok: true, seq: head.seq }
  } catch (err) {
    const e = /** @type {Error & { code?: string } | undefined} */ (err)
    // Un fallo de red llega a veces sin frase: se dice el código, o al menos que no se alcanzó.
    return { ok: false, reason: e?.message || e?.code || 'unreachable' }
  }
}

/**
 * ASEGURA QUE EL ENLACE TIENE UN ACTA DE CONFIANZA, y la guarda. Sin ella no se sabe a qué
 * bóvedas sellarles una petición (`vaultKeysOf`), y desde el 2026-12-15 una petición sin sellar
 * no se manda ni se atiende. La necesita quien NO usa `startRemoteAgent` (que ya la trae sola):
 * un servicio que solo lee su cajón y un bot que corre por cron.
 *
 * Con un acta ya guardada no toca la red. Sin ella mira primero la CACHÉ DE ACTAS DEL PROXIO
 * (2026-12-17): desde el corte del 2026-12-15 la petición a la bóveda sin acta sale sin sellar y
 * se rechaza, así que un enlace de antes de 0.57.0 (el de dotrino-names) no tenía otra forma de
 * conseguirla. Lo del proxio pasa por `keepRecord`, con la misma regla que lo de la bóveda:
 * sellada por `link.iss`, nombra a esta máquina y no es anterior a su papel. El proxio no puede
 * colar nada; como mucho no la tiene, y entonces se le pregunta a la bóveda. No lanza: devuelve
 * qué pasó.
 *
 * @param {AgentLink} link  se muta con el acta
 * @param {{ dir?: string, request?: typeof requestDevices, cached?: typeof actasFromProxy }} [opts]
 * @returns {Promise<{ ok: boolean, seq?: number, reason?: string }>}
 */
export async function ensureRecord (link, { dir = dataDir(), request = requestDevices, cached = actasFromProxy } = {}) {
  if (!link?.device?.privateJwk || !link?.cert || !link?.iss) return { ok: false, reason: 'invalid link' }
  const have = trustedActaOf(link)
  if (have) return { ok: true, seq: have.seq }
  installNodeGlobals(dir)
  /** @type {string} */
  let cacheReason = 'none in the proxy cache'
  try {
    for (const acta of await cached({ proxy: link.proxy || DEFAULT_PROXY, profileId: link.iss })) {
      const r = await keepRecord(link, acta)
      if (r.adopt) { saveLink(dir, link); return { ok: true, seq: link.actaSeq } }
      cacheReason = 'proxy cache: ' + r.reason
    }
  } catch (err) {
    const e = /** @type {Error & { code?: string } | undefined} */ (err)
    cacheReason = 'proxy cache: ' + (e?.code || e?.message || 'unreachable')
  }
  try {
    const { acta } = await request({ master: link.iss, proxy: link.proxy || DEFAULT_PROXY, device: link.device, cert: link.cert })
    const r = await keepRecord(link, acta)
    if (!r.adopt) return { ok: false, reason: 'record not trusted: ' + r.reason + ' (' + cacheReason + ')' }
    saveLink(dir, link)
    return { ok: true, seq: link.actaSeq }
  } catch (err) {
    const e = /** @type {Error & { code?: string } | undefined} */ (err)
    return { ok: false, reason: (e?.message || e?.code || 'unreachable') + ' (' + cacheReason + ')' }
  }
}

/** Lo que se espera al proxio para preguntarle por las actas. */
const ACTA_CACHE_TIMEOUT_MS = 10000

/**
 * Las actas de una cuenta que guarda el proxio (`getActas`, websocket-proxy ≥ 1.10.0). NO son de
 * confianza por venir de aquí: quien las usa las pasa por `keepRecord`.
 * @param {{ proxy: string, profileId: string }} opts
 * @returns {Promise<DotrinoActa[]>}
 */
async function actasFromProxy ({ proxy, profileId }) {
  const { WebSocketProxyClient } = await import('@dotrino/proxy-client')
  // Un cliente de una sola consulta: no acepta canales directos, pero no apaga WebRTC.
  const c = new WebSocketProxyClient({ url: proxy, autoReconnect: false, acceptDirectFrom: () => false })
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let t
  const timeout = new Promise((_resolve, reject) => { t = setTimeout(() => reject(Object.assign(new Error('proxy did not answer'), { code: 'timeout' })), ACTA_CACHE_TIMEOUT_MS) })
  try {
    return /** @type {DotrinoActa[]} */ (await Promise.race([(async () => { await c.connect(); return c.getActas(profileId) })(), timeout]))
  } finally { clearTimeout(t); try { c.close() } catch (_) {} }
}

/**
 * El enlace como lo esperan `ContentClient.connect({ link })` y `RemoteAgentClient`.
 * @param {AgentLink} link
 * @param {{ dir?: string }} [opts]
 */
export function clientLink (link, opts) {
  return { id: identityFromLink(link, opts), cert: link.cert, iss: link.iss, proxy: link.proxy || DEFAULT_PROXY }
}

export default { dataDir, loadLink, saveLink, parseQr, enroll, enrollInteractive, identityFromLink, clientLink, renewLink, renewalReason, storeRenewedCert, refreshChain, ensureRecord }
