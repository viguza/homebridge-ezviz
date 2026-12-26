/**
 * EZVIZ local (LAN) SDK client, in pure TypeScript: reads and switches the camera's local services
 * (RTSP, web, Hikvision SDK) through the camera's SDK command port (8000), with no cloud access,
 * no native library and no CPU-architecture limit.
 *
 * Ported from pyEzvizApi (https://github.com/RenierM26/pyEzvizApi, Apache License 2.0):
 * pyezvizapi/streaming/local/hcnetsdk (authentication, framing, wire_crypto, configuration) and the
 * `pyezvizapi lan rtsp` command (cli/commands/lan.py). Protocol obtained by reverse engineering;
 * hardware-validated upstream on an EZVIZ C3X only. Other models need their own checks.
 *
 * Exchange for one request (each request logs in again, like the original):
 *   socket 1: login frame (RSA-1024 public key) -> challenge (RSA-encrypted) + 64-byte password seed
 *             proof frame (HMAC-MD5 of user and SHA-256 password digest) -> session id + auth seed
 *   socket 2: control frame 0x117000 (NET_DVR_STDXMLConfig) carrying the ISAPI request -> JSON answer
 */
import crypto from 'crypto';
import net from 'net';

// ------------------------------------------------------------------ protocol constants

const HEADER_LENGTH = 16;
const LOGIN_FAMILY = 0x5a000000;
const LOGIN_HEADER_FIELD_12 = 0x00010000;
const CONTROL_FAMILY = 0x63000000;
const LOGIN_SEED_PREFIX = Buffer.from('05013d4b00000001', 'hex');
const LOGIN_SEED_SUFFIX = Buffer.from('0000000000006f00', 'hex');
const USERNAME_LENGTH = 48;
const RSA_BITS = 1024;
const RSA_BLOCK_LENGTH = 128;
const PASSWORD_SEED_LENGTH = 64;
const PRIMARY_PROOF_LENGTH = 32;
const SECONDARY_PROOF_LENGTH = 16;
const AUTH_KEY_LENGTH = 16;
const AUTH_MASK_LENGTH = 6;
const STDXML_COMMAND_ID = 0x117000;
const STDXML_EXTRA_RESERVED_SIZE = 8;
const STDXML_PREFIX_SIZE = 12;
const STDXML_FLAGS = Buffer.from([1, 0, 0, 0]);
const SERVICES_SWITCH_PATH = '/ISAPI/EZVIZ/IPC/System/servicesSwitch?format=json';
/** Largest answer accepted (the servicesSwitch answers are a few hundred bytes). */
const MAX_FRAME_BYTES = 1024 * 1024;

export const EZVIZ_LAN_DEFAULT_PORT = 8000;
export const EZVIZ_LAN_DEFAULT_USERNAME = 'admin';
const DEFAULT_TIMEOUT_MS = 10_000;

export class EzvizLanError extends Error {}
/** The camera refused the login (wrong username or verification code). */
export class EzvizLanAuthError extends EzvizLanError {}

// ------------------------------------------------------------------ frames

export interface TcpFrame {
  totalLength: number;
  field4: number;
  field8: number;
  field12: number;
  body: Buffer;
}

export function buildFrame(body: Buffer, field4 = 0, field8 = 0, field12 = 0): Buffer {
  const header = Buffer.alloc(HEADER_LENGTH);
  header.writeUInt32BE(HEADER_LENGTH + body.length, 0);
  header.writeUInt32BE(field4 >>> 0, 4);
  header.writeUInt32BE(field8 >>> 0, 8);
  header.writeUInt32BE(field12 >>> 0, 12);
  return Buffer.concat([header, body]);
}

function localIpWord(localIp: string): Buffer {
  const parts = localIp.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255) || net.isIPv4(localIp) === false) {
    throw new EzvizLanError('the local address must be an IPv4 address');
  }
  return Buffer.from(parts.reverse());
}

function loginPrefix(localIp: string): Buffer {
  return Buffer.concat([LOGIN_SEED_PREFIX, localIpWord(localIp), LOGIN_SEED_SUFFIX]);
}

function usernameField(username: string): Buffer {
  const bytes = Buffer.from(username, 'utf8');
  if (bytes.length > USERNAME_LENGTH) {
    throw new EzvizLanError('username is too long');
  }
  return Buffer.concat([bytes, Buffer.alloc(USERNAME_LENGTH - bytes.length)]);
}

/** First login frame: prefix + username + PKCS#1 RSAPublicKey DER. */
export function loginRequestFrame(publicKeyDer: Buffer, username: string, localIp: string): Buffer {
  return buildFrame(Buffer.concat([loginPrefix(localIp), usernameField(username), publicKeyDer]),
    LOGIN_FAMILY, 0, LOGIN_HEADER_FIELD_12);
}

/** SHA-256 hex digest of username + password seed + password (device-protocol value, not stored). */
export function passwordDigest(username: string, password: string, passwordSeed: Buffer): Buffer {
  if (passwordSeed.length !== PASSWORD_SEED_LENGTH) {
    throw new EzvizLanError('password seed must be 64 bytes');
  }
  return Buffer.from(crypto.createHash('sha256')
    .update(Buffer.from(username, 'utf8')).update(passwordSeed).update(Buffer.from(password, 'utf8'))
    .digest('hex'), 'ascii');
}

function hmacMd5(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac('md5', key).update(data).digest();
}

function stripTrailingNul(data: Buffer): Buffer {
  let end = data.length;
  while (end > 0 && data[end - 1] === 0) {
    end--;
  }
  return data.subarray(0, end);
}

/** Second login frame: prefix + HMAC-MD5(challenge, username) padded to 32 + HMAC-MD5(challenge, digest)[:16]. */
export function loginProofFrame(username: string, password: string, challenge: Buffer, passwordSeed: Buffer,
  localIp: string): Buffer {
  const key = stripTrailingNul(challenge);
  if (!key.length) {
    throw new EzvizLanError('login challenge is empty');
  }
  const primary = hmacMd5(key, Buffer.from(username, 'utf8'));
  const secondary = hmacMd5(key, passwordDigest(username, password, passwordSeed));
  const primaryField = Buffer.alloc(PRIMARY_PROOF_LENGTH);
  primary.copy(primaryField);
  return buildFrame(Buffer.concat([loginPrefix(localIp), primaryField, secondary.subarray(0, SECONDARY_PROOF_LENGTH)]),
    LOGIN_FAMILY, 0, LOGIN_HEADER_FIELD_12);
}

// ------------------------------------------------------------------ command authentication (4-round AES-128)

const SBOX = (() => {
  // Standard AES S-box, computed (multiplicative inverse in GF(2^8) + affine transform).
  const box = new Uint8Array(256);
  let p = 1;
  let q = 1;
  do {
    p = (p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) {
      q ^= 0x09;
    }
    const rot = (x: number, s: number) => ((x << s) | (x >> (8 - s))) & 0xff;
    box[p] = (q ^ rot(q, 1) ^ rot(q, 2) ^ rot(q, 3) ^ rot(q, 4) ^ 0x63) & 0xff;
  } while (p !== 1);
  box[0] = 0x63;
  return box;
})();
const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

function roundKeys(key: Buffer, rounds: number): Buffer[] {
  const words: number[][] = [];
  for (let i = 0; i < 16; i += 4) {
    words.push([key[i], key[i + 1], key[i + 2], key[i + 3]]);
  }
  while (words.length < 4 * (rounds + 1)) {
    let word = [...words[words.length - 1]];
    if (words.length % 4 === 0) {
      word = [...word.slice(1), word[0]].map((b) => SBOX[b]);
      word[0] ^= RCON[words.length / 4 - 1];
    }
    const prev = words[words.length - 4];
    words.push(prev.map((b, i) => b ^ word[i]));
  }
  const flat = Buffer.from(words.flat());
  return Array.from({ length: rounds + 1 }, (_, i) => flat.subarray(i * 16, i * 16 + 16));
}

const xor16 = (a: Buffer, b: Buffer) => Buffer.from(a.map((v, i) => v ^ b[i]));
const subBytes = (s: Buffer) => Buffer.from(s.map((v) => SBOX[v]));
const SHIFT = [0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11];
const shiftRows = (s: Buffer) => Buffer.from(SHIFT.map((i) => s[i]));
const xtime = (v: number) => ((v << 1) ^ (v & 0x80 ? 0x1b : 0)) & 0xff;

function mixColumns(s: Buffer): Buffer {
  const out = Buffer.alloc(16);
  for (let c = 0; c < 16; c += 4) {
    const [a0, a1, a2, a3] = [s[c], s[c + 1], s[c + 2], s[c + 3]];
    const [d0, d1, d2, d3] = [xtime(a0), xtime(a1), xtime(a2), xtime(a3)];
    out[c] = d0 ^ a3 ^ a2 ^ d1 ^ a1;
    out[c + 1] = d1 ^ a0 ^ a3 ^ d2 ^ a2;
    out[c + 2] = d2 ^ a1 ^ a0 ^ d3 ^ a3;
    out[c + 3] = d3 ^ a2 ^ a1 ^ d0 ^ a0;
  }
  return out;
}

/** The SDK's reduced AES-128: 3 full rounds + a final round (no MixColumns). */
export function fourRoundAes(block: Buffer, key: Buffer): Buffer {
  const keys = roundKeys(key, 4);
  let state = xor16(block, keys[0]);
  for (let r = 1; r < 4; r++) {
    state = xor16(mixColumns(shiftRows(subBytes(state))), keys[r]);
  }
  return xor16(shiftRows(subBytes(state)), keys[4]);
}

/** Header auth word of a post-login control frame. */
export function commandAuthWord(sessionId: Buffer, authSeed: number, commandId: number, key: Buffer,
  mask = Buffer.alloc(AUTH_MASK_LENGTH)): number {
  if (sessionId.length !== 4) {
    throw new EzvizLanError('session id must be 4 bytes');
  }
  if (key.length < AUTH_KEY_LENGTH) {
    throw new EzvizLanError('auth key must be at least 16 bytes');
  }
  const sessionWord = sessionId.readUInt32BE(0);
  let maskTerm = 0;
  for (let i = 0; i < AUTH_MASK_LENGTH; i++) {
    maskTerm += mask[i] & (Math.floor(sessionWord / 2 ** (5 * i)) & 0xff);
  }
  const input = (authSeed + commandId * 2 + maskTerm) >>> 0;
  const block = Buffer.alloc(16);
  block.writeUInt32LE(input, 0);
  const t = fourRoundAes(block, key.subarray(0, AUTH_KEY_LENGTH));
  const folded = Buffer.from([0, 1, 2, 3].map((i) => t[i] ^ t[i + 4] ^ t[i + 8] ^ t[i + 12]));
  return (folded.readUInt32LE(0) + sessionWord) >>> 0;
}

/** NET_DVR_STDXMLConfig request text: "METHOD path\r\n" [+ JSON body + "\r\n"]. */
export function isapiRequest(method: string, path: string, body?: unknown): string {
  return body === undefined ? `${method} ${path}\r\n` : `${method} ${path}\r\n${JSON.stringify(body)}\r\n`;
}

/** Body tail of the 0x117000 frame: 8 reserved bytes, total length, request length, flags, request. */
export function stdxmlBodyTail(request: string): Buffer {
  const payload = Buffer.from(request, 'utf8');
  const head = Buffer.alloc(STDXML_EXTRA_RESERVED_SIZE + 8);
  head.writeUInt32BE(STDXML_PREFIX_SIZE + payload.length, STDXML_EXTRA_RESERVED_SIZE);
  head.writeUInt32BE(payload.length, STDXML_EXTRA_RESERVED_SIZE + 4);
  return Buffer.concat([head, STDXML_FLAGS, payload]);
}

/** Post-login control frame: local IP word + session id + 8 zero bytes + tail. */
export function controlFrame(sessionId: Buffer, authSeed: number, commandId: number, key: Buffer, localIp: string,
  bodyTail: Buffer): Buffer {
  const body = Buffer.concat([localIpWord(localIp), sessionId, Buffer.alloc(8), bodyTail]);
  return buildFrame(body, CONTROL_FAMILY, commandAuthWord(sessionId, authSeed, commandId, key), commandId);
}

/** Text (JSON/XML) carried by a control answer, which may be preceded by binary or NUL padding. */
export function responsePayload(body: Buffer): string {
  const candidates: Array<[number, Buffer]> = [];
  for (const marker of ['<?xml', '{', '[', '<']) {
    const offset = body.indexOf(marker);
    if (offset >= 0) {
      const rest = body.subarray(offset);
      const nul = rest.indexOf(0);
      candidates.push([offset, Buffer.from((nul < 0 ? rest : rest.subarray(0, nul)).toString('latin1').trim(), 'latin1')]);
    }
  }
  candidates.sort((a, b) => a[0] - b[0]);
  for (const [, candidate] of candidates) {
    if (!candidate.length) {
      continue;
    }
    const first = String.fromCharCode(candidate[0]);
    if (first === '{' || first === '[') {
      try {
        const text = candidate.toString('utf8');
        JSON.parse(text);
        return text;
      } catch {
        continue;
      }
    }
    if (candidate.subarray(0, 5).toString() === '<?xml' || (first === '<' && /[A-Za-z]/.test(String.fromCharCode(candidate[1] ?? 0)))) {
      return candidate.toString('utf8');
    }
  }
  const nul = body.indexOf(0);
  return (nul < 0 ? body : body.subarray(0, nul)).toString('utf8').trim();
}

// ------------------------------------------------------------------ RSA

export interface RsaKey {
  publicDer: Buffer;
  privateKey: crypto.KeyObject;
}

export function generateRsaKey(): RsaKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: RSA_BITS, publicExponent: 65537 });
  return { publicDer: publicKey.export({ type: 'pkcs1', format: 'der' }) as Buffer, privateKey };
}

function bigFromBuffer(buf: Buffer): bigint {
  return buf.length ? BigInt(`0x${buf.toString('hex')}`) : 0n;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) {
      result = (result * b) % mod;
    }
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/** RSA PKCS#1 v1.5 decryption with BigInt maths (for Node/OpenSSL builds that refuse this padding). */
export function rsaDecryptPkcs1BigInt(key: crypto.KeyObject, data: Buffer): Buffer {
  {
    const jwk = key.export({ format: 'jwk' }) as { n: string; d: string };
    const n = bigFromBuffer(Buffer.from(jwk.n, 'base64url'));
    const d = bigFromBuffer(Buffer.from(jwk.d, 'base64url'));
    const hex = modPow(bigFromBuffer(data), d, n).toString(16).padStart(RSA_BLOCK_LENGTH * 2, '0');
    const em = Buffer.from(hex, 'hex');
    const sep = em.indexOf(0, 2);
    if (em[0] !== 0 || em[1] !== 2 || sep < 10) {
      throw new EzvizLanError('RSA challenge decryption failed');
    }
    return em.subarray(sep + 1);
  }
}

/** RSA PKCS#1 v1.5 decryption; falls back to BigInt maths where Node refuses this padding. */
export function rsaDecryptPkcs1(key: crypto.KeyObject, data: Buffer): Buffer {
  try {
    return crypto.privateDecrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, data);
  } catch {
    return rsaDecryptPkcs1BigInt(key, data);
  }
}

// ------------------------------------------------------------------ socket I/O

class FrameSocket {
  private buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private error: Error | null = null;
  private ended = false;

  private constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.waiter?.();
    });
    socket.on('error', (err) => {
      this.error = err;
      this.waiter?.();
    });
    socket.on('close', () => {
      this.ended = true;
      this.waiter?.();
    });
  }

  static connect(host: string, port: number, timeoutMs: number): Promise<FrameSocket> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new EzvizLanError(`connection to ${host}:${port} timed out`));
      }, timeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(new FrameSocket(socket));
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(new EzvizLanError(`cannot connect to ${host}:${port} (${(err as NodeJS.ErrnoException).code ?? err.message})`));
      });
    });
  }

  get localAddress(): string {
    return (this.socket.localAddress ?? '').replace(/^::ffff:/, '');
  }

  write(frame: Buffer): void {
    this.socket.write(frame);
  }

  private async readExact(length: number, deadline: number): Promise<Buffer> {
    while (this.buffer.length < length) {
      if (this.error) {
        throw new EzvizLanError(`connection error (${(this.error as NodeJS.ErrnoException).code ?? this.error.message})`);
      }
      if (this.ended) {
        throw new EzvizLanError('the camera closed the connection');
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new EzvizLanError('no answer from the camera in time');
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiter = () => {
          clearTimeout(timer);
          this.waiter = null;
          resolve();
        };
      });
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  /** Reads one frame; a header whose total length is below 16 is a short acknowledgment with no body. */
  async readFrame(timeoutMs: number): Promise<TcpFrame> {
    const deadline = Date.now() + timeoutMs;
    const header = await this.readExact(HEADER_LENGTH, deadline);
    const totalLength = header.readUInt32BE(0);
    const fields = { field4: header.readUInt32BE(4), field8: header.readUInt32BE(8), field12: header.readUInt32BE(12) };
    if (totalLength < HEADER_LENGTH) {
      return { totalLength: HEADER_LENGTH, ...fields, body: Buffer.alloc(0) };
    }
    if (totalLength > MAX_FRAME_BYTES) {
      throw new EzvizLanError('answer from the camera is too large');
    }
    return { totalLength, ...fields, body: await this.readExact(totalLength - HEADER_LENGTH, deadline) };
  }

  close(): void {
    this.socket.destroy();
  }
}

// ------------------------------------------------------------------ client

export interface EzvizLanEndpoint {
  /** Camera IPv4 address on the local network. */
  host: string;
  /** Camera verification code (local device password), not the EZVIZ account password. */
  password: string;
  /** SDK command port (default 8000). */
  port?: number;
  /** Default "admin". */
  username?: string;
  /** Local IPv4 address sent in frames; default: the address the connection uses. */
  localIp?: string;
  /** Per-step timeout in ms (default 10000). */
  timeoutMs?: number;
  /** For tests: fixed RSA key instead of a fresh one. */
  rsaKey?: RsaKey;
}

interface LoginSession {
  sessionId: Buffer;
  authSeed: number;
  challenge: Buffer;
  serial: string;
  localIp: string;
}

async function login(ep: EzvizLanEndpoint): Promise<LoginSession> {
  const port = ep.port ?? EZVIZ_LAN_DEFAULT_PORT;
  const timeout = ep.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const username = ep.username ?? EZVIZ_LAN_DEFAULT_USERNAME;
  const sock = await FrameSocket.connect(ep.host, port, timeout);
  try {
    const localIp = ep.localIp ?? sock.localAddress;
    const key = ep.rsaKey ?? generateRsaKey();
    sock.write(loginRequestFrame(key.publicDer, username, localIp));
    const first = await sock.readFrame(timeout);
    if (first.body.length < RSA_BLOCK_LENGTH + PASSWORD_SEED_LENGTH) {
      throw new EzvizLanError('login refused or not supported (short challenge answer)');
    }
    const challenge = stripTrailingNul(rsaDecryptPkcs1(key.privateKey, first.body.subarray(0, RSA_BLOCK_LENGTH)));
    if (!challenge.length) {
      throw new EzvizLanError('RSA challenge decryption failed');
    }
    const seed = first.body.subarray(RSA_BLOCK_LENGTH, RSA_BLOCK_LENGTH + PASSWORD_SEED_LENGTH);
    sock.write(loginProofFrame(username, ep.password, challenge, seed, localIp));
    const second = await sock.readFrame(timeout);
    if (second.body.length < 4 || second.body.readUInt32BE(0) === 0) {
      throw new EzvizLanAuthError('login failed (wrong username or verification code?)');
    }
    const serialField = second.body.subarray(4, 48);
    const nul = serialField.indexOf(0);
    return {
      sessionId: Buffer.from(second.body.subarray(0, 4)),
      authSeed: second.field4,
      challenge,
      serial: (nul < 0 ? serialField : serialField.subarray(0, nul)).toString('ascii'),
      localIp,
    };
  } finally {
    sock.close();
  }
}

/** Runs one ISAPI request through NET_DVR_STDXMLConfig and returns the text answer ('' when none). */
export async function isapiCommand(ep: EzvizLanEndpoint, method: 'GET' | 'PUT', path: string, body?: unknown): Promise<string> {
  const session = await login(ep);
  const timeout = ep.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sock = await FrameSocket.connect(ep.host, ep.port ?? EZVIZ_LAN_DEFAULT_PORT, timeout);
  try {
    sock.write(controlFrame(session.sessionId, session.authSeed, STDXML_COMMAND_ID, session.challenge, session.localIp,
      stdxmlBodyTail(isapiRequest(method, path, body))));
    const answer = await sock.readFrame(timeout);
    return responsePayload(answer.body);
  } finally {
    sock.close();
  }
}

export type EzvizLanService = 'rtsp' | 'web' | 'hiksdk';
export type EzvizLanServiceAction = 'status' | 'enable' | 'disable';

export interface EzvizLanServicesSwitch {
  /** Whole answer, kept so that a write sends back every field unchanged. */
  raw: Record<string, unknown>;
  switches: Record<string, unknown>;
}

/** Reads /ISAPI/EZVIZ/IPC/System/servicesSwitch. */
export async function getServicesSwitch(ep: EzvizLanEndpoint): Promise<EzvizLanServicesSwitch> {
  const text = await isapiCommand(ep, 'GET', SERVICES_SWITCH_PATH);
  if (!text) {
    throw new EzvizLanError('servicesSwitch read failed (empty answer)');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new EzvizLanError('servicesSwitch answer is not JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new EzvizLanError('servicesSwitch answer must be a JSON object');
  }
  const switches = (raw as Record<string, unknown>).servicesSwitch;
  return {
    raw: raw as Record<string, unknown>,
    switches: switches && typeof switches === 'object' ? { ...(switches as Record<string, unknown>) } : {},
  };
}

function serviceValue(state: EzvizLanServicesSwitch, service: EzvizLanService): 0 | 1 {
  const value = state.switches[service];
  if (value === 0 || value === 1 || value === '0' || value === '1') {
    return Number(value) as 0 | 1;
  }
  throw new EzvizLanError('the camera does not expose a recognized switch for this service');
}

export type EzvizLanServiceResult =
  | { ok: true; service: EzvizLanService; value: 0 | 1; enabled: boolean; changed: boolean; verified: 'configuration' }
  | {
      ok: false;
      service: EzvizLanService;
      stage: 'read' | 'write' | 'read-back';
      message: string;
      outcome: 'not-written' | 'unknown';
      /** The camera refused the login: retrying with the same code could lock its account. */
      authFailed: boolean;
    };

/**
 * Same behaviour as `pyezvizapi lan rtsp|service <status|enable|disable>`:
 * read the switch (refused if absent or not 0/1), write only when it must change, sending back the
 * whole payload with only that switch changed, require statusCode 1, then read it back.
 * No retry: a failure after the write is reported as outcome "unknown" (the camera may restart its
 * network services during the change), not as a rollback.
 * Success confirms the setting only, not that an RTSP stream works.
 */
export async function ezvizLanService(ep: EzvizLanEndpoint, service: EzvizLanService,
  action: EzvizLanServiceAction): Promise<EzvizLanServiceResult> {
  let stage: 'read' | 'write' | 'read-back' = 'read';
  let written = false;
  try {
    const before = await getServicesSwitch(ep);
    let current = serviceValue(before, service);
    const desired = action === 'enable' ? 1 : action === 'disable' ? 0 : current;
    if (desired !== current) {
      stage = 'write';
      written = true;
      const payload = { ...before.raw, servicesSwitch: { ...before.switches, [service]: desired } };
      const answer = await isapiCommand(ep, 'PUT', SERVICES_SWITCH_PATH, payload);
      let status: unknown;
      try {
        status = answer ? (JSON.parse(answer) as Record<string, unknown>).statusCode : undefined;
      } catch {
        status = undefined;
      }
      if (status !== 1) {
        throw new EzvizLanError('the camera refused the change');
      }
      stage = 'read-back';
      current = serviceValue(await getServicesSwitch(ep), service);
      if (current !== desired) {
        throw new EzvizLanError('read-back does not match');
      }
    }
    return { ok: true, service, value: current, enabled: current === 1, changed: written, verified: 'configuration' };
  } catch (error) {
    const detail = error instanceof EzvizLanError ? error.message : 'LAN operation failed';
    return { ok: false, service, stage, message: `${service.toUpperCase()} switch unavailable, refused or not verified: ${detail}`,
      outcome: written ? 'unknown' : 'not-written', authFailed: error instanceof EzvizLanAuthError };
  }
}

/** Reads (status) or switches RTSP on the camera through its local SDK port. */
export function ezvizLanRtsp(ep: EzvizLanEndpoint, action: EzvizLanServiceAction): Promise<EzvizLanServiceResult> {
  return ezvizLanService(ep, 'rtsp', action);
}
