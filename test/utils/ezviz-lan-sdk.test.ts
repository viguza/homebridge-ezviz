import fs from 'fs';
import path from 'path';
import net from 'net';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import {
  buildFrame,
  commandAuthWord,
  controlFrame,
  ezvizLanRtsp,
  isapiRequest,
  loginProofFrame,
  loginRequestFrame,
  responsePayload,
  rsaDecryptPkcs1BigInt,
  stdxmlBodyTail,
  type RsaKey,
} from '../../src/utils/ezviz-lan-sdk';

// Reference values produced by pyEzvizApi 2.9.1 (commit 081696a) with the same throwaway RSA key.
const fixtures = path.join(__dirname, '..', 'fixtures');
const vectors = JSON.parse(fs.readFileSync(path.join(fixtures, 'ezviz-lan-pyezvizapi-vectors.json'), 'utf8'));
const privateKey = crypto.createPrivateKey(fs.readFileSync(path.join(fixtures, 'ezviz-lan-test-key.pem')));
const rsaKey: RsaKey = { privateKey, publicDer: crypto.createPublicKey(privateKey).export({ type: 'pkcs1', format: 'der' }) as Buffer };

const USER = 'admin';
const CODE = 'ABCDEF';
const IP = '192.168.1.23';
const CHALLENGE = Buffer.from('3f2a9c81d4e6b70519a2c3d4e5f60718293a4b5c6d7e8f90', 'hex');
const SEED = Buffer.from([...Array(64).keys()]);
const SESSION = Buffer.from('0a1b2c3d', 'hex');
const AUTH_SEED = 0x5bd3e1f7;
const PATH = '/ISAPI/EZVIZ/IPC/System/servicesSwitch?format=json';

describe('byte-for-byte identical to pyEzvizApi', () => {
  test('PKCS#1 public key', () => {
    expect(rsaKey.publicDer.toString('hex')).toBe(vectors.public_der);
  });

  test('login request frame', () => {
    expect(loginRequestFrame(rsaKey.publicDer, USER, IP).toString('hex')).toBe(vectors.login_request);
  });

  test('login proof frame', () => {
    expect(loginProofFrame(USER, CODE, CHALLENGE, SEED, IP).toString('hex')).toBe(vectors.proof);
  });

  test('servicesSwitch GET control frame', () => {
    const frame = controlFrame(SESSION, AUTH_SEED, 0x117000, CHALLENGE, IP, stdxmlBodyTail(isapiRequest('GET', PATH)));
    expect(frame.toString('hex')).toBe(vectors.control_get);
  });

  test('servicesSwitch PUT control frame (only rtsp changed, other fields kept)', () => {
    const body = { servicesSwitch: { hiksdk: 1, web: 0, rtsp: 1, upnp: 1, extra: 'x' } };
    const frame = controlFrame(SESSION, AUTH_SEED, 0x117000, CHALLENGE, IP, stdxmlBodyTail(isapiRequest('PUT', PATH, body)));
    expect(frame.toString('hex')).toBe(vectors.control_put);
  });

  test('command auth words (4-round AES)', () => {
    const words = [['00000001', 0, 1], ['ffffffff', 0xffffffff, 0x117000], ['deadbeef', 12345, 99]] as const;
    expect(words.map(([s, a, c]) => commandAuthWord(Buffer.from(s, 'hex'), a, c, CHALLENGE))).toEqual(vectors.auth_words);
  });

  test('answer text extraction', () => {
    expect(vectors.payload_inputs.map((h: string) => responsePayload(Buffer.from(h, 'hex')))).toEqual(vectors.payloads);
  });

  test('RSA decryption fallback (BigInt) matches Node', () => {
    const encrypted = crypto.publicEncrypt({ key: crypto.createPublicKey(privateKey), padding: crypto.constants.RSA_PKCS1_PADDING }, CHALLENGE);
    expect(rsaDecryptPkcs1BigInt(privateKey, encrypted).equals(CHALLENGE)).toBe(true);
  });
});

/** Simulated camera SDK port: checks the login proof and every command signature, keeps a servicesSwitch state. */
async function fakeCamera(options: {
  code?: string;
  switches?: Record<string, unknown>;
  putStatus?: number;
  ignorePut?: boolean;
}) {
  const state: Record<string, unknown> = { servicesSwitch: { hiksdk: 1, web: 0, rtsp: 0, upnp: 0, ...options.switches } };
  const requests: string[] = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let step: 'first' | 'proof' | 'done' = 'first';
    sock.on('error', () => undefined);
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 16 && buf.length >= buf.readUInt32BE(0)) {
        const f = buf.subarray(0, buf.readUInt32BE(0));
        buf = buf.subarray(f.length);
        const f4 = f.readUInt32BE(4);
        const body = f.subarray(16);
        if (f4 === 0x5a000000 && step === 'first') {
          const pub = crypto.createPublicKey({ key: body.subarray(68), format: 'der', type: 'pkcs1' });
          sock.write(buildFrame(Buffer.concat([crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_PADDING }, CHALLENGE), SEED])));
          step = 'proof';
        } else if (f4 === 0x5a000000 && step === 'proof') {
          const localIp = [...body.subarray(8, 12)].reverse().join('.');
          const ok = loginProofFrame(USER, options.code ?? CODE, CHALLENGE, SEED, localIp).equals(f);
          const serial = Buffer.alloc(44);
          serial.write('BD1234567');
          sock.write(buildFrame(ok ? Buffer.concat([SESSION, serial]) : Buffer.alloc(48), AUTH_SEED));
          step = 'done';
        } else if (f4 === 0x63000000) {
          const signed = f.readUInt32BE(8) === commandAuthWord(SESSION, AUTH_SEED, f.readUInt32BE(12), CHALLENGE);
          if (!signed || !body.subarray(4, 8).equals(SESSION)) {
            sock.write(buildFrame(Buffer.alloc(0), 1));
            return;
          }
          const tail = body.subarray(16);
          const text = tail.subarray(20, 20 + tail.readUInt32BE(12)).toString('utf8');
          const [line, json] = text.split('\r\n');
          requests.push(line.split(' ')[0]);
          let answer: string;
          if (line.startsWith('GET ')) {
            answer = JSON.stringify(state);
          } else {
            if (!options.ignorePut) {
              Object.assign(state.servicesSwitch as object, JSON.parse(json).servicesSwitch);
            }
            answer = JSON.stringify({ statusCode: options.putStatus ?? 1, statusString: 'OK' });
          }
          sock.write(buildFrame(Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from(answer), Buffer.alloc(4)]), 1));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    state,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    endpoint: { host: '127.0.0.1', port, password: CODE, localIp: '127.0.0.1', rsaKey, timeoutMs: 3000 },
  };
}

describe('ezvizLanRtsp against a simulated camera', () => {
  test('status: reads without writing', async () => {
    const cam = await fakeCamera({});
    await expect(ezvizLanRtsp(cam.endpoint, 'status')).resolves.toEqual(
      { ok: true, service: 'rtsp', value: 0, enabled: false, changed: false, verified: 'configuration' });
    expect(cam.requests).toEqual(['GET']);
    await cam.close();
  });

  test('enable: read, write with other switches unchanged, read back', async () => {
    const cam = await fakeCamera({ switches: { web: 1, upnp: 0, extra: 'kept' } });
    await expect(ezvizLanRtsp(cam.endpoint, 'enable')).resolves.toEqual(
      { ok: true, service: 'rtsp', value: 1, enabled: true, changed: true, verified: 'configuration' });
    expect(cam.requests).toEqual(['GET', 'PUT', 'GET']);
    expect(cam.state.servicesSwitch).toEqual({ hiksdk: 1, web: 1, rtsp: 1, upnp: 0, extra: 'kept' });
    await cam.close();
  });

  test('already enabled: no write', async () => {
    const cam = await fakeCamera({ switches: { rtsp: '1' } });
    const result = await ezvizLanRtsp(cam.endpoint, 'enable');
    expect(result).toMatchObject({ ok: true, value: 1, changed: false });
    expect(cam.requests).toEqual(['GET']);
    await cam.close();
  });

  test('wrong verification code: login fails, nothing written', async () => {
    const cam = await fakeCamera({ code: 'OTHER1' });
    const result = await ezvizLanRtsp(cam.endpoint, 'enable');
    expect(result).toMatchObject({ ok: false, stage: 'read', outcome: 'not-written', authFailed: true });
    expect(result.ok === false && result.message).toContain('verification code');
    expect(cam.requests).toEqual([]);
    await cam.close();
  });

  test('missing rtsp switch: refused before any write', async () => {
    const cam = await fakeCamera({ switches: { rtsp: undefined } });
    delete (cam.state.servicesSwitch as Record<string, unknown>).rtsp;
    const result = await ezvizLanRtsp(cam.endpoint, 'enable');
    expect(result).toMatchObject({ ok: false, stage: 'read', outcome: 'not-written' });
    expect(cam.requests).toEqual(['GET']);
    await cam.close();
  });

  test('camera refuses the change: outcome unknown, no retry', async () => {
    const cam = await fakeCamera({ putStatus: 4 });
    const result = await ezvizLanRtsp(cam.endpoint, 'enable');
    expect(result).toMatchObject({ ok: false, stage: 'write', outcome: 'unknown' });
    expect(cam.requests).toEqual(['GET', 'PUT']);
    await cam.close();
  });

  test('change acknowledged but not applied: read-back mismatch, outcome unknown', async () => {
    const cam = await fakeCamera({ ignorePut: true });
    const result = await ezvizLanRtsp(cam.endpoint, 'enable');
    expect(result).toMatchObject({ ok: false, stage: 'read-back', outcome: 'unknown' });
    await cam.close();
  });

  test('disable', async () => {
    const cam = await fakeCamera({ switches: { rtsp: 1 } });
    await expect(ezvizLanRtsp(cam.endpoint, 'disable')).resolves.toMatchObject({ ok: true, value: 0, changed: true });
    await cam.close();
  });

  test('closed port: clear error, nothing written', async () => {
    const cam = await fakeCamera({});
    await cam.close();
    const result = await ezvizLanRtsp(cam.endpoint, 'enable');
    expect(result).toMatchObject({ ok: false, stage: 'read', outcome: 'not-written', authFailed: false });
    expect(result.ok === false && result.message).toContain('cannot connect');
  });

  test('uses a fresh RSA key and the connection address when not given', async () => {
    const cam = await fakeCamera({});
    const endpoint = { host: cam.endpoint.host, port: cam.endpoint.port, password: CODE, timeoutMs: 3000 };
    await expect(ezvizLanRtsp(endpoint, 'status')).resolves.toMatchObject({ ok: true, value: 0 });
    await cam.close();
  });
});
