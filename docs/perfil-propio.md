# Un agente con perfil propio: él es la bóveda de su perfil

> Decidido por el dueño el 2026-12-07: *«no se debe depender del vault»*, y *«el método es el
> mismo, solo cambia quién es el vault»*. Estado: **hecho en Node** (vault 0.129.0, remote-agent
> 0.54.0, terminal-agent 0.67.0). Falta la app de escritorio, la PWA y comprobar el lado del
> teléfono (tabla de abajo).

## Qué cambia

Hoy un agente (terminal, ia, escritorio remoto…) solo sirve a distancia si se empareja con una
bóveda externa: el daemon `dotrino-vault`, la app del teléfono o la pestaña. Con `selfLink`
tiene perfil propio, pero es una cuenta de un solo aparato: nadie más entra en su acta, así que
`canGreet` no deja pasar a nadie.

Con este cambio, **el agente puede ser la bóveda de su propio perfil**. Es el patrón de siempre
(«el aparato cumple el rol cuando no hay pieza dedicada»), y la bóveda dedicada pasa a ser un
upgrade.

## El flujo (el de siempre, con los papeles cambiados)

1. En el terminal: «Emparejar». El agente abre la invitación (`c…`), pinta el QR en la TUI y la
   anuncia por red local y Bluetooth mientras la ventana está abierta (`pairing-protocol.md` §1.6).
2. En el teléfono: escanear el QR o «Descubrir cerca». El teléfono entra **en el perfil del
   terminal** (un perfil más en el aparato) y enseña su código de 6 dígitos.
3. En el terminal: se teclea el código. El agente sella el acta nueva y le da el papel.

No hay protocolo nuevo: es `vault.enroll` → `vault.enroll.challenge` → `vault.enrolled` de
`@dotrino/vault` (`lib/src/enroll.js`). Siguen valiendo todas las reglas: sin invitación no hay
alta, el código no viaja (solo su compromiso), la invitación sale de quien admite, dos respuestas
a la misma invitación son un incidente (§1.7), y por internet la invitación solo va copiada o en
el QR.

## Llaves separadas (la maestra tiene dos trabajos)

El perfil propio se hace con **el gestor de perfiles de `vaultd`** (`startVaultManager` de
`@dotrino/vault/node`, que levanta el núcleo con la plataforma de Node), no con un atajo:

- **Maestra sellada con la contraseña del perfil.** Solo se abre para emparejar o cambiar el acta.
  Se abre al abrir la invitación (la bóveda firma con ella lo que contesta al aparato que llega) y
  se cierra al admitir, al cancelar o al caducar la invitación. Admitir ya exige estar delante del
  terminal (teclear el código), así que pedir la contraseña no frena nada.
- **Llave de comunicación** del núcleo para servir desatendido, como en vaultd.
- **La llave del agente** entra al acta al crear el perfil, con `sign`, por la misma puerta que
  cualquier aparato (invitación + código), con las dos puntas en el mismo proceso. Así no hay un
  camino aparte para la génesis. Un aparato que llega después sigue necesitando invitación.

`selfLink` (una llave que es a la vez raíz y firma de todo) queda reemplazado y se quita.

## Trabajo, por pieza

| Pieza | Qué | Estado |
|---|---|---|
| `@dotrino/vault` | `@dotrino/vault/node` exporta el gestor de perfiles (`startVaultManager`, `openProfiles`, `takeLock`), y `@dotrino/vault/terminal-qr` el QR de terminal. vaultd los reexporta. | hecho, 0.129.0 |
| `@dotrino/remote-agent` | `/own-profile`: `createOwnProfile`, `openOwnVault` (`pair`, `approve`, `cancel`), `hasOwnProfile` y `serveVaultRequest` (el emparejamiento por el socket local). `startRemoteAgent` abre la bóveda si la carpeta la tiene (`remote.ownVault`). `selfLink` quitado. | hecho, 0.54.0 |
| `dotrino-terminal` agente | `dotrino-terminal link --own` crea el perfil; `dotrino-terminal pair` enseña el QR y pide el código. Su socket local pasa `vault-*` a `serveVaultRequest`. | hecho, 0.67.0 |
| `dotrino-terminal` escritorio | Menú Perfil → «Crear perfil propio» y «Emparejar» (QR en la ventana, campo para el código). | pendiente |
| `dotrino-terminal` PWA | El modo `self` usa el modelo viejo (papel `P ← P` de 24 h, sin acta): se rehace sobre el acta o se quita. | pendiente |
| `dotrino-native` / app Dotrino | Comprobar que escanear una invitación de un agente crea un perfil nuevo en el aparato (multi-perfil) y no pisa el actual. | pendiente de probar |
| `dotrino-remote-agent` «Descubrir» | `discoverNearby` en `enroll`, para la dirección contraria. | pendiente |
| `dotrino-test` | Smoke con dos contenedores. Hoy lo cubre `test/own-profile.test.js` de remote-agent contra el proxio local. | pendiente |
