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
// Cada prueba con su archivo de 429: nunca el de ~/.dotrino.
const limits = () => path.join(dir(), 'tunnel-limits.json')
/** Un envío no espera a que abra: se pide y se espera aquí a que esté. */
async function ready (eph) {
  eph.warm()
  const end = Date.now() + 5000
  while (!eph.url() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
  assert.ok(eph.url(), 'el túnel abrió')
}
const settle = () => new Promise((r) => setTimeout(r, 30))

test('tunnelConfig: nada, el elegido primero, ngrok solo con token, y uno desconocido', () => {
  assert.equal(tunnelConfig({}), null)
  assert.deepEqual(tunnelConfig({ TUNNEL_PROVIDER: 'cloudflare' }), { providers: ['cloudflare'], ngrokToken: null })
  assert.deepEqual(tunnelConfig({ TUNNEL_PROVIDER: 'cloudflare', NGROK_AUTHTOKEN: 'x' }), { providers: ['cloudflare', 'ngrok'], ngrokToken: 'x' })
  assert.deepEqual(tunnelConfig({ TUNNEL_PROVIDER: 'ngrok', NGROK_AUTHTOKEN: 'x' }), { providers: ['ngrok', 'cloudflare'], ngrokToken: 'x' })
  assert.throws(() => tunnelConfig({ TUNNEL_PROVIDER: 'ngrok' }), { code: 'transport-incomplete' })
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
  const eph = ephemeralServer({ providers: ['cloudflare'], dir: dir(), limitsFile: limits(), openTunnel: fakeTunnel })
  try {
    await ready(eph)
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
  const eph = ephemeralServer({ providers: ['cloudflare'], dir: dir(), limitsFile: limits(), openTunnel: fakeTunnel, ttlMs: 50 })
  try {
    await ready(eph)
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

test('tras un fallo, se espera antes de volver a abrir el túnel, también en un envío (que no espera: sube de escalón)', async () => {
  let t = 0
  let tries = 0
  const eph = ephemeralServer({ providers: ['cloudflare'], dir: dir(), limitsFile: limits(), now: () => t, openTunnel: async () => { tries++; throw Object.assign(new Error('boom'), { code: 'tunnel-failed' }) } })
  try {
    eph.warm(); await settle()
    assert.equal(tries, 1)
    eph.warm(); await settle()
    assert.equal(tries, 1, 'dentro de la espera no lo intenta')
    t = 61_000
    eph.warm(); await settle()
    assert.equal(tries, 2, 'pasado 1 min, sí')
    t = 61_000 + 90_000
    eph.warm(); await settle()
    assert.equal(tries, 2, 'el segundo fallo dobla la espera a 2 min')
    await assert.rejects(eph.mailbox(), (e) => e.code === 'tunnel-not-ready')
    await settle()
    assert.equal(tries, 2, 'un envío dentro de la espera no pide otro túnel (eso eran los 429)')
    t = 61_000 + 121_000
    await assert.rejects(eph.mailbox(), (e) => e.code === 'tunnel-not-ready', 'pasada la espera lo pide por debajo, y este envío no espera')
    await settle()
    assert.equal(tries, 3)
  } finally { eph.close() }
})

test('si el primer túnel no abre se prueba el siguiente; si fallan todos, el error dice cada uno', async () => {
  const tried = []
  const eph = ephemeralServer({
    providers: ['cloudflare', 'ngrok'], dir: dir(), limitsFile: limits(),
    openTunnel: async (port, prov) => { tried.push(prov); if (prov === 'cloudflare') throw new Error('429'); return fakeTunnel(port) }
  })
  try {
    await ready(eph)
    const box = await eph.mailbox()
    assert.deepEqual(tried, ['cloudflare', 'ngrok'])
    assert.match(box.get, /^https:\/\/eph\.test\/f\//)
  } finally { eph.close() }
  const logs = []
  const none = ephemeralServer({ providers: ['ngrok', 'cloudflare'], dir: dir(), limitsFile: limits(), log: (m) => logs.push(m), openTunnel: async (_, prov) => { throw new Error(prov + ' down') } })
  try {
    await assert.rejects(none.mailbox(), (e) => e.code === 'tunnel-not-ready')
    await settle()
    assert.ok(logs.some((l) => /ngrok: ngrok down \| cloudflare: cloudflare down/.test(l)), 'el log dice cada uno')
  } finally { none.close() }
})

test('antes de un envío se comprueba que el túnel sigue llegando; si no, se abre otro en orden', async () => {
  let t = 0
  let reach = true
  const opened = []
  const eph = ephemeralServer({
    providers: ['cloudflare', 'ngrok'], dir: dir(), limitsFile: limits(), now: () => t,
    check: async () => reach,
    openTunnel: async (port, prov) => { opened.push(prov); if (prov === 'cloudflare' && opened.length > 1) throw new Error('429'); return fakeTunnel(port) }
  })
  try {
    await ready(eph)
    await eph.mailbox()
    assert.deepEqual(opened, ['cloudflare'])
    reach = false
    t = 30_000
    await eph.mailbox()
    assert.deepEqual(opened, ['cloudflare'], 'comprobado hace menos de 1 min: no se pregunta')
    t = 120_000
    await assert.rejects(eph.mailbox(), (e) => e.code === 'tunnel-not-ready', 'ya no llega: este envío sube de escalón')
    await settle()
    assert.deepEqual(opened, ['cloudflare', 'cloudflare', 'ngrok'], 'y se abre otro por debajo, en orden')
  } finally { eph.close() }
})

test('un 429 se respeta una hora, también en el agente que arranca después', async () => {
  const file = limits()
  let t = 1_000_000
  const tried = []
  const open = async (port, prov) => {
    tried.push(prov)
    if (prov === 'cloudflare') throw Object.assign(new Error('tunnel: cloudflare said too many requests (429)'), { code: 'tunnel-rate-limited' })
    return fakeTunnel(port)
  }
  const a = ephemeralServer({ providers: ['cloudflare', 'ngrok'], dir: dir(), limitsFile: file, now: () => t, openTunnel: open })
  try { await ready(a) } finally { a.close() }
  assert.deepEqual(tried, ['cloudflare', 'ngrok'])
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).cloudflare > t, 'apuntado en el archivo')
  // Otro proceso, media hora después: a Cloudflare no se le pide.
  t += 30 * 60_000
  const b = ephemeralServer({ providers: ['cloudflare', 'ngrok'], dir: dir(), limitsFile: file, now: () => t, openTunnel: open })
  try { await ready(b) } finally { b.close() }
  assert.deepEqual(tried, ['cloudflare', 'ngrok', 'ngrok'])
  // Pasada la hora, sí.
  t += 31 * 60_000
  const c = ephemeralServer({ providers: ['cloudflare', 'ngrok'], dir: dir(), limitsFile: file, now: () => t, openTunnel: open })
  try { await ready(c) } finally { c.close() }
  assert.deepEqual(tried, ['cloudflare', 'ngrok', 'ngrok', 'cloudflare', 'ngrok'])
})
