/**
 * EL SERVIDOR EFÍMERO DEL AGENTE (dueño, 2026-12-07; `dotrino-content/docs/DISENO.md` §17).
 *
 * Lo grande se PIDE al que lo envía. Un agente de PC (el terminal, la bóveda, cualquiera que use
 * este paquete) con `TUNNEL_PROVIDER` en el cajón `transport` de su perfil levanta él solo un
 * servidor HTTP local y lo saca a internet por un túnel, sin abrir puertos ni pedirle nada al
 * usuario. Es el «buzón» del pilar (`transport.mailbox()` de `@dotrino/proxy-client`) servido desde
 * la propia máquina en vez de un bucket:
 *
 *   - `put`: URL local con un token HMAC de un solo objeto. SUBIR ES AUTENTICADO: el túnel deja
 *     llegar a cualquiera hasta aquí, y sin el token de ESE objeto no se sube nada.
 *   - `get`: URL del túnel. BAJAR ES ABIERTO: lo que hay va cifrado con la llave del aviso (que
 *     viaja sellado), caduca solo y su nombre es aleatorio (dueño: «como están cifrados y se borran
 *     y las urls no son estáticas no me preocuparía»).
 *
 * El servidor borra lo caducado él solo; nadie más borra.
 *
 * Túneles: `cloudflare` (Quick Tunnel: gratis, sin cuenta; el binario `cloudflared` se baja una
 * vez, versión fija y comprobada por su hash; siempre disponible) y `ngrok` (si el cajón tiene
 * `NGROK_AUTHTOKEN`; el binario `ngrok` en el PATH). `TUNNEL_PROVIDER` dice cuál va PRIMERO; si
 * no abre, se prueba el siguiente, y solo falla cuando fallan todos (dueño, 2026-12-15: el plan
 * gratis de ngrok se acabó y el terminal se quedó sin archivos grandes, con Cloudflare al lado).
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import dns from 'node:dns'

export const TUNNEL_PROVIDERS = /** @type {const} */ (['cloudflare', 'ngrok'])
export const EPHEMERAL_TTL_MS = 24 * 3600 * 1000
export const EPHEMERAL_MAX_BYTES = 512 * 1024 * 1024
const TUNNEL_WAIT_MS = 45_000
/** Lo que tarda en publicarse el nombre de un túnel rápido de Cloudflare: medido en ~50-60 s (2026-12-09). */
const TUNNEL_DNS_WAIT_MS = 120_000
/** Ya publicado el nombre, lo que se espera a que /health conteste desde aquí. */
const TUNNEL_HEALTH_WAIT_MS = 90_000
/** La espera de `warm` tras el primer fallo del túnel; se dobla con cada fallo hasta el tope. */
const TUNNEL_RETRY_MS = 60_000
const TUNNEL_RETRY_MAX_MS = 30 * 60_000
/** Antes de un envío se comprueba el túnel, salvo que se haya hecho hace menos de esto. */
const HEALTH_RECHECK_MS = 60_000
/**
 * UN 429 SE RESPETA (dueño, 2026-12-16: «que se eviten los 429»). Si el proveedor dice que se le
 * piden demasiados túneles, no se le vuelve a pedir en este rato, en ningún proceso de esta máquina
 * (se apunta en `~/.dotrino/tunnel-limits.json`, que lee también el agente que arranca después).
 */
export const TUNNEL_RATE_LIMIT_MS = 60 * 60_000

/** @param {string} url @param {string} body */
async function defaultCheck (url, body) {
  try {
    const r = await fetch(`${url.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(8000) })
    return r.ok && (await r.text()) === body
  } catch (_) { return false }
}

/**
 * CLOUDFLARED, VERSIÓN FIJA. Es un binario de un tercero: se baja de su release y se comprueba
 * contra el hash que Cloudflare publica para esa versión. Subir de versión es cambiar esto.
 */
const CLOUDFLARED = {
  version: '2026.12.0',
  base: 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/',
  /** @type {Record<string, { file: string, sha256: string, tgz?: boolean }>} */
  assets: {
    'linux-x64': { file: 'cloudflared-linux-amd64', sha256: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef' },
    'linux-arm64': { file: 'cloudflared-linux-arm64', sha256: '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373' },
    'darwin-x64': { file: 'cloudflared-darwin-amd64.tgz', sha256: '09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7', tgz: true },
    'darwin-arm64': { file: 'cloudflared-darwin-arm64.tgz', sha256: '898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60', tgz: true },
    'win32-x64': { file: 'cloudflared-windows-amd64.exe', sha256: 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba' }
  }
}

/** @param {string} msg @param {string} code */
const fail = (msg, code) => Object.assign(new Error(msg), { code })

/** ¿Este fallo es el proveedor diciendo «demasiadas peticiones»? @param {unknown} e */
export const isRateLimited = (e) => /** @type {any} */ (e)?.code === 'tunnel-rate-limited' || /\b429\b|too many requests|rate.?limit/i.test(String(/** @type {any} */ (e)?.message || ''))

/** @param {string} file @returns {Record<string, number>} proveedor → hasta cuándo no se le pide */
function readLimits (file) {
  try { const o = JSON.parse(fs.readFileSync(file, 'utf8')); return o && typeof o === 'object' ? o : {} } catch (_) { return {} }
}
/** @param {string} file @param {string} provider @param {number} until */
function writeLimit (file, provider, until) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ ...readLimits(file), [provider]: until }))
  } catch (_) { /* sin disco, el límite vale para este proceso (`limited`) */ }
}

/**
 * ¿Pide el perfil servidor propio? Devuelve la config, `null` si no lo pide, o lanza si está a medias.
 * @param {Record<string, string>} vars
 * `providers`: el de `TUNNEL_PROVIDER` primero y después los demás que se pueden usar (ngrok, solo
 * con su token).
 * @returns {{ providers: Provider[], ngrokToken: string | null } | null}
 */
export function tunnelConfig (vars) {
  const first = String(vars?.TUNNEL_PROVIDER || '').trim()
  if (!first) return null
  if (!TUNNEL_PROVIDERS.includes(/** @type {any} */ (first))) throw fail(`transport: TUNNEL_PROVIDER must be cloudflare or ngrok, not "${first}"`, 'transport-unknown-provider')
  const ngrokToken = String(vars.NGROK_AUTHTOKEN || '').trim() || null
  if (first === 'ngrok' && !ngrokToken) throw fail('transport: TUNNEL_PROVIDER=ngrok needs NGROK_AUTHTOKEN', 'transport-incomplete')
  const usable = TUNNEL_PROVIDERS.filter((p) => p !== 'ngrok' || ngrokToken)
  const providers = /** @type {Provider[]} */ ([first, ...usable.filter((p) => p !== first)])
  return { providers, ngrokToken }
}

/** @typedef {'cloudflare' | 'ngrok'} Provider */

/** Las URLs públicas que imprime cada túnel al arrancar. */
export const TUNNEL_URL_RE = {
  // `api.trycloudflare.com` es a quien cloudflared PIDE el túnel, y lo escribe en su salida
  // (sobre todo si falla): no es la URL del túnel.
  cloudflare: /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/,
  ngrok: /"url":"(https:\/\/[^"]+)"/
}

/**
 * @typedef {object} EphemeralOptions
 * @property {Provider[]} providers  en orden: si uno no abre, el siguiente
 * @property {string | null} [ngrokToken]
 * @property {string} [dir]       dónde se guardan los objetos (por defecto ~/.dotrino/ephemeral/<pid>)
 * @property {string} [binDir]    dónde se deja cloudflared (por defecto ~/.dotrino/bin)
 * @property {number} [ttlMs]
 * @property {number} [maxBytes]
 * @property {(msg: string) => void} [log]
 * @property {(port: number, provider: Provider) => Promise<{ url: string, close: () => void }>} [openTunnel]  solo para las pruebas
 * @property {() => number} [now]  solo para las pruebas
 * @property {(url: string, body: string) => Promise<boolean>} [check]  solo para las pruebas
 * @property {string} [limitsFile]  dónde se apuntan los 429 (por defecto ~/.dotrino/tunnel-limits.json)
 */

/**
 * El servidor efímero, perezoso: no arranca nada hasta el primer `mailbox()`.
 * @param {EphemeralOptions} opts
 */
export function ephemeralServer (opts) {
  const ttlMs = opts.ttlMs ?? EPHEMERAL_TTL_MS
  const maxBytes = opts.maxBytes ?? EPHEMERAL_MAX_BYTES
  const log = opts.log || (() => {})
  const now = opts.now || Date.now
  const dir = opts.dir || path.join(os.homedir(), '.dotrino', 'ephemeral', String(process.pid))
  const secret = crypto.randomBytes(32)
  // Lo que contesta /health: así se sabe que la URL del túnel llega a ESTE servidor y no a
  // cualquiera que conteste 200 (api.trycloudflare.com/health lo hace).
  const healthBody = crypto.randomBytes(12).toString('hex')
  /** @type {Map<string, number>} id → caduca */
  const objects = new Map()
  /** @typedef {{ server: http.Server, port: number, tunnel: { url: string, close: () => void } }} Live */
  /** @type {Live | null} */
  let live = null
  /** @type {Promise<Live> | null} */
  let starting = null
  /** @type {NodeJS.Timeout | null} */
  let gcTimer = null
  const limitsFile = opts.limitsFile || path.join(os.homedir(), '.dotrino', 'tunnel-limits.json')
  /** Los 429 de este proceso, por si no se pudo escribir el archivo. @type {Record<string, number>} */
  const limited = {}
  /** Hasta cuándo no se le pide un túnel a `prov` (0 si se puede). @param {string} prov */
  const limitedUntil = (prov) => Math.max(limited[prov] || 0, Number(readLimits(limitsFile)[prov]) || 0)

  const tokenFor = (/** @type {string} */ id) => crypto.createHmac('sha256', secret).update(id).digest('hex')
  const okToken = (/** @type {string} */ id, /** @type {string} */ t) => {
    const want = Buffer.from(tokenFor(id))
    const got = Buffer.from(String(t || ''))
    return got.length === want.length && crypto.timingSafeEqual(got, want)
  }
  const fileOf = (/** @type {string} */ id) => path.join(dir, id)

  function gc () {
    const now = Date.now()
    for (const [id, exp] of objects) {
      if (exp <= now) { objects.delete(id); fs.rm(fileOf(id), { force: true }, () => {}) }
    }
  }

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  function handle (req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    const u = new URL(req.url || '/', 'http://x')
    const m = /^\/(u|f)\/([a-f0-9]{32})$/.exec(u.pathname)
    if (req.method === 'OPTIONS') { res.setHeader('Access-Control-Allow-Methods', 'GET'); res.writeHead(204).end(); return }
    if (u.pathname === '/health' && req.method === 'GET') { res.writeHead(200).end(healthBody); return }
    if (!m) { res.writeHead(404).end(); return }
    const [, kind, id] = m
    if (kind === 'u' && req.method === 'PUT') {
      if (!okToken(id, u.searchParams.get('t') || '')) { res.writeHead(403).end(); return }
      if (objects.has(id)) { res.writeHead(409).end(); return }
      const len = Number(req.headers['content-length'] || 0)
      if (len > maxBytes) { res.writeHead(413).end(); return }
      const tmp = fileOf(id) + '.part'
      const out = fs.createWriteStream(tmp, { mode: 0o600 })
      let n = 0
      req.on('data', (c) => { n += c.length; if (n > maxBytes) { req.destroy(); out.destroy(); fs.rm(tmp, { force: true }, () => {}) } })
      req.pipe(out)
      out.on('finish', () => {
        if (n > maxBytes) return
        fs.rename(tmp, fileOf(id), (e) => {
          if (e) { res.writeHead(500).end(); return }
          objects.set(id, Date.now() + ttlMs)
          res.writeHead(201).end()
        })
      })
      out.on('error', () => { if (!res.headersSent) res.writeHead(500).end() })
      return
    }
    if (kind === 'f' && req.method === 'GET') {
      const exp = objects.get(id)
      if (!exp || exp <= Date.now()) { res.writeHead(404).end(); return }
      const st = fs.statSync(fileOf(id), { throwIfNoEntry: false })
      if (!st) { res.writeHead(404).end(); return }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(st.size), 'cache-control': 'no-store' })
      fs.createReadStream(fileOf(id)).pipe(res)
      return
    }
    res.writeHead(405).end()
  }

  /** @returns {Promise<Live>} */
  async function start () {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const server = http.createServer(handle)
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(null)) })
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port
    // Si el túnel se cae ya abierto, se olvida: el próximo envío abre otro (y prueba en orden).
    const onExit = () => { if (live?.server === server) { server.close(); live = null } }
    const open = opts.openTunnel || ((/** @type {number} */ p, /** @type {Provider} */ prov) => openTunnel(prov, p, { ngrokToken: opts.ngrokToken, binDir: opts.binDir, log, healthBody, onExit }))
    let tunnel = null
    let used = null
    const errors = []
    for (const prov of opts.providers) {
      const until = limitedUntil(prov)
      if (until > now()) {
        errors.push(`${prov}: said 429 (too many tunnels); not asked again until ${new Date(until).toISOString()}`)
        continue
      }
      try {
        tunnel = await open(port, prov)
        used = prov
        break
      } catch (e) {
        const msg = /** @type {Error} */ (e)?.message || String(e)
        errors.push(`${prov}: ${msg}`)
        if (isRateLimited(e)) {
          limited[prov] = now() + TUNNEL_RATE_LIMIT_MS
          writeLimit(limitsFile, prov, limited[prov])
        }
        log(`[ephemeral] ${prov} did not open, ${opts.providers.indexOf(prov) < opts.providers.length - 1 ? 'trying the next one' : 'no more tunnels'}: ${msg}`)
      }
    }
    if (!tunnel) {
      server.close()
      throw fail(`tunnel: every tunnel failed (${errors.join(' | ')})`, 'tunnel-failed')
    }
    log(`[ephemeral] serving through ${used}: ${tunnel.url}`)
    gcTimer = setInterval(gc, 10 * 60 * 1000)
    gcTimer.unref?.()
    return { server, port, tunnel }
  }

  // TRAS UN FALLO SE ESPERA antes de volver a abrir el túnel: 1 min, y el doble cada vez hasta
  // 30 min. Se llama con cada `ice()`, y sin esto el agente pedía un túnel nuevo cientos de veces
  // por hora: Cloudflare contesta 429 a eso (2026-12-15). Un envío tampoco se salta la espera.
  let failures = 0
  let retryAt = 0

  /** Lo comprobado hace menos de esto no se vuelve a preguntar. */
  let checkedAt = 0
  /** ¿La URL pública del túnel sigue llegando a ESTE servidor? @param {Live} l */
  async function reaches (l) {
    if (now() - checkedAt < HEALTH_RECHECK_MS) return true
    const ok = await (opts.check || defaultCheck)(l.tunnel.url, healthBody)
    if (ok) checkedAt = now()
    return ok
  }

  /** @returns {Promise<Live>} */
  async function ensure () {
    if (live) return live
    if (!starting) {
      starting = start()
        .then((l) => { live = l; failures = 0; retryAt = 0; checkedAt = now(); return l })
        .catch((e) => { failures++; retryAt = now() + Math.min(TUNNEL_RETRY_MAX_MS, TUNNEL_RETRY_MS * 2 ** (failures - 1)); throw e })
        .finally(() => { starting = null })
    }
    return starting
  }

  return {
    /** El buzón para `@dotrino/proxy-client`: una URL para subir (local, con token) y otra para bajar (el túnel). */
    async mailbox () {
      // Si el arranque anticipado (`warm`) falló, este envío lo intenta otra vez en vez de
      // heredar ese fallo.
      // ANTES DE DAR LA URL, ¿SIGUE LLEGANDO AQUÍ? Un túnel abierto puede dejar de llegar sin
      // caerse (ngrok contestaba 403 al acabarse su plan). Se pregunta a /health por la URL
      // pública, como al abrirlo; si no contesta lo esperado, se cierra y se abre otro.
      if (live && !(await reaches(live))) {
        log(`[ephemeral] ${live.tunnel.url} no longer reaches this machine: opening another tunnel`)
        live.tunnel.close(); live.server.close(); live = null
      }
      // UN ENVÍO NUNCA ESPERA A QUE ABRA (dueño, 2026-12-16: «que se garantice el salto en falla»):
      // abrir uno rápido de Cloudflare tarda hasta ~4 min, y antes el envío se quedaba ahí, y al
      // fallar pedía otro en el acto (dos túneles por envío: de ahí los 429). Si no está abierto,
      // se pide por debajo (respetando la espera y los 429) y este envío va por el siguiente escalón.
      if (!live) {
        if (!starting && now() >= retryAt) ensure().catch((e) => log(`[ephemeral] the tunnel did not open: ${e?.message || e}`))
        throw fail(starting ? 'tunnel: still opening; this one goes by the next step' : `tunnel: not open (waiting until ${new Date(retryAt).toISOString()} after a failure)`, 'tunnel-not-ready')
      }
      const l = live
      const id = crypto.randomBytes(16).toString('hex')
      return {
        put: `http://127.0.0.1:${l.port}/u/${id}?t=${tokenFor(id)}`,
        get: `${l.tunnel.url.replace(/\/+$/, '')}/f/${id}`,
        expires: Date.now() + ttlMs
      }
    },
    /**
     * Arranca el túnel ya, sin esperar al primer `mailbox()`. Si falla se dice en el log, y el
     * siguiente `mailbox()` lo vuelve a intentar (y ese sí devuelve el error a quien envía).
     */
    warm () {
      if (!live && !starting && now() < retryAt) return
      ensure().catch((e) => log(`[ephemeral] the tunnel did not open: ${e?.message || e}`))
    },
    /** La URL pública, si ya arrancó. */
    url: () => live?.tunnel.url || null,
    close () {
      if (gcTimer) clearInterval(gcTimer)
      if (live) { live.tunnel.close(); live.server.close(); live = null }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

/**
 * Levanta el túnel hacia `port` y espera a que su URL conteste.
 * @param {Provider} provider
 * @param {number} port
 * @param {{ ngrokToken?: string | null, binDir?: string, log?: (m: string) => void, healthBody?: string, onExit?: () => void }} opts
 *   `healthBody`: lo que contesta el /health del servidor local; la URL vale solo si devuelve eso.
 *   `onExit`: el túnel se cayó después de abrir.
 * @returns {Promise<{ url: string, close: () => void }>}
 */
export async function openTunnel (provider, port, { ngrokToken, binDir, log = () => {}, healthBody, onExit } = {}) {
  const local = `http://127.0.0.1:${port}`
  const [cmd, args] = provider === 'cloudflare'
    ? [await ensureCloudflared(binDir, log), ['tunnel', '--no-autoupdate', '--url', local]]
    : ['ngrok', ['http', local, '--authtoken', String(ngrokToken), '--log', 'stdout', '--log-format', 'json']]
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const close = () => { try { child.kill() } catch (_) {} }
  process.once('exit', close)
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { close(); reject(fail(`tunnel: ${provider} gave no public URL in ${TUNNEL_WAIT_MS / 1000} s`, 'tunnel-failed')) }, TUNNEL_WAIT_MS)
    let buf = ''
    const onData = (/** @type {Buffer} */ d) => {
      buf = (buf + d.toString()).slice(-8192)
      // EL 429 SE DICE COMO 429, en el acto: es lo que hace que no se vuelva a pedir en un rato.
      // cloudflared lo escribe como `429 Too Many Requests`; ngrok, como ERR_NGROK_725 (se acabó lo
      // del plan) o un 429.
      if (/\b429\b|Too Many Requests|ERR_NGROK_725/i.test(buf)) {
        clearTimeout(timer); close()
        reject(fail(`tunnel: ${provider} said too many requests (429): ${buf.trim().split('\n').slice(-1)[0].slice(0, 200)}`, 'tunnel-rate-limited'))
        return
      }
      const m = TUNNEL_URL_RE[provider].exec(buf)
      if (m) { clearTimeout(timer); resolve(m[1] || m[0]) }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', (e) => { clearTimeout(timer); reject(fail(`tunnel: could not start ${cmd}: ${e.message}`, 'tunnel-failed')) })
    child.once('exit', (code) => { clearTimeout(timer); reject(fail(`tunnel: ${provider} exited (${code}): ${buf.trim().split('\n').slice(-2).join(' · ')}`, 'tunnel-failed')) })
  })
  // UN QUICK TUNNEL TARDA en contestar después de dar su URL: su nombre se publica en el DNS
  // ~50-60 s después. Preguntar antes al resolvedor de la máquina lo envenena: guarda el «no
  // existe» 60 s (TTL negativo de trycloudflare.com), y lo mismo el router para el resto de la
  // red. Por eso primero se pregunta a los servidores AUTORITATIVOS de la zona, que no dejan
  // nada en caché, y solo con el nombre ya publicado se comprueba /health.
  if (provider === 'cloudflare') {
    try {
      await waitPublished(new URL(url).hostname, 'trycloudflare.com', Date.now() + TUNNEL_DNS_WAIT_MS)
    } catch (e) {
      close()
      throw e
    }
  }
  const end = Date.now() + TUNNEL_HEALTH_WAIT_MS
  let last = 'no answer'
  for (;;) {
    try {
      const r = await fetch(`${url}/health`)
      if (r.ok && (healthBody === undefined || (await r.text()) === healthBody)) break
      last = `HTTP ${r.status}`
    } catch (e) { last = /** @type {any} */ (e)?.cause?.code || /** @type {any} */ (e)?.message || String(e) }
    if (Date.now() > end) { close(); throw fail(`tunnel: ${url} does not reach this machine's server (last try: ${last})`, 'tunnel-failed') }
    await new Promise((r) => setTimeout(r, 1500))
  }
  child.removeAllListeners('exit')
  child.once('exit', (code) => { log(`[ephemeral] the ${provider} tunnel exited (${code})`); onExit?.() })
  return { url: /** @type {string} */ (url), close }
}

/**
 * Espera a que `host` tenga dirección en los servidores autoritativos de `zone`.
 * @param {string} host @param {string} zone @param {number} deadline
 * @param {{ resolver?: { resolveNs: (z: string) => Promise<string[]>, lookup: (h: string) => Promise<string>, resolveAt: (servers: string[], h: string) => Promise<string[]> }, stepMs?: number }} [opts]
 */
export async function waitPublished (host, zone, deadline, opts = {}) {
  const r = opts.resolver || {
    resolveNs: (/** @type {string} */ z) => dns.promises.resolveNs(z),
    lookup: async (/** @type {string} */ h) => (await dns.promises.lookup(h, { family: 4 })).address,
    resolveAt: async (/** @type {string[]} */ servers, /** @type {string} */ h) => {
      const res = new dns.promises.Resolver({ timeout: 3000, tries: 1 })
      res.setServers(servers)
      return res.resolve4(h)
    }
  }
  const ns = await Promise.all((await r.resolveNs(zone)).map((n) => r.lookup(n)))
  for (;;) {
    try {
      if ((await r.resolveAt(ns, host)).length) return
    } catch (e) {
      const code = /** @type {any} */ (e)?.code
      // Que no exista TODAVÍA es lo que se espera; cualquier otra cosa (no se llega a esos
      // servidores) es un fallo que se dice.
      if (code !== 'ENOTFOUND' && code !== 'ENODATA') throw fail(`tunnel: cannot ask ${zone}'s name servers for ${host}: ${code || /** @type {any} */ (e)?.message}`, 'tunnel-failed')
    }
    if (Date.now() > deadline) throw fail(`tunnel: ${host} was not published in ${Math.round(TUNNEL_DNS_WAIT_MS / 1000)} s`, 'tunnel-failed')
    await new Promise((res) => setTimeout(res, opts.stepMs ?? 2000))
  }
}

/**
 * El binario de cloudflared, bajado una vez y comprobado contra su hash.
 * @param {string} [binDir]
 * @param {(m: string) => void} [log]
 */
async function ensureCloudflared (binDir = path.join(os.homedir(), '.dotrino', 'bin'), log = () => {}) {
  const key = `${process.platform}-${process.arch}`
  const a = CLOUDFLARED.assets[key]
  if (!a) throw fail(`tunnel: no cloudflared for ${key}`, 'tunnel-failed')
  const exe = path.join(binDir, `cloudflared-${CLOUDFLARED.version}${process.platform === 'win32' ? '.exe' : ''}`)
  if (fs.existsSync(exe)) return exe
  fs.mkdirSync(binDir, { recursive: true })
  log(`[ephemeral] downloading cloudflared ${CLOUDFLARED.version}`)
  const res = await fetch(CLOUDFLARED.base + a.file)
  if (!res.ok) throw fail(`tunnel: could not download cloudflared (${res.status})`, 'tunnel-failed')
  const bytes = Buffer.from(await res.arrayBuffer())
  const got = crypto.createHash('sha256').update(bytes).digest('hex')
  if (got !== a.sha256) throw fail(`tunnel: cloudflared ${CLOUDFLARED.version} does not match its hash`, 'tunnel-failed')
  const tmp = exe + '.part'
  if (a.tgz) {
    const work = fs.mkdtempSync(path.join(binDir, 'cf-'))
    fs.writeFileSync(path.join(work, a.file), bytes)
    const { execFileSync } = await import('node:child_process')
    execFileSync('tar', ['xzf', path.join(work, a.file), '-C', work])
    fs.renameSync(path.join(work, 'cloudflared'), tmp)
    fs.rmSync(work, { recursive: true, force: true })
  } else {
    fs.writeFileSync(tmp, bytes)
  }
  fs.chmodSync(tmp, 0o755)
  fs.renameSync(tmp, exe)
  return exe
}
