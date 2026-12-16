/**
 * MENSAJES ENTRE LOS APARATOS DE LA CUENTA (own.js).
 *
 * Lo que se fija: a quién se manda (miembros con llave de cifrado, menos yo y los servicios),
 * de quién se acepta (un miembro, y solo si selló con SU llave del acta), que lo aceptado se
 * acusa, y que un aparato recién emparejado se encuentra trayendo el acta.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ownMessages, ownRecipients, validDm, ACK_TRIES, ACK_WAIT_MS, ACK_WAIT_PER_MB_MS } from '../src/own.js'

const k = (n) => JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x' + n, y: 'y' + n })
const ME = k('me')
const PHONE = { pub: k('phone'), encPub: k('phone-enc'), label: 'Teléfono' }
const LAPTOP = { pub: k('laptop'), encPub: k('laptop-enc'), label: 'Portátil' }
const MASTER = { pub: k('master'), encPub: k('master-enc'), label: '', caps: ['sealer'] }
const VAULT = { pub: k('vault'), encPub: k('vault-enc'), cn: 'vault', vault: MASTER.pub }
const NOENC = { pub: k('noenc'), label: 'Viejo' }
const acta = { members: [MASTER, { pub: ME, encPub: k('me-enc') }, PHONE, LAPTOP, VAULT, NOENC] }

function fakeClient ({ online = true } = {}) {
  const sent = []
  return {
    sent,
    online,
    async locate () { return this.online ? 'T-LIVE' : null },
    pubkeyOfToken: () => null,
    async sendSealed (to, payload, opts) { sent.push({ to, payload, opts }) }
  }
}

test('a quién se escribe: miembros con llave de cifrado, menos yo, los servicios y la maestra de la bóveda', () => {
  assert.deepEqual(ownRecipients(acta, ME).map((m) => m.label), ['Teléfono', 'Portátil'])
  assert.deepEqual(ownRecipients(null, ME), [])
})

test('send manda a cada aparato con SU llave del acta y la marca del messenger', async () => {
  const client = fakeClient()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false })
  const r = await own.send({ text: 'hola', file: { name: 'a.mp3', mime: 'audio/mpeg', data: new Uint8Array([1, 2]) } })
  assert.equal(r.sentTo.length, 2)
  assert.equal(client.sent.length, 2)
  for (const s of client.sent) {
    assert.equal(s.payload.type, 'DM')
    assert.equal(s.payload.mid, r.id)
    assert.equal(s.opts.app, 'messenger')
    assert.ok(s.payload.file.data instanceof Uint8Array)
  }
  assert.equal(client.sent[0].opts.peerEncPub, PHONE.encPub)
})

test('send con `to` elige por nombre del acta; sin coincidencia lo dice', async () => {
  const client = fakeClient()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false })
  const r = await own.send({ text: 'x', to: 'teléfono' })
  assert.deepEqual(r.sentTo.map((d) => d.label), ['Teléfono'])
  await assert.rejects(own.send({ text: 'x', to: 'nadie' }), (e) => e.code === 'no-match')
})

test('el tope es del camino de cada aparato: lo que no cabe en la cola de uno sale para otro', async () => {
  const sent = []
  const client = {
    pubkeyOfToken: () => null,
    async sendSealed (to, payload, opts) {
      // El teléfono está apagado y el archivo no cabe en la cola; el portátil está conectado.
      if (opts.peerEncPub === PHONE.encPub) throw Object.assign(new Error('too big to wait in the proxy'), { code: 'too-big-for-queue' })
      sent.push(opts.peerEncPub)
    }
  }
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false })
  const r = await own.send({ text: 'grande', file: { name: 'a.jpg', mime: 'image/jpeg', data: new Uint8Array([1]) } })
  assert.deepEqual(r.sentTo.map((d) => d.label), ['Portátil'])
  assert.deepEqual(r.failed.map((d) => [d.label, d.code]), [['Teléfono', 'too-big-for-queue']])
  // Para uno solo que no cabe, se dice con su código.
  await assert.rejects(own.send({ text: 'grande', to: 'teléfono' }), (e) => e.code === 'too-big-for-queue')
})

test('sin otros aparatos en el acta, no-devices', async () => {
  const own = ownMessages({ client: fakeClient(), myPub: ME, acta: () => ({ members: [{ pub: ME, encPub: k('me-enc') }] }), catchUp: async () => false })
  await assert.rejects(own.send({ text: 'x' }), (e) => e.code === 'no-devices')
})

test('lo que manda un miembro con su llave se entrega y se acusa', async () => {
  const client = fakeClient()
  const got = []
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, onMessage: (m) => got.push(m) })
  const handled = await own.handle('tok', { type: 'DM', mid: 'm1', text: 'listo', ts: 5 }, { sealed: true, fromPubkey: PHONE.pub, senderEncPub: PHONE.encPub })
  assert.equal(handled, true)
  assert.equal(got.length, 1)
  assert.equal(got[0].label, 'Teléfono')
  assert.equal(got[0].text, 'listo')
  assert.deepEqual(client.sent[0].payload, { type: 'DM_ACK', id: 'm1' })
  assert.equal(client.sent[0].opts.quiet, true)
})

test('sellado con otra llave que la del acta, se descarta', async () => {
  const client = fakeClient()
  const got = []
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, onMessage: (m) => got.push(m) })
  await own.handle('tok', { type: 'DM', mid: 'm1', text: 'x' }, { sealed: true, fromPubkey: PHONE.pub, senderEncPub: LAPTOP.encPub })
  assert.equal(got.length, 0)
  assert.equal(client.sent.length, 0)
})

test('de quien no está en el acta, de un servicio o bloqueado, no se acepta', async () => {
  const got = []
  const own = ownMessages({ client: fakeClient(), myPub: ME, acta: () => acta, catchUp: async () => false, isBlocked: (p) => p === LAPTOP.pub, onMessage: (m) => got.push(m) })
  await own.handle('t', { type: 'DM', text: 'x' }, { sealed: true, fromPubkey: k('stranger'), senderEncPub: k('stranger-enc') })
  await own.handle('t', { type: 'DM', text: 'x' }, { sealed: true, fromPubkey: VAULT.pub, senderEncPub: VAULT.encPub })
  await own.handle('t', { type: 'DM', text: 'x' }, { sealed: true, fromPubkey: LAPTOP.pub, senderEncPub: LAPTOP.encPub })
  assert.equal(got.length, 0)
})

test('sin sellar no es un mensaje entre aparatos', async () => {
  const own = ownMessages({ client: fakeClient(), myPub: ME, acta: () => acta, catchUp: async () => false })
  assert.equal(await own.handle('t', { type: 'DM', text: 'x' }, { fromPubkey: PHONE.pub }), false)
})

test('un aparato recién emparejado se encuentra trayendo el acta', async () => {
  let current = { members: [{ pub: ME, encPub: k('me-enc') }] }
  const got = []
  const own = ownMessages({
    client: fakeClient(), myPub: ME, acta: () => current,
    catchUp: async () => { current = acta; return true },
    onMessage: (m) => got.push(m)
  })
  await own.handle('t', { type: 'DM', text: 'nuevo' }, { sealed: true, fromPubkey: PHONE.pub, senderEncPub: PHONE.encPub })
  assert.equal(got.length, 1)
})

test('el acuse llama a onAck con quién lo acusó', async () => {
  const acks = []
  const own = ownMessages({ client: fakeClient(), myPub: ME, acta: () => acta, catchUp: async () => false, onAck: (id, from) => acks.push([id, from]) })
  await own.handle('t', { type: 'DM_ACK', id: 'm9' }, { sealed: true, fromPubkey: PHONE.pub, senderEncPub: PHONE.encPub })
  assert.deepEqual(acks, [['m9', PHONE.pub]])
})

test('validDm descarta un archivo sin bytes entero', () => {
  assert.equal(validDm({ type: 'DM', text: 'pie', file: { name: 'x', data: 'no' } }), null)
  assert.equal(validDm({ type: 'DM', text: 'ok' })?.text, 'ok')
})

/** Temporizadores a mano: `run()` dispara los pendientes. */
function fakeTimers () {
  let next = 1
  const live = new Map()
  return {
    live,
    set: (f, ms) => { const id = next++; live.set(id, { f, ms }); return id },
    clear: (id) => { live.delete(id) },
    async run () { const all = [...live.entries()]; live.clear(); for (const [, t] of all) await t.f(); return all.map(([, t]) => t.ms) }
  }
}

test('lo que no se acusa se manda otra vez, por pubkey, con el mismo mid (Android lo mató a mitad)', async () => {
  const client = fakeClient(); const timers = fakeTimers()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers })
  const r = await own.send({ text: 'v', file: { name: 'v.mp4', mime: 'video/mp4', data: new Uint8Array(3 * 1024 * 1024) }, to: 'Teléfono' })
  assert.equal(client.sent.length, 1)
  const waits = await timers.run()
  assert.deepEqual(waits, [ACK_WAIT_MS + 3 * ACK_WAIT_PER_MB_MS], 'the wait grows with the size')
  assert.equal(client.sent.length, 2, 'sent again')
  assert.equal(client.sent[1].payload.mid, r.id, 'with the same id: the phone drops the repeat')
  assert.deepEqual(client.sent[1].to, [PHONE.pub])
  assert.deepEqual(await timers.run(), [2 * (ACK_WAIT_MS + 3 * ACK_WAIT_PER_MB_MS)], 'and waits twice as long next time')
  // Llega el acuse: se deja de vigilar.
  await own.handle('T', { type: 'DM_ACK', id: r.id }, { sealed: true, fromPubkey: PHONE.pub, senderEncPub: PHONE.encPub })
  assert.equal(timers.live.size, 0)
  assert.deepEqual(own.pending(), [])
})

test('a un aparato apagado no se le reenvía: su copia ya espera en la cola (el «archivo fantasma»)', async () => {
  const client = fakeClient({ online: false }); const timers = fakeTimers()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers })
  const r = await own.send({ text: 'v', to: 'Teléfono' })
  assert.equal(client.sent[0].opts.id, r.id, 'el id del mensaje va en el sobre: quien ya lo tiene no lo baja otra vez')
  await timers.run(); await timers.run()
  assert.equal(client.sent.length, 1, 'ni una copia de más')
  assert.deepEqual(own.pending().map((p) => p.id), [r.id], 'pero se sigue mirando')
  // Se enciende y no lo acusa (murió a mitad): ahora sí se le manda otra vez.
  client.online = true
  await timers.run()
  assert.equal(client.sent.length, 2)
  own.close()
})

test('acusado a tiempo, no se repite; sin acuse tras los intentos, se dice', async () => {
  const client = fakeClient(); const timers = fakeTimers(); const warns = []
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers, warn: (w) => warns.push(w) })
  const a = await own.send({ text: 'a', to: 'Teléfono' })
  await own.handle('T', { type: 'DM_ACK', id: a.id }, { sealed: true, fromPubkey: PHONE.pub, senderEncPub: PHONE.encPub })
  assert.equal(timers.live.size, 0, 'acknowledged: nothing to watch')
  // El acuse de OTRO aparato no vale por el del teléfono.
  const b = await own.send({ text: 'b' })
  await own.handle('T', { type: 'DM_ACK', id: b.id }, { sealed: true, fromPubkey: LAPTOP.pub, senderEncPub: LAPTOP.encPub })
  assert.deepEqual(own.pending().map((p) => p.pub), [PHONE.pub])
  for (let i = 0; i < ACK_TRIES; i++) await timers.run()
  assert.equal(client.sent.filter((s) => s.payload.mid === b.id && s.to[0] === PHONE.pub).length, ACK_TRIES, 'the first send and the retries')
  assert.ok(warns.some((w) => w.includes('never acknowledged')), 'said in the log')
  assert.deepEqual(own.pending(), [])
  own.close()
})

test('un archivo que nunca se acusó tras los intentos: al aparato le llega el aviso de que no le llegó', async () => {
  const client = fakeClient(); const timers = fakeTimers()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers })
  const r = await own.send({ text: 'mira', file: { name: 'v.mp4', mime: 'video/mp4', data: new Uint8Array(1048576) }, to: 'Teléfono' })
  for (let i = 0; i < ACK_TRIES; i++) await timers.run()
  const notice = client.sent.find((x) => x.payload.mid !== r.id)
  assert.ok(notice, 'salió el aviso')
  assert.match(notice.payload.text, /No te llegó «v\.mp4».*never-acknowledged/)
  own.close()
})

test('a cada aparato por su pubkey: el proxio lo da a todas sus sesiones vivas o lo encola (nunca a un token suelto)', async () => {
  const byToken = []; const byPub = []
  const client = {
    pubkeyOfToken: (t) => (t === 'T-PHONE' ? PHONE.pub : null),
    // Un locate que contesta con un token: no se usa. Era el de la página que se cerraba.
    locate: async () => 'T-DYING',
    async sendSealedTo (token, payload, opts) { byToken.push({ token, payload, opts }) },
    async sendSealed (to, payload, opts) { byPub.push({ to, payload, opts }) }
  }
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers: fakeTimers() })
  await own.send({ text: 'hola' })
  assert.deepEqual(byToken, [])
  assert.deepEqual(byPub.map((s) => [s.to[0], s.opts.peerEncPub, s.opts.app]).sort(), [[LAPTOP.pub, LAPTOP.encPub, 'messenger'], [PHONE.pub, PHONE.encPub, 'messenger']].sort())
  // Y el canal directo se le acepta a un aparato de la cuenta, no a un token cualquiera.
  assert.equal(own.isOwnToken('T-PHONE'), true)
  assert.equal(own.isOwnToken('T-STRANGER'), false)
  own.close()
})

test('la espera cuenta todo lo que va en camino al mismo aparato (tres videos a la vez)', async () => {
  const client = fakeClient(); const timers = fakeTimers()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers })
  const mb = 1024 * 1024
  await own.send({ text: 'a', file: { name: 'a.mp4', mime: 'video/mp4', data: new Uint8Array(4 * mb) }, to: 'Teléfono' })
  await own.send({ text: 'b', file: { name: 'b.mp4', mime: 'video/mp4', data: new Uint8Array(3 * mb) }, to: 'Teléfono' })
  const waits = [...timers.live.values()].map((t) => t.ms)
  assert.deepEqual(waits, [ACK_WAIT_MS + 4 * ACK_WAIT_PER_MB_MS, ACK_WAIT_MS + 7 * ACK_WAIT_PER_MB_MS])
  own.close()
})

test('responder: lo que sale lleva de dónde viene (ctx) y la respuesta dice a qué contesta (re)', async () => {
  const client = fakeClient()
  const got = []
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, onMessage: (m) => got.push(m) })
  const r = await own.send({ text: 'listo', ctx: { title: '  Login de facturero\n' } })
  assert.deepEqual(client.sent[0].payload.ctx, { title: 'Login de facturero' })
  await assert.rejects(own.send({ text: 'x', ctx: { title: '  ' } }), { code: 'bad-request' })
  await own.handle('tok', { type: 'DM', mid: 'm2', text: 'dale', ts: 5, re: r.id }, { sealed: true, fromPubkey: PHONE.pub, senderEncPub: PHONE.encPub })
  assert.equal(got[0].re, r.id)
  assert.equal(validDm({ type: 'DM', text: 'a', re: 'x'.repeat(65) }).re, null)
  assert.equal(validDm({ type: 'DM', text: 'a' }).re, null)
})

test('send con mid: el id lo pone quien manda (lo apunta antes de que salga)', async () => {
  const client = fakeClient()
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false })
  const r = await own.send({ text: 'x', mid: 'mio-1' })
  assert.equal(r.id, 'mio-1')
  assert.equal(client.sent[0].payload.mid, 'mio-1')
  await assert.rejects(own.send({ text: 'x', mid: 'y'.repeat(65) }), { code: 'bad-request' })
})

test('un chat por persona: `chat` sale en el mensaje y vuelve con la respuesta', async () => {
  const client = fakeClient()
  const got = []
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, onMessage: (m) => got.push(m) })
  await own.send({ text: 'hola', chat: { id: 'wa:593', title: ' Ana\n ' }, to: 'teléfono' })
  assert.deepEqual(client.sent[0].payload.chat, { id: 'wa:593', title: 'Ana' })
  await assert.rejects(own.send({ text: 'x', chat: { id: 'con espacio' } }), (e) => e.code === 'bad-request')
  const meta = { sealed: true, fromPubkey: PHONE.pub, senderEncPub: PHONE.encPub }
  await own.handle(null, { type: 'DM', mid: 'a', text: 'sí', ts: 1, re: 'b', chat: { id: 'wa:593' } }, meta)
  assert.deepEqual(got[0].chat, { id: 'wa:593', title: 'wa:593' })
  assert.equal(got[0].re, 'b')
  await own.handle(null, { type: 'DM', mid: 'c', text: 'sin chat', ts: 1 }, meta)
  assert.equal(got[1].chat, null)
  await own.handle(null, { type: 'DM', mid: 'd', text: 'roto', ts: 1, chat: {} }, meta)
  assert.equal(got.length, 2, 'un chat roto no se entrega')
  own.close()
})

test('si el archivo no sale, al aparato le llega un texto que dice qué no llegó y por qué', async () => {
  const sent = []
  const client = {
    pubkeyOfToken: () => null,
    async sendSealed (to, payload, opts) {
      // El camino del archivo (túnel, buzón) está caído; un texto corto sí sale por el proxio.
      if (payload.file) throw Object.assign(new Error('no way to send this'), { code: 'needs-direct-or-config' })
      sent.push({ to, payload, opts })
    }
  }
  const timers = { set: () => null, clear: () => {} }
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers })
  const file = { name: 'video.mp4', mime: 'video/mp4', data: new Uint8Array(2 * 1048576) }
  await assert.rejects(own.send({ text: 'mira esto', file, to: 'Teléfono', ctx: { title: 'Consola 1' } }), (e) => e.code === 'needs-direct-or-config')
  assert.equal(sent.length, 1)
  const n = sent[0].payload
  assert.equal(sent[0].opts.peerEncPub, PHONE.encPub)
  assert.equal(n.file, undefined)
  assert.match(n.text, /«video\.mp4» \(2\.0 MB\).*needs-direct-or-config/)
  assert.match(n.text, /mira esto$/)
  assert.deepEqual(n.ctx, { title: 'Consola 1' })
})

test('si el pilar ya no tiene escalón (send_failed tras el «no pude bajarlo»), al aparato le llega el aviso del archivo', async () => {
  const client = /** @type {any} */ (fakeClient())
  /** @type {any[]} */
  const listeners = []
  client.on = (/** @type {string} */ ev, /** @type {any} */ f) => { if (ev === 'error') listeners.push(f) }
  const own = ownMessages({ client, myPub: ME, acta: () => acta, catchUp: async () => false, timers: { set: () => ({}), clear: () => {} } })
  const r = await own.send({ text: 'mira', file: { name: 'v.mp4', mime: 'video/mp4', data: new Uint8Array(2 * 1048576) }, to: 'Teléfono' })
  assert.equal(client.sent.length, 1)
  for (const f of listeners) f({ type: 'transport_step_failed', id: r.id, to: PHONE.pub, step: 'tunnel', code: 'mailbox-fetch-failed', remote: true })
  assert.equal(client.sent.length, 1, 'un escalón que falla no avisa al usuario: el pilar sigue por el siguiente')
  for (const f of listeners) f({ type: 'send_failed', id: r.id, to: PHONE.pub, code: 'needs-direct-or-config' })
  await new Promise((res) => setTimeout(res, 10))
  assert.equal(client.sent.length, 2)
  assert.match(client.sent[1].payload.text, /No te llegó «v\.mp4» \(2\.0 MB\).*needs-direct-or-config/)
  assert.match(client.sent[1].payload.text, /mira/)
  assert.deepEqual(own.pending(), [{ id: client.sent[1].payload.mid, pub: PHONE.pub }], 'el original ya no se espera; el aviso sí')
})
