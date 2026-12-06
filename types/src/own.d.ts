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
 * @returns {{ mid: string, text: string, ts: number, file: OwnFile | null } | null}
 */
export function validDm(p: any): {
    mid: string;
    text: string;
    ts: number;
    file: OwnFile | null;
} | null;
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
 * @param {{ set: (f: () => void, ms: number) => any, clear: (t: any) => void }} [args.timers]  solo para las pruebas
 */
export function ownMessages({ client, myPub, acta, catchUp, isBlocked, onMessage, onAck, warn, timers }: {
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
    timers?: {
        set: (f: () => void, ms: number) => any;
        clear: (t: any) => void;
    } | undefined;
}): {
    handle: (from: string | null, payload: any, meta: any) => Promise<boolean>;
    send: ({ text, file, to }: {
        text?: string;
        file?: OwnFile | null;
        to?: string | null;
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
export const DM_ACK: "DM_ACK";
/**
 * HASTA QUE EL APARATO DIGA «RECIBIDO» (dueño, 2026-12-06: la tablet recibió un video y el
 * siguiente se quedó a medias). Que el mensaje salga no quiere decir que llegue: el proxio lo
 * entrega en vivo y ya no lo guarda, y si el teléfono muere a mitad (Android lo mató por memoria
 * con las partes en RAM) se pierde para siempre. Por eso lo que no se acusa se manda otra vez, por
 * pubkey: si el aparato está apagado espera en la cola del proxio. El otro lado descarta el
 * repetido por su `mid` y lo acusa igual.
 *
 * La espera crece con el tamaño (un archivo grande tarda en llegar) y se duplica en cada intento.
 */
export const ACK_WAIT_MS: 30000;
export const ACK_WAIT_PER_MB_MS: 5000;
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
};
