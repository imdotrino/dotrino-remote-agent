# Un agente con perfil propio: él es la bóveda de su perfil

> Decidido por el dueño el 2026-12-07: *«no se debe depender del vault»*, y *«el método es el
> mismo, solo cambia quién es el vault»*. Estado: **diseño, sin implementar**.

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

El perfil propio se hace con **el núcleo de la bóveda** (`startVault` de `lib/src/core/vault.js`),
no con un atajo:

- **Maestra sellada con la contraseña del perfil.** Solo se abre para emparejar o cambiar el acta.
  Admitir ya exige estar delante del terminal (teclear el código), así que pedir la contraseña no
  frena nada.
- **Llave de comunicación** del núcleo para servir desatendido, como en vaultd.
- **La llave del agente** entra al acta en la génesis, junto a la de comunicación (la bóveda ya crea
  la suya así). Es la creación del perfil, no un alta: un aparato que llega después sigue
  necesitando invitación.

`selfLink` (una llave que es a la vez raíz y firma de todo) queda reemplazado y se quita.

## Trabajo, por pieza

| Pieza | Qué |
|---|---|
| `@dotrino/vault` | Exportar la plataforma de Node (`nodePlatform`, hoy en `dotrino-vault/src/platform.js`, solo para el daemon) como `@dotrino/vault/node`, para que un agente levante el núcleo dentro de su proceso. vaultd la importa desde ahí. |
| `@dotrino/remote-agent` | `ownProfile({ dir, label, password })`: crea o abre el perfil con el núcleo, y la llave del agente entra en la génesis. `pair()` abre la invitación y devuelve la cadena; `approve(code)`. `identityFromLink` lo sirve como un enlace normal. Quitar `selfLink`. «Descubrir» en `enroll` (`discoverNearby`) para la dirección contraria. |
| `dotrino-terminal` agente | `dotrino-terminal pair` (QR + invitación + pide el código) y `--own-profile` al arrancar. |
| `dotrino-terminal` escritorio | Menú Perfil → «Crear perfil propio» y «Emparejar» (QR en la ventana, campo para el código). |
| `dotrino-terminal` PWA | El modo `self` usa el modelo viejo (papel `P ← P` de 24 h, sin acta): se rehace sobre el acta o se quita. |
| `dotrino-native` / app Dotrino | Comprobar que escanear una invitación de un agente crea un perfil nuevo en el aparato (multi-perfil) y no pisa el actual. |
| `dotrino-test` | Smoke: agente con perfil propio + otro aparato que entra por la invitación y abre una shell. |
