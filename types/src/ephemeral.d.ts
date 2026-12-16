/**
 * ¿Pide el perfil servidor propio? Devuelve la config, `null` si no lo pide, o lanza si está a medias.
 * @param {Record<string, string>} vars
 * `providers`: el de `TUNNEL_PROVIDER` primero y después los demás que se pueden usar (ngrok, solo
 * con su token).
 * @returns {{ providers: Provider[], ngrokToken: string | null } | null}
 */
export function tunnelConfig(vars: Record<string, string>): {
    providers: Provider[];
    ngrokToken: string | null;
} | null;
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
export function ephemeralServer(opts: EphemeralOptions): {
    /** El buzón para `@dotrino/proxy-client`: una URL para subir (local, con token) y otra para bajar (el túnel). */
    mailbox(): Promise<{
        put: string;
        get: string;
        expires: number;
    }>;
    /**
     * Arranca el túnel ya, sin esperar al primer `mailbox()`. Si falla se dice en el log, y el
     * siguiente `mailbox()` lo vuelve a intentar (y ese sí devuelve el error a quien envía).
     */
    warm(): void;
    /** La URL pública, si ya arrancó. */
    url: () => string | null;
    close(): void;
};
/**
 * Levanta el túnel hacia `port` y espera a que su URL conteste.
 * @param {Provider} provider
 * @param {number} port
 * @param {{ ngrokToken?: string | null, binDir?: string, log?: (m: string) => void, healthBody?: string, onExit?: () => void }} opts
 *   `healthBody`: lo que contesta el /health del servidor local; la URL vale solo si devuelve eso.
 *   `onExit`: el túnel se cayó después de abrir.
 * @returns {Promise<{ url: string, close: () => void }>}
 */
export function openTunnel(provider: Provider, port: number, { ngrokToken, binDir, log, healthBody, onExit }?: {
    ngrokToken?: string | null;
    binDir?: string;
    log?: (m: string) => void;
    healthBody?: string;
    onExit?: () => void;
}): Promise<{
    url: string;
    close: () => void;
}>;
/**
 * Espera a que `host` tenga dirección en los servidores autoritativos de `zone`.
 * @param {string} host @param {string} zone @param {number} deadline
 * @param {{ resolver?: { resolveNs: (z: string) => Promise<string[]>, lookup: (h: string) => Promise<string>, resolveAt: (servers: string[], h: string) => Promise<string[]> }, stepMs?: number }} [opts]
 */
export function waitPublished(host: string, zone: string, deadline: number, opts?: {
    resolver?: {
        resolveNs: (z: string) => Promise<string[]>;
        lookup: (h: string) => Promise<string>;
        resolveAt: (servers: string[], h: string) => Promise<string[]>;
    };
    stepMs?: number;
}): Promise<void>;
export const TUNNEL_PROVIDERS: readonly ["cloudflare", "ngrok"];
export const EPHEMERAL_TTL_MS: number;
export const EPHEMERAL_MAX_BYTES: number;
/**
 * UN 429 SE RESPETA (dueño, 2026-12-16: «que se eviten los 429»). Si el proveedor dice que se le
 * piden demasiados túneles, no se le vuelve a pedir en este rato, en ningún proceso de esta máquina
 * (se apunta en `~/.dotrino/tunnel-limits.json`, que lee también el agente que arranca después).
 */
export const TUNNEL_RATE_LIMIT_MS: number;
export function isRateLimited(e: unknown): boolean;
export namespace TUNNEL_URL_RE {
    let cloudflare: RegExp;
    let ngrok: RegExp;
}
export type EphemeralOptions = {
    /**
     * en orden: si uno no abre, el siguiente
     */
    providers: Provider[];
    ngrokToken?: string | null | undefined;
    /**
     * dónde se guardan los objetos (por defecto ~/.dotrino/ephemeral/<pid>)
     */
    dir?: string | undefined;
    /**
     * dónde se deja cloudflared (por defecto ~/.dotrino/bin)
     */
    binDir?: string | undefined;
    ttlMs?: number | undefined;
    maxBytes?: number | undefined;
    log?: ((msg: string) => void) | undefined;
    /**
     * solo para las pruebas
     */
    openTunnel?: ((port: number, provider: Provider) => Promise<{
        url: string;
        close: () => void;
    }>) | undefined;
    /**
     * solo para las pruebas
     */
    now?: (() => number) | undefined;
    /**
     * solo para las pruebas
     */
    check?: ((url: string, body: string) => Promise<boolean>) | undefined;
    /**
     * dónde se apuntan los 429 (por defecto ~/.dotrino/tunnel-limits.json)
     */
    limitsFile?: string | undefined;
};
export type Provider = "cloudflare" | "ngrok";
