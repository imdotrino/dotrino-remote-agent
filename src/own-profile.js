/**
 * own-profile.js — UN AGENTE CON PERFIL PROPIO: él es la bóveda de su perfil
 * (`docs/perfil-propio.md`, dueño 2026-12-07: «no se debe depender del vault», «el método es el
 * mismo, solo cambia quién es el vault»).
 *
 * No hay protocolo nuevo ni bóveda nueva: es el MISMO gestor de perfiles que corre `vaultd`
 * (`startVaultManager` de `@dotrino/vault/node`), con su directorio dentro de la carpeta del
 * agente (`<dir>/vault/`). Las reglas son las de siempre:
 *
 *   · La maestra va sellada con la contraseña del perfil. Solo se abre para admitir un aparato
 *     (de `pair` a `approve`), y se vuelve a cerrar. Cerrada, la bóveda sigue sirviendo con su
 *     llave de comunicación.
 *   · Sin invitación no hay alta: `pair` abre una, y el aparato que llega enseña su código, que
 *     se teclea aquí. El código no viaja.
 *   · `startRemoteAgent` la abre solo si la carpeta la tiene, y la deja en `remote.ownVault`. El
 *     agente atiende el emparejamiento en su socket local con `serveVaultRequest`.
 *   · El agente entra en su propia acta al crear el perfil, por la misma puerta que cualquier
 *     aparato (invitación + código), solo que las dos puntas están en este proceso. Su enlace
 *     (`link.json`) queda como el de cualquier agente enrolado: `identityFromLink` lo sirve igual.
 */
import fs from 'node:fs'
import path from 'node:path'
import { enroll, loadLink } from './link.js'
import { DEFAULT_PROXY, SIGN_SCOPE } from '../protocol.js'
/** @typedef {import('./link.js').AgentLink} AgentLink */

/** La carpeta de la bóveda, dentro de la del agente. */
export const OWN_VAULT_DIR = 'vault'

/** Con qué permisos entra el propio agente en su acta: `sign`, para que los clientes lo saluden. */
const AGENT_CAPS = ['sign']

/**
 * EL SCOPE DEL PAPEL. `startPairing({ caps })` pone los permisos en el acta, pero el papel sale del
 * `scope`, y sin él se queda con el de la bóveda por defecto (`vault:read`). El saludo entre agente
 * y aparato exige `vault:sign` en el papel (`verifyChain`), así que todo aparato de un perfil propio
 * entra con él: sin firmar no podría saludar a nadie.
 */
const PAIR_SCOPE = [SIGN_SCOPE]

/** @param {string} dir */
const vaultRoot = (dir) => path.join(dir, OWN_VAULT_DIR)

/**
 * ¿Esta carpeta de agente tiene perfil propio?
 * @param {string} dir
 */
export function hasOwnProfile (dir) {
  return fs.existsSync(path.join(vaultRoot(dir), 'profiles.json'))
}

/**
 * @typedef {object} OwnVaultOpts
 * @property {string} dir           la carpeta del agente
 * @property {string} product       quién corre la bóveda (`terminal-agent`…): se anuncia con eso
 * @property {string} version       su versión
 * @property {string} [proxyUrl]
 * @property {(...a: any[]) => void} [log]
 */

/**
 * Levanta el gestor sobre `<dir>/vault/`, con el candado de directorio que usa `vaultd`: dos
 * procesos con la misma bóveda se pisarían el disco.
 * @param {OwnVaultOpts} o
 */
async function startManager ({ dir, product, version, proxyUrl, log = () => {} }) {
  const { startVaultManager, takeLock } = await import('@dotrino/vault/node')
  const root = vaultRoot(dir)
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const { release } = takeLock(root)
  try {
    const mgr = await startVaultManager({ root, product, version, proxyUrl: proxyUrl || DEFAULT_PROXY, log })
    return { mgr, release }
  } catch (e) { release(); throw e }
}

/**
 * CREA EL PERFIL PROPIO: la bóveda, su contraseña y el enlace del agente, que entra en el acta
 * con `sign`. Devuelve el enlace, ya guardado en `<dir>/link.json`.
 *
 * Se para si la carpeta ya tiene enlace o bóveda: no pisa una identidad que existe.
 *
 * @param {OwnVaultOpts & { label: string, password: string }} o
 * @returns {Promise<AgentLink>}
 */
export async function createOwnProfile ({ dir, label, password, ...opts }) {
  if (typeof password !== 'string') throw Object.assign(new Error('a password is required'), { code: 'no-password' })
  if (loadLink(dir)) throw Object.assign(new Error('this agent is already linked: it cannot create its own profile on top'), { code: 'already-linked' })
  if (fs.existsSync(vaultRoot(dir))) throw Object.assign(new Error(`there is already a vault in ${vaultRoot(dir)}`), { code: 'vault-exists' })
  const { mgr, release } = await startManager({ dir, ...opts })
  let ok = false
  try {
    const p = await mgr.add(label)
    // La contraseña sella la maestra. `addDoor` la deja abierta: hace falta para admitir al agente.
    await mgr.addDoor(p.id, { kind: 'password', password })
    const vault = mgr.get(p.id)
    const pairing = await vault.startPairing({ scope: PAIR_SCOPE, caps: AGENT_CAPS })
    /** @type {Promise<unknown> | null} */
    let approving = null
    const link = await enroll({
      qr: pairing.qr,
      dir,
      label,
      onChallenge: ({ code }) => { approving = vault.approveDevice(code) },
      // Las dos puntas están en este proceso: si no sale en un minuto, no va a salir.
      timeoutMs: 60_000
    })
    await approving
    await mgr.lock(p.id)
    ok = true
    return link
  } finally {
    try { mgr.close() } catch (_) {}
    release()
    // Lo que se creó en ESTA llamada y quedó a medias se quita: una bóveda sin agente dentro
    // haría que el siguiente intento se parara con «ya hay una bóveda».
    if (!ok) fs.rmSync(vaultRoot(dir), { recursive: true, force: true })
  }
}

/**
 * @typedef {object} OwnVault
 * @property {string} profileId
 * @property {string} master                 la pública de la maestra (el `iss` del enlace)
 * @property {(o: { password: string, account: string, caps?: string[] }) => Promise<{ invite: string, url: string, expiresInMs: number, nearby: boolean }>} pair
 *   abre la maestra y una invitación (anunciada también en la red local y por Bluetooth). Una
 *   nueva sustituye a la anterior. La maestra se cierra al admitir, al cancelar o al caducar.
 *   `account`: con qué nombre ve la cuenta el aparato que entra (el que el dueño le dio al
 *   perfil). Obligatorio: sin él la app enseñaba uno de relleno, y uno inventado aquí sería igual.
 * @property {(o: { code: string }) => Promise<{ deviceId: string | null }>} approve
 *   admite al aparato que enseña ese código: sella el acta y cierra la maestra
 * @property {() => Promise<void>} cancel    cierra la invitación y la maestra
 * @property {() => boolean} pairing         si hay una invitación abierta
 * @property {() => void} close
 */

/**
 * ABRE LA BÓVEDA DEL PERFIL PROPIO y la deja sirviendo, cerrada. La corre el proceso del agente
 * mientras vive: el enlace del agente (y el de cualquier aparato que entre) la tiene por bóveda.
 *
 * Emparejar necesita la maestra ABIERTA desde la invitación, no solo al admitir: la bóveda
 * firma con ella lo que contesta al aparato que llega. Por eso la contraseña se pide en `pair`,
 * y la ventana abierta es la de la invitación (cinco minutos como mucho).
 *
 * @param {OwnVaultOpts} o
 * @returns {Promise<OwnVault>}
 */
export async function openOwnVault (o) {
  if (!hasOwnProfile(o.dir)) throw Object.assign(new Error('this agent has no profile of its own'), { code: 'no-own-profile' })
  const { encodeInvite, inviteUrl } = await import('@dotrino/vault/invite')
  const { mgr, release } = await startManager(o)
  const ids = mgr.list().map((/** @type {{ id: string }} */ p) => p.id)
  if (ids.length !== 1) {
    mgr.close(); release()
    throw Object.assign(new Error(`the agent's vault should hold one profile, it holds ${ids.length}`), { code: 'bad-own-vault' })
  }
  const id = ids[0]
  const vault = mgr.get(id)
  // Arranca cerrada, haya quedado como haya quedado.
  await mgr.lock(id)
  /** @type {string | null} */
  let token = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let expiry = null
  const end = async () => {
    if (expiry) { clearTimeout(expiry); expiry = null }
    if (token) { try { vault.stopPairing(token) } catch (_) {} token = null }
    await mgr.lock(id)
  }
  return {
    profileId: id,
    master: vault.master,
    async pair ({ password, account, caps }) {
      // EL NOMBRE DE LA CUENTA viaja en la invitación (`acct`): es lo que el aparato que entra
      // enseña como nombre del perfil.
      const name = typeof account === 'string' ? account.trim().slice(0, 40) : ''
      if (!name) throw Object.assign(new Error('the account name is missing: the device would show a made-up one'), { code: 'no-account-name' })
      await end()
      await mgr.unlock(id, { password })
      try {
        const r = await vault.startPairing({ scope: PAIR_SCOPE, account: name, ...(caps ? { caps } : {}) })
        token = r.token
        expiry = setTimeout(() => { end().catch(() => {}) }, r.expiresInMs)
        expiry.unref?.()
        return { invite: encodeInvite(r.qr), url: inviteUrl(r.qr), expiresInMs: r.expiresInMs, nearby: !!r.nearby }
      } catch (e) { await end(); throw e }
    },
    async approve ({ code }) {
      if (typeof code !== 'string' || !code.trim()) throw Object.assign(new Error('the code is missing'), { code: 'no-code' })
      if (!token) throw Object.assign(new Error('there is no invitation open: start pairing first'), { code: 'no-pairing' })
      try {
        const r = await vault.approveDevice(code.trim())
        return { deviceId: r?.deviceId || null }
      } finally { await end() }
    },
    cancel: end,
    pairing: () => !!token,
    close () { if (expiry) clearTimeout(expiry); try { mgr.close() } finally { release() } }
  }
}

/**
 * EL EMPAREJAMIENTO POR EL SOCKET LOCAL (`local.js`), igual en todo agente: una ventana o una orden
 * de ESTA máquina admite otro aparato en el perfil propio.
 *   cliente → agente: { type:'vault-pair', password } · { type:'vault-approve', code } ·
 *                     { type:'vault-cancel' }
 *   agente → cliente: { type:'vault-invite', invite, url, expiresInMs, nearby } ·
 *                     { type:'vault-approved', deviceId } · { type:'vault-cancelled' } · { type:'fail', code, message }
 * Va SOLO por el socket local, nunca en una sesión de otro aparato, y abrir la invitación pide la
 * contraseña del perfil. Los permisos con que entra el aparato los pone el agente (`caps`), no
 * quien pide.
 *
 * @param {{ send: (p: object) => unknown }} session
 * @param {any} msg
 * @param {OwnVault | null} vault
 * @param {{ caps: string[], account: string }} o  `account`: el nombre del perfil, con el que el aparato verá la cuenta
 * @returns {boolean}  si el mensaje era de esto
 */
export function serveVaultRequest (session, msg, vault, { caps, account }) {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('vault-')) return false
  /** @param {{ code?: string, message?: string }} e */
  const failed = (e) => { session.send({ type: 'fail', code: e.code || 'vault-error', message: e.message || String(e) }) }
  if (!vault) {
    failed(Object.assign(new Error('this agent has no vault of its own, or it has not started yet'), { code: 'no-own-profile' }))
    return true
  }
  if (msg.type === 'vault-pair') {
    vault.pair({ password: String(msg.password ?? ''), account, caps })
      .then((r) => session.send({ type: 'vault-invite', ...r })).catch(failed)
  } else if (msg.type === 'vault-approve') {
    vault.approve({ code: String(msg.code ?? '') })
      .then((r) => session.send({ type: 'vault-approved', ...r })).catch(failed)
  } else if (msg.type === 'vault-cancel') {
    vault.cancel().then(() => session.send({ type: 'vault-cancelled' })).catch(failed)
  } else {
    failed(Object.assign(new Error(`unknown request: ${msg.type}`), { code: 'bad-request' }))
  }
  return true
}

export default { OWN_VAULT_DIR, hasOwnProfile, createOwnProfile, openOwnVault, serveVaultRequest }
