/**
 * EL AGENTE ES LA BÓVEDA DE SU PERFIL (docs/perfil-propio.md). Contra un proxio de verdad (el
 * del repo hermano `dotrino-proxy`, en un puerto local):
 *   · crear el perfil deja al agente en su propia acta, con `sign`, y su enlace con esa bóveda;
 *   · una contraseña que no vale no deja nada a medias, y no se crea encima de un enlace;
 *   · emparejar pide la contraseña, el código lo trae el aparato que llega, y al admitirlo la
 *     maestra se vuelve a cerrar;
 *   · los dos se saludan: el aparato nuevo tiene `sign` + `terminal` y el agente, `sign`.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createOwnProfile, openOwnVault, hasOwnProfile, serveVaultRequest, OWN_VAULT_DIR } from '../src/own-profile.js'
import { startRemoteAgent } from '../src/agent.js'
import { enroll, identityFromLink, clientLink } from '../src/link.js'
import { RemoteAgentClient } from '../src/client.js'
import { canGreet, missingCaps } from '../src/membership.js'

const require = createRequire(import.meta.url)
const proxyServer = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dotrino-proxy', 'server.js')
const haveProxy = fs.existsSync(proxyServer)
const PASSWORD = 'caballo bateria grapa'

/** @type {any} */
let proxy
let proxyUrl = ''
let tmp = ''
before(async () => {
  if (!haveProxy) return
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-own-'))
  // La base del proxio, fuera del repo.
  process.env.PROXY_DB_FILE = path.join(tmp, 'proxy-data.db')
  proxy = require(proxyServer)
  proxyUrl = `ws://127.0.0.1:${await proxy.start(0)}`
})
after(async () => {
  try { await proxy?.stop() } catch (_) {}
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
})

const opts = (/** @type {string} */ dir) => ({ dir, product: 'remote-agent-test', version: '0.0.0', proxyUrl, log: () => {} })

test('perfil propio: crear, emparejar un aparato y saludarse', { skip: !haveProxy && 'needs ../dotrino-proxy (sibling checkout)', timeout: 120_000 }, async () => {
  const dir = path.join(tmp, 'agent')

  await assert.rejects(createOwnProfile({ ...opts(dir), label: 'terminal-agent', password: 'corta' }), (e) => /** @type {any} */ (e).code === 'PASSWORD_TOO_SHORT')
  assert.equal(fs.existsSync(path.join(dir, OWN_VAULT_DIR)), false, 'a failed create leaves no vault behind')

  const link = await createOwnProfile({ ...opts(dir), label: 'terminal-agent', password: PASSWORD })
  assert.ok(hasOwnProfile(dir))
  await assert.rejects(createOwnProfile({ ...opts(dir), label: 'terminal-agent', password: PASSWORD }), (e) => /** @type {any} */ (e).code === 'already-linked')

  const vault = await openOwnVault(opts(dir))
  try {
    assert.equal(vault.master, link.iss, 'the agent link points at its own vault')
    await assert.rejects(vault.pair({ password: PASSWORD, account: '  ' }), (e) => /** @type {any} */ (e).code === 'no-account-name')
    await assert.rejects(vault.pair({ password: 'otra otra otra otra', account: 'movil' }), (e) => /** @type {any} */ (e).code === 'WRONG_PASSWORD')
    assert.equal(vault.pairing(), false)
    await assert.rejects(vault.approve({ code: '123456' }), (e) => /** @type {any} */ (e).code === 'no-pairing')
  } finally { vault.close() }

  // El agente corre la bóveda él solo, y el emparejamiento llega por su socket local.
  /** @type {(s: any) => void} */
  let onSessionCb = () => {}
  const remote = await startRemoteAgent({ dir, proxyUrl, quiet: true, product: 'remote-agent-test', version: '0.0.0', needs: ['terminal'], onSession: (s) => onSessionCb(s) })
  try {
    assert.ok(remote.ownVault, 'startRemoteAgent opens the own vault')
    /** @param {object} msg @returns {Promise<any>} */
    const ask = (msg) => new Promise((resolve) => {
      assert.ok(serveVaultRequest({ send: resolve }, msg, remote.ownVault, { caps: ['sign', 'terminal'], account: 'movil' }))
    })
    const inv = await ask({ type: 'vault-pair', password: PASSWORD })
    assert.equal(inv.type, 'vault-invite')
    assert.ok(inv.invite && inv.url.startsWith('https://'))
    /** @type {string | null} */
    let code = null
    const phoneP = enroll({ qr: inv.invite, dir: path.join(tmp, 'phone'), label: 'phone', onChallenge: (c) => { code = c.code }, timeoutMs: 60_000 })
    const t0 = Date.now()
    while (!code && Date.now() - t0 < 30_000) await new Promise((r) => setTimeout(r, 50))
    assert.ok(code, 'the arriving device shows its code')
    const r = await ask({ type: 'vault-approve', code })
    assert.equal(r.type, 'vault-approved')
    assert.ok(r.deviceId)
    assert.equal(remote.ownVault?.pairing(), false, 'admitting closes the invitation (and the master key)')
    const phone = await phoneP

    const { acta } = await identityFromLink(link, { dir }).listVaultDevices()
    assert.ok(canGreet(acta, phone.device.publickey), 'the agent greets the new device')
    assert.deepEqual(missingCaps(acta, phone.device.publickey, ['terminal']), [])
    assert.ok(canGreet(acta, link.device.publickey), 'the new device greets the agent')
    assert.deepEqual(phone.cert.scope, ['vault:sign'], 'the paper carries sign, not the vault default')

    // Y abre sesión de verdad con el agente: es lo que el papel tiene que dejar pasar.
    /** @type {any[]} */
    const sessions = []
    const sessionUp = new Promise((resolve) => { onSessionCb = (s) => { sessions.push(s); resolve(s) } })
    const c = new RemoteAgentClient(clientLink(phone, { dir: path.join(tmp, 'phone') }), { agentPubkey: link.device.publickey, proxyUrl })
    try {
      await c.connect()
      const s = /** @type {any} */ (await sessionUp)
      assert.equal(s.device, phone.device.publickey)
    } finally { await c.close() }

    // EL NOMBRE DE LA CUENTA viaja en la invitación: el aparato que entra lo ve como nombre del
    // perfil (sin él, la app ponía uno de relleno). Se mira con el enrolamiento del pilar, que
    // es el que usan las apps y devuelve `account`.
    const { parseInvite } = await import('@dotrino/vault/invite')
    const { enrollDevice } = await import('@dotrino/identity/vault/remote.js')
    const { makeDeviceKey } = await import('@dotrino/identity/capabilities')
    const inv2 = await ask({ type: 'vault-pair', password: PASSWORD })
    /** @type {string | null} */
    let code2 = null
    const tabletP = enrollDevice({ qr: parseInvite(inv2.invite), device: await makeDeviceKey({ label: 'tablet' }), label: 'tablet', onChallenge: (/** @type {any} */ c) => { code2 = c.code ?? c } })
    const t1 = Date.now()
    while (!code2 && Date.now() - t1 < 30_000) await new Promise((r) => setTimeout(r, 50))
    assert.equal((await ask({ type: 'vault-approve', code: code2 })).type, 'vault-approved')
    assert.equal((await tabletP).account, 'movil')
  } finally { remote.close() }
})

test('serveVaultRequest: sin bóveda propia lo dice, y lo que no es suyo no lo toca', () => {
  /** @type {any[]} */
  const sent = []
  assert.equal(serveVaultRequest({ send: (p) => sent.push(p) }, { type: 'own-send' }, null, { caps: [], account: 'x' }), false)
  assert.equal(serveVaultRequest({ send: (p) => sent.push(p) }, { type: 'vault-pair', password: 'x' }, null, { caps: [], account: 'x' }), true)
  assert.equal(sent[0].type, 'fail')
  assert.equal(sent[0].code, 'no-own-profile')
})
