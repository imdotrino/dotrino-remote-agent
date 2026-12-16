# @dotrino/remote-agent

Middleware compartido del ecosistema Dotrino para **apps de agente remoto cifrado
punto a punto**. Lo consumen [`dotrino-terminal`](https://github.com/imdotrino/dotrino-terminal)
(PTY remoto) y [`dotrino-ia`](https://github.com/imdotrino/dotrino-ia) (chat con
agentes de IA), y cualquier app futura que necesite hablar con un proceso que corre
en la máquina del usuario.

Provee lo común — y **solo** eso:

- **Canal cifrado E2E por sesión** (ECDH P-256 → HKDF → AES-256-GCM, isomórfico WebCrypto).
- **Handshake anti-MITM** con `verifyChain` + anti-replay (firmado por el vault).
- **Emparejamiento SAS** del agente contra el vault (código que no viaja).
- **Revocación** con auto-borrado del enlace al ser revocada la máquina.
- **Renovación automática del cert** (`vault.renew`): el cert dura 30 días y el agente
  pide uno fresco cuando le quedan menos de 7, en el mismo tic que el refresco de
  revocados. Sin esto, una máquina que nunca dejó de ser tuya se caía sola al mes y
  había que re-emparejarla a mano. El cert nuevo se verifica antes de guardarlo (misma
  maestra, misma sub-clave, más vida); si la bóveda está apagada, el siguiente tic
  reintenta, con días de margen. Un cert **ya vencido** no se renueva: ahí sí toca
  re-emparejar.
- **Wiring de proxy + identity** (`identify` firmado, transporte por `proxy.dotrino.com`).
- **El TURN y el buzón del perfil** (`src/transport.js`): el agente los saca del cajón `transport`
  de su bóveda con la llave de cifrado de su enlace, y `identityFromLink(link).transport` da lo mismo
  a un cliente Node. Lo recibe todo aparato de la cuenta (identity ≥ 0.144.0); sin TURN ni buzón
  configurados va por directo y por el proxio en partes (25 MB en vivo, 8 MB en la cola).
- **El túnel** (`src/ephemeral.js`, `@dotrino/remote-agent/ephemeral`): con `TUNNEL_PROVIDER`
  (`cloudflare` o `ngrok`, el que va primero; ngrok necesita `NGROK_AUTHTOKEN`) en el cajón
  `transport`, el agente levanta un servidor HTTP local, lo saca por un túnel y lo da como
  `transport.tunnel()`. Subir pide un token de un solo objeto; bajar es abierto (va cifrado, el nombre
  es aleatorio y caduca a las 24 h). `cloudflared` se baja una vez, versión fija y comprobada por su
  hash; `ngrok` tiene que estar en el PATH. Se quitó en 0.61.0 por fallar en silencio (reemplazaba al
  bucket) y volvió en 0.62.0 como un escalón más (desde 0.63.0, si al final no le llega, el aparato recibe el aviso de «no te llegó»). Desde 0.64.0 un envío nunca espera a que el túnel abra (se abre por debajo y ese envío sube de escalón, `tunnel-not-ready`), un 429 del proveedor se respeta una hora en toda la máquina (`~/.dotrino/tunnel-limits.json`) y un archivo que nunca se acusó también avisa: el pilar (proxy-client ≥ 0.75.0) lo prueba antes
  del bucket, y si no sube, o quien recibe no lo puede bajar, sigue por el bucket y después por el
  proxio en partes, avisando con `transport_step_failed`.
- **Autodescubrimiento** de agentes por label (`listVaultDevices` + filtro).
- **Auditoría** (`sessions.log` JSONL).

- **Mensajes grandes**: la sesión saluda al pilar en las dos puntas (`helloTo`), y con
  `@dotrino/proxy-client` ≥ 0.49.0 en las dos lo que no cabe en un mensaje del camino sale en
  partes y llega entero y en orden. La app manda objetos enteros y no trocea nada. Con una punta
  más vieja (las apps nativas, todavía) va entero, como antes (0.34.0).

**No sabe nada de PTY ni de IA.** Cada app define sus payloads de dominio
(terminal pasa `{type:'cmd',...}`, ia pasa `{type:'msg',...}`) y su renderer.

## Entry points (subpath exports)

| Import | Entorno | Qué da |
|---|---|---|
| `@dotrino/remote-agent` | isomórfico | `e2e` (`makeEphemeral`/`deriveKey`/`seal`/`open`) + constantes de protocolo |
| `@dotrino/remote-agent/agent` | Node | `startRemoteAgent(opts)` |
| `@dotrino/remote-agent/client` | navegador | `RemoteAgentClient` |
| `@dotrino/remote-agent/link` | Node | `enroll`, `enrollInteractive` (pregunta la invitación en la terminal, 0.35.0), `loadLink`, `saveLink`, `dataDir`, `parseQr`, `identityFromLink`, `clientLink`, `renewLink`, `ensureRecord` (trae y guarda el acta si el enlace no la tiene; sin ella no se puede sellar a la bóveda, 0.57.0) |
| `@dotrino/remote-agent/discover` | navegador | `listAgentsByLabel`, `probeAgents` |
| `@dotrino/remote-agent/update` | Node | `startSelfUpdate`, `vaultHooks`: el agente se actualiza solo (CONVENCIONES §15) y se reinicia cuando está libre (0.36.0; necesita `@dotrino/update`) |
| `@dotrino/remote-agent/instances` | Node | `resolveInstance`, `listInstances`, `lockInstance`, `instancesRoot` |
| `@dotrino/remote-agent/access` | Node | La clave de la máquina (opcional): `setAccessCode`, `makeGate` (freno por agente, aviso por aparato), `makeLock` (el candado de cada sesión: `unlock` → `unlocked`). Venía de Terminal (0.38.0) |
| `@dotrino/remote-agent/service` | Node | `makeService`: el agente como servicio del usuario (systemd de usuario o inicio automático del escritorio en Linux, LaunchAgent en macOS, `HKCU\…\Run` + supervisor en Windows). Sin `sudo` (0.37.0) |
| `@dotrino/remote-agent/local` | Node | `listenLocal({ dir, name, serve })` / `connectLocal(dir, { name })`: las ventanas de esta máquina hablan con su agente por un socket local (`<name>.sock`, carpeta 0700, socket 0600; en Windows una tubería con nombre aleatorio y llave). Venía de Terminal (0.40.0) |
| `@dotrino/remote-agent/far` | Node | `discoverAgents` (las máquinas de la cuenta con un agente de un tipo encendido), `connectAgent` (una sesión con una, con el acta de confianza del enlace) y `failureLog`. El agente de esta máquina hace de cliente de los otros para sus ventanas locales. Venía de Terminal (0.40.0) |

## Uso

### Agente (Node, en tu PC)

```js
import { startRemoteAgent } from '@dotrino/remote-agent/agent'

const ra = await startRemoteAgent({
  label: 'ia-agent',
  // Qué es y qué necesita del acta (`@dotrino/compat` ≥ 0.5.0). Va firmado en lo que se le pide
  // a la bóveda, y la bóveda enseña lo que falte en la fila de este aparato. `sign` lo pone el
  // pilar: sin él no se abre ninguna sesión.
  product: 'ia-agent', version: pkg.version, needs: ['store'],
  proxyUrl: 'wss://proxy.dotrino.com',   // opcional
  dir: '/home/yo/.local/share/dotrino-ia-agent', // opcional
  quiet: false,
  onSession (session) {
    // sesión cifrada con un dispositivo cliente. session.device = su pubkey.
    session.on('message', async (msg) => {
      // msg es un payload de dominio: la app define la forma
      if (msg.type === 'msg') {
        const reply = await runYourDriver(msg.text) // Claude / OpenCode / ...
        session.send({ type: 'done', text: reply })
      }
    })
    session.on('close', () => {})
  },
  onRevoked () { console.log('me revocaron') }
})
// ra.machine, ra.machineId, ra.master, ra.close()
// ra.reportIncident({ kind, about, tries }) → { id, approvers, blocked } (0.16.0): avisa a la
//   bóveda de que OTRO aparato de la cuenta hizo algo (la terminal: tres claves mal seguidas).
//   Quien aprueba lo ve y bloquea o ignora; bloqueado, no saluda a ningún agente (`code: 'blocked'`)
//   y la lista viaja con la de revocados y queda en el enlace (`link.blocked`). ra.isBlocked(pub).
// ra.checkCap(session.device, 'admin') → { ok: true, seq } | { ok: false, code } (0.23.1): ¿ese
//   aparato tiene ese permiso en el acta? Se pregunta en CADA petición contra el acta de confianza
//   del agente, nunca contra lo que diga el cliente. Si no pasa, trae el acta en el momento (con
//   freno) y vuelve a juzgar. Códigos: `no-record` (no hay acta de confianza: no se sabe),
//   `not-in-record`, `missing-cap`. ra.record() → esa acta (o null).
// ra.client → el WebSocketProxyClient ya conectado e identificado bajo esta
//   máquina. Si tu agente necesita algo más del transporte (anunciarse en un
//   canal, por ejemplo), REUSA este: abrir una segunda conexión sería un segundo
//   `identify`, una segunda identidad de transporte y una segunda cola.
```

Enrolar la máquina (una vez, con la invitación del vault — URL del QR, código compacto
o JSON, da igual: la entiende `enrollWithVault` de `@dotrino/vault`, que es el único
enrolamiento headless del ecosistema y el que esto reusa):

```js
import { enroll } from '@dotrino/remote-agent/link'
const link = await enroll({
  qr, label: 'ia-agent',
  onChallenge: ({ deviceId, code }) => console.log(`Escribe en el vault: dotrino-vault approve ${code}`)
})
// link = { device, enc, cert, iss, proxy, label, ns?, at } — `enc` es la llave de
// CIFRADO: con ella la bóveda puede sellarle secretos a este agente.
```

**Lo que puede hacer el agente lo dice la invitación, no este paquete**: no hay tipos
de agente, hay permisos (`dotrino-vault pair --scope sign,read,store,secrets:<ns>`). Un
bot que publica en las apps y lee solo su cajón de secretos se empareja con
`pair --service <ns> --scope sign`, y se enrola con `enroll({ qr, ns: '<ns>' })` (el `ns`
hace que se exija ese permiso en el cert y queda en el enlace). Sus secretos los pide
con `fetchSecrets`/`waitForSecrets` de `@dotrino/vault/service` pasando la identidad por
parámetros (`{ ns, proxyUrl: link.proxy, masterPubkey: link.iss, device, cert, enc }`).

Un agente que corre UNA vez (un bot por cron) no tiene el tic de renovación de
`startRemoteAgent`: que llame a `renewLink(link)` en cada corrida, o su cert muere a los 30 días.

### Mensajes a tus otros aparatos (`sendOwn`, 0.41.0)

El agente puede escribirle a los demás aparatos de la cuenta —el teléfono, el navegador— y
recibir lo que le contesten. Llega al **messenger** como una conversación por aparato.

```js
const agent = await startRemoteAgent({
  onOwnMessage: (m) => console.log(m.label, m.text, m.file?.name),  // { id, from, label, text, ts, file, queued }
  onOwnAck: (id, from) => console.log('recibido', id)
})
const { id, sentTo, failed } = await agent.sendOwn({
  text: 'vista previa', file: { name: 'clip.mp4', mime: 'video/mp4', data: bytes }, to: 'Teléfono'  // `to`: nombre del acta o llave; sin él, a todos
})
agent.ownDevices()   // [{ pub, label }] a quién se puede escribir
```

- **Quién es quién lo dice el acta.** Se manda a los miembros con llave de cifrado, menos el
  propio agente y los servicios (`cn`). Se acepta solo de un miembro que selló con SU llave
  del acta; un aparato recién emparejado se encuentra trayendo el acta en el momento.
- **El protocolo es el del messenger** (`DM` / `DM_ACK`), sellado con el sobre de persona a
  persona (`@dotrino/identity/e2e`) y la marca `messenger`. Por pubkey: si el aparato está
  apagado, espera en la cola del proxio (24 h, **hasta 8 MB**; más grande da
  `too-big-for-queue`).
- **Varios chats desde un aparato** (0.56.0): `sendOwn({ text, chat: { id, title } })` abre en el
  messenger un hilo por `id`, con ese título, en vez de usar el del aparato. Lo que el dueño escribe
  ahí llega a `onOwnMessage` con el mismo `chat`. Lo usa el agente de WhatsApp.
- Nada se guarda en disco: lo que llega se entrega a `onOwnMessage`.


### Lo que no llegó, se pide: el CDN de la cuenta (0.55.0)

El agente guarda 7 días, en `<dir del enlace>/cdn/`, todo lo que manda sellado por pubkey (también
lo de `sendOwn`). Un aparato de la cuenta que perdió su copia (estuvo apagado más de 24 h, la cola
se la llevó una página que se cerraba, el agente se reinició a mitad de los reintentos) se la pide al
conectarse, y le llega el mismo sobre. Y el agente pide a los demás aparatos de su cuenta lo que
guarden para él. Contrato: `@dotrino/proxy-client` `docs/cdn-de-la-cuenta.md`.
### El enlace va cifrado en reposo

`saveLink` escribe `link.json` cifrado con `@dotrino/vault/atrest` (≥ 0.115.0), el mismo
cifrado de la bóveda: una clave sacada de esta máquina, así que el archivo copiado a otro
equipo no sirve. `loadLink` reescribe cifrado un enlace en claro de una versión anterior.
Si el enlace existe y no se puede abrir, **lanza** `link-unreadable`: `null` es solo «no
hay enlace». No protege contra quien ya entra a esta máquina como tu usuario.

### Sin otra bóveda: el agente es la bóveda de su perfil (`/own-profile`, 0.54.0)

Un agente no tiene por qué depender de otra bóveda. Con `createOwnProfile` corre la suya, dentro
de su carpeta (`<dir>/vault/`): es el mismo gestor de perfiles de `vaultd`
(`@dotrino/vault/node` ≥ 0.129.0, que pide también `@dotrino/store` instalado), con la maestra sellada con una contraseña. El agente entra en
su propia acta con `sign`, y su enlace queda como el de cualquier agente enrolado.

```js
import { createOwnProfile, openOwnVault, hasOwnProfile } from '@dotrino/remote-agent/own-profile'

const who = { dir, product: 'terminal-agent', version: VERSION }
if (!hasOwnProfile(dir)) await createOwnProfile({ ...who, label: 'terminal-agent', password })

// `startRemoteAgent` la abre solo si la carpeta la tiene (`remote.ownVault`); a mano:
const vault = await openOwnVault(who)           // la deja sirviendo, cerrada
const { url, invite, nearby } = await vault.pair({ password, account: 'movil', caps: ['sign', 'terminal'] })
// `account`: el nombre que el dueño le dio al perfil; es el que verá el aparato que entra
// el aparato escanea `url` (o la descubre cerca) y enseña un código de 6 cifras:
await vault.approve({ code })                   // sella el acta y vuelve a cerrar la maestra
```

`pair` pide la contraseña porque la bóveda firma con la maestra lo que contesta al aparato que
llega. La maestra se cierra al admitir, con `cancel()` o cuando caduca la invitación. Por el
socket local del agente se empareja con `serveVaultRequest(session, msg, remote.ownVault, { caps, account })`
(`vault-pair`, `vault-approve`, `vault-cancel`). Diseño:
[`docs/perfil-propio.md`](docs/perfil-propio.md). Reemplaza a `selfLink` (una cuenta de un solo
aparato, en la que no podía entrar nadie más), que se quitó.

### Dónde vive el enlace: `~/.dotrino/agent/<tipo>/<nombre>/` (el estándar)

Todo agente guarda su enlace ahí, igual que `dotrino-env` guarda el suyo en
`~/.dotrino/service/<bóveda>/<cajón>`. El **tipo** es el `label` de `startRemoteAgent`; el
**nombre** lo elige quien lo lanza (`--name`), y así pueden correr dos del mismo tipo a la
vez (uno por proyecto), cada uno como un aparato aparte del acta.

```js
import { resolveInstance, lockInstance } from '@dotrino/remote-agent/instances'
const { name, dir } = resolveInstance('ia-agent', opt('--name'))  // sin nombre: se busca
process.on('exit', lockInstance(dir))   // dos procesos con el mismo enlace = la misma llave
```

Sin nombre: si no hay ninguno enlazado es `default`; si hay uno, ese; si hay varios, se
para y dice cuáles hay (la misma regla que `dotrino-env`). La raíz común se cambia con
`DOTRINO_AGENT_HOME`.

### Como servicio del usuario (`/service`, 0.37.0)

```js
import { makeService } from '@dotrino/remote-agent/service'
const svc = makeService({
  id: 'remote-desktop-agent',              // dotrino-<id>-<perfil>.service / .desktop, com.dotrino.<id>.<perfil>
  title: 'Dotrino Remote Desktop agent',
  runPrefix: 'DotrinoRemoteDesktopAgent',  // el valor de HKCU\…\Run
  agentArgs: (name) => ['--name', name],   // cómo se corre el agente sin TTY
  linux: 'autostart'                       // o 'systemd' (por defecto)
})
svc.installService({ name, cli, dir })     // también uninstallService, serviceStatus, startService
// y en el CLI: `supervise --name <n>` → svc.superviseCommand({ name, dir, cli })
```

`linux: 'systemd'` arranca al encender (con *linger*), sin sesión gráfica: vale para un agente
que solo necesita una shell (Terminal). `linux: 'autostart'` arranca con la sesión gráfica, que
es lo que necesita un agente que mira el escritorio. Los dos casos con supervisor (Windows y
`autostart`) le ponen `DOTRINO_SUPERVISED=1` al agente, así que `/update` puede reiniciarlo.

### Un agente como CLIENTE de otro agente (Node)

Un agente Node también puede hablar con otro agente —un bot que guarda en el node de
contenido, por ejemplo— con el mismo código que usa una app: `clientLink(link)` arma el
`{ id, cert, iss, proxy }` que esperan `RemoteAgentClient` y `ContentClient`, con un `id`
que firma con la llave del aparato (`identityFromLink`).

```js
import { loadLink, clientLink } from '@dotrino/remote-agent/link'
import { ContentClient } from '@dotrino/content-client'
const cc = await ContentClient.connect({ link: clientLink(loadLink()) })
const ref = await cc.put(bytes, { encrypt: false, acl: 'public', mime: 'application/json' })
```

### Cliente (navegador, la PWA)

```js
import { RemoteAgentClient } from '@dotrino/remote-agent/client'
import { listAgentsByLabel } from '@dotrino/remote-agent/discover'

const agentes = await listAgentsByLabel(id, 'ia-agent')   // tarjetas en la UI
const chat = new RemoteAgentClient(link, { agentPubkey: agentes[0].sub })
await chat.connect()                                        // handshake E2E
chat.on('message', (payload) => render(payload))
chat.on('error', (e) => console.warn(e))
chat.send({ type: 'msg', text: 'arreglá el bug en auth.js' })

const online = await chat.ping()  // liveness sin abrir sesión
```

**Si el agente se reinicia, el cliente vuelve a saludar solo** (≥ 0.14.0). Las sesiones viven
en la memoria del agente: tras reiniciarse contesta `unknown-session` a lo que le llegue con un
`sid` viejo, el cliente abre otra sesión y avisa con `resumed`. Lo que la app tenía abierto allí
(una consola, una conversación) puede no existir ya: eso lo decide la app en ese evento. Lo que
se mande mientras tanto sale con la sesión nueva.

```js
chat.on('resumed', () => volverAEngancharme())   // p. ej. la terminal: attach, u open si ya no está
```

**Encontrar los agentes de UN tipo: pregúntaselo a ellos, no al nombre del acta.** El label
del acta lo pone el dueño al emparejar («TerminalLocal»), así que filtrar por él no encuentra
nada. El pong de cada agente dice qué es (el `label` con que arrancó `startRemoteAgent`):

```js
import { listAgentsByLabel, probeAgents } from '@dotrino/remote-agent/discover'
const miembros = await listAgentsByLabel(id)                    // todos, sin filtrar
const vivos = await probeAgents(proxyClient, miembros.map((m) => m.sub))
const terminales = miembros.filter((m) => vivos.get(m.sub)?.kind === 'terminal-agent')
```

Un agente apagado no contesta y no sale: sin preguntarle no se sabe qué es. El pong con
`kind` existe desde 0.11.0; uno más viejo contesta con `kind: null`.

### `link` (la PWA lo obtiene del vault)

Ver `dotrino-terminal/src/vault.js` (`getLink` / `getSelfLink`) como referencia: es
el enlace del dispositivo (cert `P ← maestra`, `iss`, `proxy`), que se pasa al
`RemoteAgentClient`. La terminal ya lo resuelve; cada app puede copiar ese patrón o
extraerlo luego a este paquete.

## Seguridad

**Permiso por producto (0.38.0).** `needs: ['desktop']` (o `terminal`) no solo se declara a la bóveda: se exige a quien saluda. Sin él, `ra.error` con `reason: 'missing-cap'` y `caps` con lo que falta; si se lo quitan con la sesión abierta, se le cierra. Un `ra.data` solo cambia por dónde se contesta (y renueva la sesión) si su sobre abre con la llave de la sesión; un saludo con la firma mal no despierta a la bóveda; los avisos de bloqueo van con freno (auditoría del 2026-11-16).

- **Autorización = el ACTA, en las dos puntas** (0.24.0). El papel (`cert`) prueba quién
  lo emitió —una selladora del acta— pero no caduca, así que el de un aparato quitado sigue
  bien firmado. Lo que decide es `canGreet(acta, pub)` (`src/membership.js`): el acta
  vigente lo nombra y le da `sign`.
  - El **agente** lo exige a quien saluda, y **cierra la sesión abierta** de quien sale del
    acta en cuanto se entera (el aviso `vault.admin.event` de la bóveda trae el acta, que
    solo se adopta si encadena), con `ra.error` `unauthorized` / `not-in-record` o `revoked`.
  - El **cliente** lo exige a la máquina: quien firma el ack tiene que ser la pedida
    (`wrong-agent`), y seguir en el acta (`not-in-record`). El acta se pide en cada saludo.
  - El acta que devuelve `listVaultDevices` es una **comprobada** (identity ≥ 0.126.2 en el
    navegador; `identityFromLink` en Node), nunca la que llegó por la red.
- **Emparejamiento con código SAS** que no viaja (anti aprobación a ciegas / vault impostor).
- **Anti-replay** en el handshake (`ts` ±5 min).
- **Auto-borrado** del `link.json` al recibir un `revoke` firmado por la maestra.
- **Auditoría** local de cada sesión abierta.
- El relay de transporte (`proxy.dotrino.com`) **solo ve bytes cifrados**.

## Por dónde viaja: el camino más directo (0.15.0+)

El saludo sale por el proxio, dirigido a la pubkey del agente. En cuanto el agente contesta,
las dos puntas se hablan **por token**, y el pilar sube solo a un canal WebRTC: en la misma
red los datos de la sesión no salen a internet. Si el canal no sale, sigue por el proxio.

- **La escalera de transporte va completa (desde 0.51.0).** `@dotrino/remote-agent` trae
  `@dotrino/webrtc` en sus `optionalDependencies` (WebRTC en Node) y enciende `bluetooth` y `lan`
  en sus clientes: el agente que lo usa no tiene que declarar nada. Antes se dejaba al agente, y el
  de la terminal nunca lo declaró: la terminal y la tablet en la misma red se hablaban por internet.
- **Quién puede negociar un canal directo:** en el agente, solo un token con sesión abierta;
  en el cliente, solo el token que contestó su saludo.
- Si el agente se reinicia, su token muere: el mensaje sale por su pubkey, el agente
  contesta `unknown-session` y el cliente vuelve a saludar.

## Dependencias

- `@dotrino/identity` (capabilities: `verifyChain`, `signWithDevice`, `verifyDeviceSig`,
  `pubkeyId`, `makeDeviceKey`, `verifyDelegation`, `makePairingCode`)
- `@dotrino/proxy-client` (`WebSocketProxyClient`)
- `@dotrino/vault` (`enrollWithVault`: el enrolamiento headless del ecosistema; `parseInvite`)
- `ws` (shim de `WebSocket` en Node, lado agente)

## Licencia

MIT.
