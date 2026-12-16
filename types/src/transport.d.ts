/**
 * La opción `transport` de `@dotrino/proxy-client` para un agente enrolado a una bóveda.
 * Un enlace propio (sin bóveda) no tiene perfil del que sacarlo: devuelve `null` y se dice.
 * @param {AgentLink} link
 * @param {{ requestDrawer?: typeof requestDrawer, openDrawer?: (sealed: any, opts: any) => Promise<Record<string, string>>, ephemeral?: typeof ephemeralServer, log?: (m: string) => void }} [deps]
 *   solo para las pruebas: la bóveda de mentira. En producción, los del pilar.
 * @returns {{ ice: () => Promise<any>, mailbox: () => Promise<any>, tunnel: () => Promise<any> } | null}
 */
export function linkTransport(link: AgentLink, deps?: {
    requestDrawer?: typeof requestDrawer;
    openDrawer?: (sealed: any, opts: any) => Promise<Record<string, string>>;
    ephemeral?: typeof ephemeralServer;
    log?: (m: string) => void;
}): {
    ice: () => Promise<any>;
    mailbox: () => Promise<any>;
    tunnel: () => Promise<any>;
} | null;
export type AgentLink = import("./link.js").AgentLink;
import { requestDrawer } from '@dotrino/identity/vault/remote.js';
import { ephemeralServer } from './ephemeral.js';
