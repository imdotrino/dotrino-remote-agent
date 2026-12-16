/**
 * Recorta UNA vez el archivo del descriptor `fd` si pasa de `maxBytes`.
 * @param {number} fd
 * @param {{ maxBytes?: number, keepBytes?: number }} [o]
 * @returns {{ trimmed: false } | { trimmed: true, from: number, to: number }}
 */
export function trimLogFd(fd: number, { maxBytes, keepBytes }?: {
    maxBytes?: number;
    keepBytes?: number;
}): {
    trimmed: false;
} | {
    trimmed: true;
    from: number;
    to: number;
};
/**
 * Recorta la salida del proceso (fd 1, y el 2 si es otro archivo) ahora y cada `everyMs`. El
 * temporizador no retiene el proceso. Un fallo al recortar se dice y no para al agente: el
 * registro es para leerlo, no para funcionar.
 * @param {{ maxBytes?: number, keepBytes?: number, everyMs?: number, fds?: number[], warn?: (m: string) => void }} [o]
 * @returns {() => void} para el temporizador
 */
export function capOwnLog({ maxBytes, keepBytes, everyMs, fds, warn }?: {
    maxBytes?: number;
    keepBytes?: number;
    everyMs?: number;
    fds?: number[];
    warn?: (m: string) => void;
}): () => void;
export const LOG_MAX_BYTES: number;
export const LOG_KEEP_BYTES: number;
export const LOG_CHECK_MS: number;
