import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { ephemeralServer, tunnelConfig, TUNNEL_URL_RE } from '../src/ephemeral.js'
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
