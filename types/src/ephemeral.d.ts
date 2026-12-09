/**
 * ¿Pide el perfil servidor propio? Devuelve la config, `null` si no lo pide, o lanza si está a medias.
 * @param {Record<string, string>} vars
 * @returns {{ provider: 'cloudflare' | 'ngrok', ngrokToken: string | null } | null}
 */
export function tunnelConfig(vars: Record<string, string>): {
    provider: "cloudflare" | "ngrok";
    ngrokToken: string | null;
} | null;
/**
 * @typedef {object} EphemeralOptions
 * @property {'cloudflare' | 'ngrok'} provider
 * @property {string | null} [ngrokToken]
 * @property {string} [dir]       dónde se guardan los objetos (por defecto ~/.dotrino/ephemeral/<pid>)
 * @property {string} [binDir]    dónde se deja cloudflared (por defecto ~/.dotrino/bin)
 * @property {number} [ttlMs]
 * @property {number} [maxBytes]
 * @property {(msg: string) => void} [log]
 * @property {(port: number) => Promise<{ url: string, close: () => void }>} [openTunnel]  solo para las pruebas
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
 * @param {'cloudflare' | 'ngrok'} provider
 * @param {number} port
 * @param {{ ngrokToken?: string | null, binDir?: string, log?: (m: string) => void, healthBody?: string }} opts
 *   `healthBody`: lo que contesta el /health del servidor local; la URL vale solo si devuelve eso.
 * @returns {Promise<{ url: string, close: () => void }>}
 */
export function openTunnel(provider: "cloudflare" | "ngrok", port: number, { ngrokToken, binDir, log, healthBody }?: {
    ngrokToken?: string | null;
    binDir?: string;
    log?: (m: string) => void;
    healthBody?: string;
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
export namespace TUNNEL_URL_RE {
    let cloudflare: RegExp;
    let ngrok: RegExp;
}
export type EphemeralOptions = {
    provider: "cloudflare" | "ngrok";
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
    openTunnel?: ((port: number) => Promise<{
        url: string;
        close: () => void;
    }>) | undefined;
};
