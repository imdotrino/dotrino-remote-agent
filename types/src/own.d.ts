/**
 * El aviso que recibe un aparato cuando su archivo no salió: qué archivo, cuánto pesa y por qué
 * (el `code` del pilar, que se puede buscar). Lleva el texto que acompañaba al archivo.
 * @param {string} text @param {OwnFile} file @param {Error & { code?: string }} e
 */
export function failureNotice(text: string, file: OwnFile, e: Error & {
    code?: string;
}): string;
/**
 * Los aparatos a los que se les puede escribir: miembros con llave de cifrado, que no son yo
 * ni un servicio. Lo que no tiene `encPub` no puede abrir nada, así que no se cuenta.
 * @param {{ members?: Member[] } | null} acta
 * @param {string} myPub
 * @returns {Member[]}
 */
export function ownRecipients(acta: {
    members?: Member[];
} | null, myPub: string): Member[];
/**
 * Lo que llega, ya abierto: un DM válido o null. El archivo viaja como bytes; lo que no tenga
 * la forma se descarta entero (un pie de foto sin la foto no es el mensaje).
 * @param {any} p
 * @returns {{ mid: string, text: string, ts: number, file: OwnFile | null, re: string | null, chat: OwnChat | null } | null}
 */
export function validDm(p: any): {
    mid: string;
    text: string;
    ts: number;
    file: OwnFile | null;
    re: string | null;
    chat: OwnChat | null;
} | null;
/**
 * El chat de un mensaje: su id (hasta 64 caracteres visibles, sin espacios) y su título.
 * @param {unknown} raw @returns {OwnChat | null}
 */
export function readChat(raw: unknown): OwnChat | null;
/**
 * De dónde viene lo que se manda, para enseñarlo encima de la burbuja. Un título vacío no es un
 * contexto: se lanza, no se manda un `ctx` que el messenger pintaría en blanco.
 * @param {unknown} ctx @returns {OwnContext | null}
 */
export function validCtx(ctx: unknown): OwnContext | null;
/**
 * Engancha los mensajes entre aparatos a un agente ya conectado.
 *
 * @param {object} args
 * @param {any} args.client               el `WebSocketProxyClient` del agente, ya con `sealing` puesto
 * @param {string} args.myPub             la llave de este aparato
 * @param {() => ({ members?: Member[] } | null)} args.acta   el acta de confianza del agente
 * @param {() => Promise<boolean>} args.catchUp  trae el acta ya; true si avanzó (un aparato recién emparejado)
 * @param {(pub: string) => boolean} [args.isBlocked]
 * @param {(m: OwnMessage) => void} [args.onMessage]
 * @param {(id: string, from: string) => void} [args.onAck]
 * @param {(line: string) => void} [args.warn]
 * @param {import('./sent-files.js').SentFileStore | null} [args.sentFiles]  lo mandado, para darlo a quien lo pida (`FILE_ASK`)
 * @param {{ set: (f: () => void, ms: number) => any, clear: (t: any) => void }} [args.timers]  solo para las pruebas
 */
export function ownMessages({ client, myPub, acta, catchUp, isBlocked, onMessage, onAck, warn, sentFiles, timers }: {
    client: any;
    myPub: string;
    acta: () => ({
        members?: Member[];
    } | null);
    catchUp: () => Promise<boolean>;
    isBlocked?: ((pub: string) => boolean) | undefined;
    onMessage?: ((m: OwnMessage) => void) | undefined;
    onAck?: ((id: string, from: string) => void) | undefined;
    warn?: ((line: string) => void) | undefined;
    sentFiles?: import("./sent-files.js").SentFileStore | null | undefined;
    timers?: {
        set: (f: () => void, ms: number) => any;
        clear: (t: any) => void;
    } | undefined;
}): {
    handle: (from: string | null, payload: any, meta: any) => Promise<boolean>;
    send: ({ text, file, to, ctx, chat, mid }: {
        text?: string;
        file?: OwnFile | null;
        to?: string | null;
        ctx?: OwnContext | null;
        chat?: OwnChat | null;
        mid?: string | null;
    }) => Promise<{
        id: string;
        sentTo: Array<{
            pub: string;
            label: string | null;
        }>;
        failed: Array<{
            pub: string;
            label: string | null;
            code: string;
            error: string;
        }>;
    }>;
    devices: () => {
        pub: string;
        label: string | null;
    }[];
    pending: () => {
        id: string;
        pub: string;
    }[];
    close: () => void;
    isOwnToken: (token: string) => boolean;
};
/** La marca del sobre: la del messenger, que es quien enseña estos mensajes. */
export const OWN_APP: "messenger";
export const DM: "DM";
/** Un aparato pide el archivo de un mensaje que no tiene (`{ type, id }`), y la respuesta (`{ type, id, file }`). */
export const FILE_ASK: "FILE_ASK";
export const FILE_GIVE: "FILE_GIVE";
export const DM_ACK: "DM_ACK";
/**
 * HASTA QUE EL APARATO DIGA «RECIBIDO» (dueño, 2026-12-06: la tablet recibió un video y el
 * siguiente se quedó a medias). Que el mensaje salga no quiere decir que llegue: el proxio lo
 * entrega en vivo y ya no lo guarda, y si el teléfono muere a mitad (Android lo mató por memoria
 * con las partes en RAM) se pierde para siempre. Por eso lo que no se acusa se manda otra vez, por
 * pubkey: si el aparato está apagado espera en la cola del proxio. El otro lado descarta el
 * repetido por su `mid` y lo acusa igual.
 *
 * LA ESPERA ES LA DE VERDAD, no la optimista (0.43.1). Por el proxio la tablet recibía a unos
 * 80 KB/s (un video de 2 MB tardó 26 s), y con 30 s + 5 s/MB el reintento saltaba cuando el
 * original todavía iba llegando: tres videos a la vez subieron 158 MB al proxio, cada reintento
 * hacía más lento al anterior y el siguiente reintento llegaba antes. Ahora se cuenta a 20 s por MB
 * (≈50 KB/s) y con TODO lo que sigue sin acusar para ese aparato, que comparte el mismo camino. Se
 * duplica en cada intento.
 */
export const ACK_WAIT_MS: 60000;
export const ACK_WAIT_PER_MB_MS: 20000;
export const ACK_TRIES: 5;
export type Member = {
    pub: string;
    encPub?: string;
    label?: string;
    cn?: string;
    caps?: string[];
    vault?: string;
};
export type OwnFile = {
    name: string;
    mime: string;
    data: Uint8Array;
    w?: number;
    h?: number;
};
export type OwnMessage = {
    id: string;
    from: string;
    label: string | null;
    text: string;
    ts: number;
    file: OwnFile | null;
    queued: boolean;
    re: string | null;
    chat: OwnChat | null;
};
export type OwnContext = {
    title: string;
};
export type OwnChat = {
    id: string;
    title: string;
};
