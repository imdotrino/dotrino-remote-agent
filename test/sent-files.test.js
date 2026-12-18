// Lo que el agente manda se guarda cifrado 7 días y se da a quien lo pide (FILE_ASK → FILE_GIVE).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sentFileStore } from '../src/sent-files.js'
import { ownMessages, FILE_ASK, FILE_GIVE } from '../src/own.js'

const k = (n) => JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x' + n, y: 'y' + n })
const ME = k('me')
const PHONE = { pub: k('phone'), encPub: k('phone-enc'), label: 'Teléfono' }
const TABLET = { pub: k('tablet'), encPub: k('tablet-enc'), label: 'Tablet' }
const acta = { members: [{ pub: ME, encPub: k('me-enc') }, PHONE, TABLET] }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sent-files-'))
const fakeClient = () => { const sent = []; return { sent, async locate () { return 'T' }, pubkeyOfToken: () => null, async sendSealed (to, payload, opts) { sent.push({ to, payload, opts }) } } }

test('se guarda cifrado y se lee igual; lo de otro id no', () => {
  const dir = tmp()
  const s = sentFileStore(dir)
  s.put('m1', { name: 'v.mp4', mime: 'video/mp4', data: new Uint8Array([1, 2, 3]) })
  const raw = fs.readFileSync(path.join(dir, 'sent', fs.readdirSync(path.join(dir, 'sent'))[0]), 'utf8')
  assert.ok(!raw.includes('v.mp4'), 'en el disco no queda nada en claro')
  const f = s.get('m1')
  assert.equal(f.name, 'v.mp4')
  assert.deepEqual([...f.data], [1, 2, 3])
  assert.equal(s.get('m2'), null)
})

test('caduca a los 7 días y se pasa del tope borrando lo más viejo', () => {
  const dir = tmp()
  let t = Date.now()
  const s = sentFileStore(dir, { now: () => t, keepBytes: 1 })
  s.put('a', { name: 'a', mime: 'x/y', data: new Uint8Array(10) })
  s.put('b', { name: 'b', mime: 'x/y', data: new Uint8Array(10) })
  assert.equal(fs.readdirSync(path.join(dir, 'sent')).length, 0, 'con tope de 1 byte no queda nada')
  const s2 = sentFileStore(dir, { now: () => t })
  s2.put('c', { name: 'c', mime: 'x/y', data: new Uint8Array(1) })
  t += 8 * 24 * 60 * 60 * 1000
  assert.equal(s2.get('c'), null)
})

test('send guarda el archivo y FILE_ASK de un aparato de la cuenta lo da solo a ese aparato', async () => {
  const dir = tmp()
  const client = fakeClient()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, sentFiles: sentFileStore(dir) })
  const r = await own.send({ text: 'video', file: { name: 'v.mp4', mime: 'video/mp4', data: new Uint8Array([9, 8]) } })
  client.sent.length = 0
  const handled = await own.handle('tok', { type: FILE_ASK, id: r.id }, { sealed: true, fromPubkey: TABLET.pub, senderEncPub: TABLET.encPub })
  assert.equal(handled, true)
  assert.equal(client.sent.length, 1)
  const g = client.sent[0]
  assert.deepEqual(g.to, [TABLET.pub])
  assert.equal(g.opts.peerEncPub, TABLET.encPub)
  assert.equal(g.payload.type, FILE_GIVE)
  assert.equal(g.payload.id, r.id)
  assert.equal(g.payload.file.size, 2)
  assert.deepEqual([...g.payload.file.data], [9, 8])
})

test('FILE_ASK de un id que no se guardó, o sellado por otro, no da nada', async () => {
  const client = fakeClient()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, sentFiles: sentFileStore(tmp()) })
  await own.handle('tok', { type: FILE_ASK, id: 'nada' }, { sealed: true, fromPubkey: TABLET.pub, senderEncPub: TABLET.encPub })
  await own.handle('tok', { type: FILE_ASK, id: 'nada' }, { sealed: true, fromPubkey: TABLET.pub, senderEncPub: PHONE.encPub })
  assert.equal(client.sent.length, 0)
})
