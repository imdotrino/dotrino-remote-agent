/**
 * ¿Esta carpeta de agente tiene perfil propio?
 * @param {string} dir
 */
export function hasOwnProfile(dir: string): boolean;
/**
 * CREA EL PERFIL PROPIO: la bóveda, su contraseña y el enlace del agente, que entra en el acta
 * con `sign`. Devuelve el enlace, ya guardado en `<dir>/link.json`.
 *
 * Se para si la carpeta ya tiene enlace o bóveda: no pisa una identidad que existe.
 *
 * @param {OwnVaultOpts & { label: string, password: string }} o
 * @returns {Promise<AgentLink>}
 */
export function createOwnProfile({ dir, label, password, ...opts }: OwnVaultOpts & {
    label: string;
    password: string;
}): Promise<AgentLink>;
/**
 * @typedef {object} OwnVault
 * @property {string} profileId
 * @property {string} master                 la pública de la maestra (el `iss` del enlace)
 * @property {(o: { password: string, account: string, caps?: string[] }) => Promise<{ invite: string, url: string, expiresInMs: number, nearby: boolean }>} pair
 *   abre la maestra y una invitación (anunciada también en la red local y por Bluetooth). Una
 *   nueva sustituye a la anterior. La maestra se cierra al admitir, al cancelar o al caducar.
 *   `account`: con qué nombre ve la cuenta el aparato que entra (el que el dueño le dio al
 *   perfil). Obligatorio: sin él la app enseñaba uno de relleno, y uno inventado aquí sería igual.
 * @property {(o: { code: string }) => Promise<{ deviceId: string | null }>} approve
 *   admite al aparato que enseña ese código: sella el acta y cierra la maestra
 * @property {() => Promise<void>} cancel    cierra la invitación y la maestra
 * @property {() => boolean} pairing         si hay una invitación abierta
 * @property {() => void} close
 */
/**
 * ABRE LA BÓVEDA DEL PERFIL PROPIO y la deja sirviendo, cerrada. La corre el proceso del agente
 * mientras vive: el enlace del agente (y el de cualquier aparato que entre) la tiene por bóveda.
 *
 * Emparejar necesita la maestra ABIERTA desde la invitación, no solo al admitir: la bóveda
 * firma con ella lo que contesta al aparato que llega. Por eso la contraseña se pide en `pair`,
 * y la ventana abierta es la de la invitación (cinco minutos como mucho).
 *
 * @param {OwnVaultOpts} o
 * @returns {Promise<OwnVault>}
 */
export function openOwnVault(o: OwnVaultOpts): Promise<OwnVault>;
/**
 * EL EMPAREJAMIENTO POR EL SOCKET LOCAL (`local.js`), igual en todo agente: una ventana o una orden
 * de ESTA máquina admite otro aparato en el perfil propio.
 *   cliente → agente: { type:'vault-pair', password } · { type:'vault-approve', code } ·
 *                     { type:'vault-cancel' }
 *   agente → cliente: { type:'vault-invite', invite, url, expiresInMs, nearby } ·
 *                     { type:'vault-approved', deviceId } · { type:'vault-cancelled' } · { type:'fail', code, message }
 * Va SOLO por el socket local, nunca en una sesión de otro aparato, y abrir la invitación pide la
 * contraseña del perfil. Los permisos con que entra el aparato los pone el agente (`caps`), no
 * quien pide.
 *
 * @param {{ send: (p: object) => unknown }} session
 * @param {any} msg
 * @param {OwnVault | null} vault
 * @param {{ caps: string[], account: string }} o  `account`: el nombre del perfil, con el que el aparato verá la cuenta
 * @returns {boolean}  si el mensaje era de esto
 */
export function serveVaultRequest(session: {
    send: (p: object) => unknown;
}, msg: any, vault: OwnVault | null, { caps, account }: {
    caps: string[];
    account: string;
}): boolean;
/** @typedef {import('./link.js').AgentLink} AgentLink */
/** La carpeta de la bóveda, dentro de la del agente. */
export const OWN_VAULT_DIR: "vault";
declare namespace _default {
    export { OWN_VAULT_DIR };
    export { hasOwnProfile };
    export { createOwnProfile };
    export { openOwnVault };
    export { serveVaultRequest };
}
export default _default;
export type OwnVaultOpts = {
    /**
     * la carpeta del agente
     */
    dir: string;
    /**
     * quién corre la bóveda (`terminal-agent`…): se anuncia con eso
     */
    product: string;
    /**
     * su versión
     */
    version: string;
    proxyUrl?: string | undefined;
    log?: ((...a: any[]) => void) | undefined;
};
export type OwnVault = {
    profileId: string;
    /**
     * la pública de la maestra (el `iss` del enlace)
     */
    master: string;
    /**
     *   abre la maestra y una invitación (anunciada también en la red local y por Bluetooth). Una
     *   nueva sustituye a la anterior. La maestra se cierra al admitir, al cancelar o al caducar.
     *   `account`: con qué nombre ve la cuenta el aparato que entra (el que el dueño le dio al
     *   perfil). Obligatorio: sin él la app enseñaba uno de relleno, y uno inventado aquí sería igual.
     */
    pair: (o: {
        password: string;
        account: string;
        caps?: string[];
    }) => Promise<{
        invite: string;
        url: string;
        expiresInMs: number;
        nearby: boolean;
    }>;
    /**
     *   admite al aparato que enseña ese código: sella el acta y cierra la maestra
     */
    approve: (o: {
        code: string;
    }) => Promise<{
        deviceId: string | null;
    }>;
    /**
     * cierra la invitación y la maestra
     */
    cancel: () => Promise<void>;
    /**
     * si hay una invitación abierta
     */
    pairing: () => boolean;
    close: () => void;
};
export type AgentLink = import("./link.js").AgentLink;
