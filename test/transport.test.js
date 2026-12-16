/**
 * EL TRANSPORTE DEL PERFIL EN NODE (`src/transport.js`): el agente saca el TURN y el buzón del
 * cajón `transport` de su bóveda, como el navegador lo saca del iframe. La bóveda es de mentira
 * (`deps`); lo que se prueba es lo que el agente hace con lo que le llega.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeDeviceKey, makeDeviceEncKey } from '@dotrino/identity/capabilities'
import { linkTransport } from '../src/transport.js'

const VARS = { TURN_PROVIDER: 'coturn', TURN_URLS: 'turn:turn.example.com:3478', TURN_SECRET: 's3cret' }

async function vaultLink () {
  const d = await makeDeviceKey({ label: 'test-agent' })
  const e = await makeDeviceEncKey()
  return {
    device: { publickey: d.publickey, privateJwk: d.privateJwk },
    enc: { publickey: e.encPublickey, privateJwk: e.encPrivateJwk },
    cert: { sub: d.publickey }, iss: '{"master":1}', proxy: 'wss://proxy.example.com', label: 'test-agent'
  }
}

test('un enlace propio (sin bóveda) no tiene transporte del perfil', async () => {
  const d = await makeDeviceKey({ label: 'x' })
  assert.equal(linkTransport(/** @type {any} */ ({ self: true, device: d })), null)
})

test('pide el cajón transport a la bóveda del enlace y lo abre con la llave de cifrado del enlace', async () => {
  const link = await vaultLink()
  /** @type {any[]} */
  const asked = []
  let opened = 0
  const t = linkTransport(/** @type {any} */ (link), {
    requestDrawer: async (args) => { asked.push(args); return { sealed: { s: 1 }, acta: { seq: 3 } } },
    openDrawer: async (sealed, opts) => {
      opened++
      assert.deepEqual(sealed, { s: 1 })
      assert.equal(opts.ns, 'transport')
      assert.equal(opts.masterPubkey, link.iss)
      assert.equal(typeof opts.openWrap, 'function')
      return VARS
    }
  })
  assert.ok(t)
  const ice = await t.ice()
  assert.ok(Array.isArray(ice.iceServers) && ice.iceServers.some((/** @type {any} */ s) => String(s.urls).includes('turn.example.com')))
  // El cajón se pide UNA vez y se reusa: ice y mailbox no van cada uno a la bóveda.
  await t.mailbox().catch(() => null)
  assert.equal(asked.length, 1)
  assert.equal(opened, 1)
  assert.equal(asked[0].ns, 'transport')
  assert.equal(asked[0].master, link.iss)
  assert.equal(asked[0].proxy, link.proxy)
})

test('sin el permiso transport falla con no-transport-permission (el pilar no reintenta)', async () => {
  const link = await vaultLink()
  const t = linkTransport(/** @type {any} */ (link), {
    requestDrawer: async () => { throw new Error('unauthorized: scope secrets:transport') },
    openDrawer: async () => VARS
  })
  await assert.rejects(() => /** @type {any} */ (t).ice(), (/** @type {any} */ e) => e.code === 'no-transport-permission')
})

test('un enlace sin llave de cifrado lo dice al pedir, sin romper la identidad', async () => {
  const link = /** @type {any} */ (await vaultLink())
  delete link.enc
  const t = linkTransport(link, { requestDrawer: async () => { throw new Error('no debería preguntar') }, openDrawer: async () => VARS })
  await assert.rejects(() => /** @type {any} */ (t).ice(), (/** @type {any} */ e) => e.code === 'no-enc-key')
})

test('el túnel va aparte del bucket: tunnel() da el servidor propio, mailbox() sigue siendo el bucket', async () => {
  const link = await vaultLink()
  let warmed = 0
  let made = 0
  const t = /** @type {any} */ (linkTransport(/** @type {any} */ (link), {
    requestDrawer: async () => ({ sealed: {}, acta: {} }),
    openDrawer: async () => ({ ...VARS, TUNNEL_PROVIDER: 'cloudflare' }),
    ephemeral: /** @type {any} */ (() => { made++; return { warm () { warmed++ }, mailbox: async () => ({ put: 'p', get: 'g' }), close () {} } }),
    log: () => {}
  }))
  await t.ice()
  assert.equal(warmed, 1, 'el túnel arranca al leer la configuración')
  assert.deepEqual(await t.tunnel(), { put: 'p', get: 'g' })
  await t.ice()
  assert.equal(made, 1, 'el mismo servidor, no uno por llamada')
})

test('sin TUNNEL_PROVIDER, tunnel() dice no-tunnel (el pilar pasa al bucket sin avisar)', async () => {
  const link = await vaultLink()
  const t = /** @type {any} */ (linkTransport(/** @type {any} */ (link), { requestDrawer: async () => ({ sealed: {}, acta: {} }), openDrawer: async () => VARS }))
  await assert.rejects(() => t.tunnel(), (/** @type {any} */ e) => e.code === 'no-tunnel')
})
