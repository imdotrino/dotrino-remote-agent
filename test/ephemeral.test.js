import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { ephemeralServer, tunnelConfig, TUNNEL_URL_RE, waitPublished } from '../src/ephemeral.js'
import { postToMailbox, fetchFromMailbox } from '../node_modules/@dotrino/proxy-client/src/mailbox.js'

// El túnel de mentira: da una URL https como la de verdad, y `local` la traduce al puerto local.
let localPort = 0
const fakeTunnel = async (port) => { localPort = port; return { url: 'https://eph.test', close () {} } }
const local = (u) => String(u).replace('https://eph.test', `http://127.0.0.1:${localPort}`)
const lfetch = (u, o) => fetch(local(u), o)
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'eph-'))

test('tunnelConfig: nada, cloudflare, ngrok sin token y uno desconocido', () => {
  assert.equal(tunnelConfig({}), null)
  assert.deepEqual(tunnelConfig({ TUNNEL_PROVIDER: 'cloudflare' }), { provider: 'cloudflare', ngrokToken: null })
  assert.throws(() => tunnelConfig({ TUNNEL_PROVIDER: 'ngrok' }), { code: 'transport-incomplete' })
  assert.deepEqual(tunnelConfig({ TUNNEL_PROVIDER: 'ngrok', NGROK_AUTHTOKEN: 'x' }), { provider: 'ngrok', ngrokToken: 'x' })
  assert.throws(() => tunnelConfig({ TUNNEL_PROVIDER: 'ftp' }), { code: 'transport-unknown-provider' })
})

test('las URLs de cada túnel se reconocen en lo que imprimen', () => {
  assert.equal(TUNNEL_URL_RE.cloudflare.exec('INF |  https://red-blue-cat.trycloudflare.com  |')[0], 'https://red-blue-cat.trycloudflare.com')
  // La API a la que cloudflared pide el túnel no es el túnel (smoke:messenger-ladder, 2026-12-09).
  assert.equal(TUNNEL_URL_RE.cloudflare.exec('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": EOF'), null)
  assert.equal(TUNNEL_URL_RE.cloudflare.exec('Post "https://api.trycloudflare.com/tunnel"\nINF |  https://red-blue-cat.trycloudflare.com  |')[0], 'https://red-blue-cat.trycloudflare.com')
  assert.equal(TUNNEL_URL_RE.ngrok.exec('{"lvl":"info","msg":"started tunnel","url":"https://ab12.ngrok-free.app"}')[1], 'https://ab12.ngrok-free.app')
})

test('subir pide el token de ESE objeto; bajar es abierto; lo bajado se abre con la llave del aviso', async () => {
  const eph = ephemeralServer({ provider: 'cloudflare', dir: dir(), openTunnel: fakeTunnel })
  try {
    const box = await eph.mailbox()
    // Sin token, o con el de otro objeto, no se sube nada.
    assert.equal((await fetch(box.put.replace(/\?t=.*/, ''), { method: 'PUT', body: 'x' })).status, 403)
    const other = await eph.mailbox()
    assert.equal((await fetch(box.put.replace(/\?t=.*/, '?' + new URL(other.put).searchParams), { method: 'PUT', body: 'x' })).status, 403)
    // El camino del pilar, de punta a punta.
    const whole = JSON.stringify({ type: 'DM', text: 'x'.repeat(2_000_000) })
    const notice = await postToMailbox({ mailbox: async () => box }, whole)
    assert.equal((await fetch(box.put, { method: 'PUT', body: 'y' })).status, 409, 'un objeto no se pisa')
    const got = await fetchFromMailbox(notice, { fetchImpl: lfetch, unpack: () => { throw new Error('no') } })
    assert.equal(got.text.length, 2_000_000)
    const r = await lfetch(box.get)
    assert.equal(r.headers.get('access-control-allow-origin'), '*', 'el navegador puede bajarlo')
  } finally { eph.close() }
})

test('lo caducado ya no se baja', async () => {
  const eph = ephemeralServer({ provider: 'cloudflare', dir: dir(), openTunnel: fakeTunnel, ttlMs: 50 })
  try {
    const box = await eph.mailbox()
    assert.equal((await fetch(box.put, { method: 'PUT', body: 'hola' })).status, 201)
    assert.equal((await lfetch(box.get)).status, 200)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal((await lfetch(box.get)).status, 404)
  } finally { eph.close() }
})

test('el túnel espera a que su nombre exista en los autoritativos; si no se llega a ellos, lo dice', async () => {
  let asks = 0
  const resolver = {
    resolveNs: async () => ['ns1.example'],
    lookup: async () => '192.0.2.1',
    resolveAt: async (servers, h) => {
      assert.deepEqual(servers, ['192.0.2.1'])
      if (++asks < 3) throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' })
      return ['198.51.100.7']
    }
  }
  await waitPublished('a-b.trycloudflare.com', 'trycloudflare.com', Date.now() + 5000, { resolver, stepMs: 1 })
  assert.equal(asks, 3)
  const blocked = { ...resolver, resolveAt: async () => { throw Object.assign(new Error('t'), { code: 'ETIMEOUT' }) } }
  await assert.rejects(waitPublished('a-b.trycloudflare.com', 'trycloudflare.com', Date.now() + 5000, { resolver: blocked, stepMs: 1 }), (e) => e.code === 'tunnel-failed' && /ETIMEOUT/.test(e.message))
  const never = { ...resolver, resolveAt: async () => { throw Object.assign(new Error('n'), { code: 'ENOTFOUND' }) } }
  await assert.rejects(waitPublished('a-b.trycloudflare.com', 'trycloudflare.com', Date.now() + 20, { resolver: never, stepMs: 5 }), /was not published/)
})
