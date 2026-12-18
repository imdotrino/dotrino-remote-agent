/**
 * @typedef {{ name: string, mime: string, data: Uint8Array, w?: number, h?: number }} SentFile
 * @typedef {{ put: (mid: string, file: SentFile) => void, get: (mid: string) => SentFile | null }} SentFileStore
 */
/**
 * @param {string} dir la carpeta del agente (la de su `atrest.salt`); los archivos van en `<dir>/sent`
 * @param {{ keepMs?: number, keepBytes?: number, now?: () => number }} [opts]
 * @returns {SentFileStore}
 */
export function sentFileStore(dir: string, { keepMs, keepBytes, now }?: {
    keepMs?: number;
    keepBytes?: number;
    now?: () => number;
}): SentFileStore;
export const SENT_KEEP_MS: number;
export const SENT_KEEP_BYTES: number;
export type SentFile = {
    name: string;
    mime: string;
    data: Uint8Array;
    w?: number;
    h?: number;
};
export type SentFileStore = {
    put: (mid: string, file: SentFile) => void;
    get: (mid: string) => SentFile | null;
};
