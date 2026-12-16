/**
 * EL TRANSPORTE DEL PERFIL EN NODE (`dotrino-proxy-client/docs/transporte-del-perfil.md`).
 *
 * El TURN y el buzón son del perfil: van en el cajón `transport` de su bóveda, envuelto a todos
 * los aparatos de la cuenta. En el navegador lo abre el iframe de identidad; aquí lo
 * abre el agente con la llave de cifrado de SU enlace (`link.enc`), que es la que el acta tiene
 * apuntada. Las llaves del cajón se quedan en este proceso: al cliente del transporte solo le
 * salen credenciales TURN cortas (`ice`) y URLs firmadas del buzón (`mailbox`), igual que en el
 * navegador (`identity.transport`).
 *
 * Si la bóveda no da el cajón, esto falla con `no-transport-permission`. El pilar lo toma como
 * «sin TURN ni buzón»: sigue por directo y por el proxio en partes (25 MB en vivo, 8 MB en la cola).
 *
 * El buzón es el bucket del perfil (`MAILBOX_*`). EL TÚNEL (ephemeral.js) es aparte: con
 * `TUNNEL_PROVIDER` en el cajón, `tunnel()` da las mismas dos URLs servidas por un servidor de esta
 * máquina detrás de Cloudflare o ngrok. El pilar (proxy-client ≥ 0.75.0) prueba el túnel primero,
 * después el bucket y después el proxio en partes: un túnel que falla ya no deja el envío sin camino
 * (dueño, 2026-12-15: «solamente si al fallar subiera de escalón y no fallara silenciosamente»).
 */
import { ephemeralServer, tunnelConfig } from './ephemeral.js'
import { requestDrawer } from '@dotrino/identity/vault/remote.js'
import { DEFAULT_PROXY } from '../protocol.js'
import { pubkeyId } from '@dotrino/identity/capabilities'

/** @typedef {import('./link.js').AgentLink} AgentLink */

/** Lo que dura abierto el cajón en memoria antes de volver a pedirlo (lo mismo que el iframe). */
const DRAWER_CACHE_MS = 5 * 60 * 1000

/**
 * La opción `transport` de `@dotrino/proxy-client` para un agente enrolado a una bóveda.
 * Un enlace propio (sin bóveda) no tiene perfil del que sacarlo: devuelve `null` y se dice.
 * @param {AgentLink} link
 * @param {{ requestDrawer?: typeof requestDrawer, openDrawer?: (sealed: any, opts: any) => Promise<Record<string, string>>, ephemeral?: typeof ephemeralServer, log?: (m: string) => void }} [deps]
 *   solo para las pruebas: la bóveda de mentira. En producción, los del pilar.
 * @returns {{ ice: () => Promise<any>, mailbox: () => Promise<any>, tunnel: () => Promise<any> } | null}
 */
export function linkTransport (link, deps = {}) {
  const askDrawer = deps.requestDrawer || requestDrawer
  if (!link?.cert || !link?.iss) return null
  const iss = /** @type {string} */ (link.iss)
  /** @type {{ vars: Record<string, string>, at: number } | null} */
  let cache = null
  /** @type {Promise<Record<string, string>> | null} */
  let pending = null
  /** @type {{ key: string, server: ReturnType<typeof ephemeralServer> } | null} */
  let own = null

  async function vars () {
    if (cache && Date.now() - cache.at < DRAWER_CACHE_MS) return cache.vars
    if (pending) return pending
    pending = (async () => {
      if (!link.enc?.privateJwk) throw Object.assign(new Error('this machine has no encryption key in its link (link.enc): enroll it again to use the profile transport'), { code: 'no-enc-key' })
      // El acta de confianza del enlace, si la hay: con ella se comprueba que la respuesta la firmó
      // una selladora de ESTE perfil y no una vieja (`knownSeq`).
      const trusted = link.actaTrusted === true && link.acta ? link.acta : null
      let got
      try {
        got = await askDrawer({ master: iss, proxy: link.proxy || DEFAULT_PROXY, device: link.device, cert: link.cert, acta: trusted, ns: 'transport' })
      } catch (e) {
        const msg = String(/** @type {any} */ (e)?.message || e)
        if (/unauthorized/.test(msg)) throw Object.assign(new Error(`the vault did not give this machine the transport drawer: it serves it to every device of the account from vaultd 0.202.0 (${msg})`), { code: 'no-transport-permission' })
        throw e
      }
      const [vaultDrawer, { openWrap }, { importEncPrivate }, { sealersOf }] = await Promise.all([
        deps.openDrawer ? { openDrawer: deps.openDrawer } : import('@dotrino/vault/drawer'), import('@dotrino/identity/content'),
        import('@dotrino/proxy-client'), import('@dotrino/identity/acta')
      ])
      const myEncPrivateKey = await importEncPrivate(/** @type {any} */ (link.enc).privateJwk)
      const opened = await vaultDrawer.openDrawer(got.sealed, {
        openWrap: (/** @type {any} */ wrap) => openWrap({ wrap, myEncPrivateKey }),
        acta: got.acta, masterPubkey: iss, sealers: trusted ? sealersOf(trusted) : null, ns: 'transport'
      })
      cache = { vars: opened, at: Date.now() }
      return opened
    })()
    try { return await pending } finally { pending = null }
  }

  /**
   * El servidor efímero de la configuración `v`, o null si el perfil no tiene túnel. Uno por
   * configuración: si el perfil cambia de túnel, se cierra el viejo.
   * @param {Record<string, string>} v
   */
  function ownServer (v) {
    const tun = tunnelConfig(v)
    if (!tun) {
      own?.server.close()
      own = null
      return null
    }
    const key = `${tun.providers.join(',')}:${tun.ngrokToken || ''}`
    if (own?.key !== key) {
      own?.server.close()
      own = { key, server: (deps.ephemeral || ephemeralServer)({ ...tun, log: deps.log || ((m) => console.log(m)) }) }
    }
    return own.server
  }

  return {
    async ice () {
      const v = await vars()
      // EL TÚNEL SE ABRE AL LEER LA CONFIGURACIÓN, no con el primer archivo: uno rápido de
      // Cloudflare tarda ~1,5 min en publicarse (2026-12-09), y eso se lo comería el que envía.
      // `ice()` es lo primero que se pide al arrancar y al cambiar el cajón. Una config de túnel
      // mal puesta no tumba el TURN: se dice en el log, y el envío la verá en `tunnel()`.
      try { ownServer(v)?.warm() } catch (e) { (deps.log || console.log)(`[ephemeral] ${/** @type {any} */ (e)?.message || e}`) }
      const { iceServersFrom } = await import('@dotrino/proxy-client')
      return iceServersFrom(v, { who: await pubkeyId(link.device.publickey) })
    },
    /** Las URLs del túnel; `no-tunnel` si el perfil no lo pide (el pilar pasa al bucket). */
    async tunnel () {
      const server = ownServer(await vars())
      if (!server) throw Object.assign(new Error('transport: there is no tunnel in this profile'), { code: 'no-tunnel' })
      return server.mailbox()
    },
    async mailbox () {
      const v = await vars()
      const { mailboxUrlsFrom } = await import('@dotrino/proxy-client')
      return mailboxUrlsFrom(v)
    }
  }
}
