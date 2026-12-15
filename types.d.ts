// Tipos de los subpaths de pilares que usa este paquete y que se publican en JS sin .d.ts.
// Solo lo que se usa aquí, con la forma que documenta cada pilar en su JSDoc. Si un pilar
// empieza a publicar sus tipos, la entrada de aquí se borra. Las formas propias de este
// paquete (las que salen en sus tipos publicados) viven en `src/shapes.d.ts`.

declare module '@dotrino/identity/acta' {
  export function canAdopt (o: { candidate: import('./src/shapes.js').DotrinoActa, current: import('./src/shapes.js').DotrinoActa | null }): Promise<{ adopt: boolean, reason: string }>
  export function verifyActa (o: { acta: unknown, expectedProfileId?: string | null }): Promise<{ ok: true } | { ok: false, reason: string }>
  export function samePubkey (a: unknown, b: unknown): boolean
  export function sealersOf (acta: import('./src/shapes.js').DotrinoActa | null | undefined, renounces?: string[]): string[]
  export function memberCan (acta: import('./src/shapes.js').DotrinoActa | null | undefined, pub: string, cap: string, extraRenounces?: string[]): boolean
  export function checkVaultReply (o: { acta: unknown, cert: unknown, vault: string, sub?: string, scope?: string | null, justSealed?: boolean }):
    Promise<{ ok: true } | { ok: false, reason: string }>
  export function verifySealerChain (chain: unknown[], o?: { expectedProfileId?: string | null }):
    Promise<{ ok: true, profileId: string, seq: number, sealers: string[] } | { ok: false, reason: string }>
  export function genesisActa (o: { pub: string, encPub?: string | null, sealPub?: string | null, label?: string, chainUrl?: string | null, now?: number }): import('./src/shapes.js').DotrinoActa
  export function sealActa (o: { acta: import('./src/shapes.js').DotrinoActa, privateKey?: CryptoKey, privateJwk?: JsonWebKey }): Promise<import('./src/shapes.js').DotrinoActa>
}

declare module '@dotrino/identity/capabilities' {
  export function verifyChain (o: {
    data: unknown, signature: string, cert: unknown, expectedScope?: string, actaSeq?: number | null,
    sealers?: string[] | null, revoked?: unknown
  }): Promise<{ ok: boolean, reason?: string, issuer?: string, device?: string }>
  export function signWithDevice (o: { privateJwk?: JsonWebKey, privateKey?: CryptoKey, publickey?: string, data: unknown, sign?: unknown }):
    Promise<{ signature: string, publickey?: string } & Record<string, unknown>>
  export function verifyDeviceSig (o: { publickey: string, data: unknown, signature: string }): Promise<boolean>
  export function pubkeyId (publicJwk: string | JsonWebKey): Promise<string>
  export function keyLabel (publicJwk: string | JsonWebKey): Promise<string>
  export function makeDeviceKey (o?: { label?: string }): Promise<{ publickey: string, privateJwk: JsonWebKey }>
  export function makeDeviceEncKey (): Promise<{ encPublickey: string, encPrivateJwk: JsonWebKey }>
}

declare module '@dotrino/identity/channel' {
  export function makeEphemeral (): Promise<{ privateKey: CryptoKey, pub: string }>
  export function deriveKey (privateKey: CryptoKey, otherPubB64: string, salt: string | Uint8Array): Promise<CryptoKey>
  export function seal (key: CryptoKey, obj: unknown): Promise<{ iv: string, ct: string }>
  /** El JSON descifrado: quien lo abre comprueba su forma. */
  export function open (key: CryptoKey, env: { iv: string, ct: string }): Promise<any>
  export const b64: { enc (bytes: ArrayBuffer | Uint8Array): string, dec (s: string): Uint8Array }
}

declare module '@dotrino/identity/vault/remote.js' {
  export function requestDevices (o: {
    master: string, to?: string | null, timeoutMs?: number, proxy: string, device: object, cert: unknown,
    acta?: unknown, sinceSeq?: number, onRevoked?: () => void
  }): Promise<{ acta?: import('./src/shapes.js').DotrinoActa } & Record<string, unknown>>
  export function requestRenew (o: { master: string, proxy: string, device: object, cert: unknown, acta?: unknown, onRevoked?: () => void }):
    Promise<{ cert: { seq?: number } & Record<string, unknown>, acta: import('./src/shapes.js').DotrinoActa }>  // el pilar ya juzgó los dos (checkVaultReply)
  export function requestDrawer (o: { master: string, proxy: string, device: object, cert: unknown, acta?: unknown, ns: string, onRevoked?: () => void, timeoutMs?: number }):
    Promise<{ sealed: unknown, acta: unknown }>  // el pilar ya comprobó quién contestó (verifyResponder)
}

declare module '@dotrino/vault/drawer' {
  export function openDrawer (sealed: any, o: { openWrap: (wrap: any) => Promise<unknown>, acta?: unknown, masterPubkey?: string | null, sealers?: unknown, ns?: string | null }): Promise<Record<string, string>>
}

declare module '@dotrino/vault/atrest' {
  export function atRestFor (dir: string, o?: { password?: string }): { encrypt (text: string): string, decrypt (text: string): string }
  export function isEncrypted (text: unknown): boolean
}

declare module '@dotrino/vault/invite' {
  export function parseInvite (text: string): { sn?: string, iss?: string, conn?: unknown } & Record<string, unknown>
  export function encodeInvite (qr: object): string
  export function inviteUrl (qr: object): string
}

// Lo que usa `src/own-profile.js` del gestor de perfiles de vaultd (`@dotrino/vault` >= 0.129.0).
declare module '@dotrino/vault/node' {
  export interface ProfileVault {
    master: string
    startPairing (o?: { scope?: string[], caps?: string[], account?: string }): Promise<{ token: string, qr: object, expiresInMs: number, nearby?: boolean }>
    stopPairing (token: string): void
    approveDevice (code: string): Promise<{ deviceId?: string } | null>
  }
  export interface VaultManager {
    add (name: string): Promise<{ id: string }>
    addDoor (id: string, spec: { kind: 'password', password: string }): Promise<unknown>
    get (id: string): ProfileVault
    list (): Array<{ id: string }>
    unlock (id: string, creds: { password: string }): Promise<unknown>
    lock (id: string): Promise<unknown>
    close (): void
  }
  export function startVaultManager (o: { root: string, product: string, version: string, proxyUrl?: string, log?: (...a: any[]) => void }): Promise<VaultManager>
  export function takeLock (dir: string): { release (): void }
}

declare module '@dotrino/vault/service' {
  export function enrollWithVault (o: {
    qr: string | object, label?: string, expectedScope?: string | null,
    onCode?: (c: { deviceId: string, code: string }) => void, approveTimeoutMs?: number
  }): Promise<{ device: { publickey: string, privateJwk: JsonWebKey }, enc: { publickey?: string, privateJwk?: JsonWebKey } & Record<string, unknown>, cert: { seq?: number } & Record<string, unknown>, iss: string, proxy: string, acta?: import('./src/shapes.js').DotrinoActa | null }>
  export type UpdateInfo = { version: string, from?: string | null }
  export interface UpdateHooks {
    mayUpdate: (u: UpdateInfo) => Promise<boolean>
    onUpdated: (u: UpdateInfo) => Promise<void>
    onNeedsRoot: (u: UpdateInfo) => Promise<void>
  }
  export function vaultUpdateHooks (o: {
    product: string, log?: (m: string) => void, dir?: string, proxyUrl?: string, masterPubkey?: string,
    device?: unknown, cert?: unknown, acta?: unknown, _ask?: unknown, _done?: unknown, _root?: unknown
  }): UpdateHooks
}

declare module '@dotrino/vault/protocol' {
  export const VAULT_PROTOCOL: number
  export const VAULT_SPEAKS: number[]
}

declare module '@dotrino/compat' {
  export function declare (o: { product: string, version: string, protocol: number, speaks?: number[], needs?: string[] }):
    { product: string, version: string, protocol: number, speaks: number[], needs?: string[] }
}
