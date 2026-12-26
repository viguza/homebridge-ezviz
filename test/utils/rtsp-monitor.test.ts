import net from 'net';
import type { AddressInfo } from 'net';
import type { Logging } from 'homebridge';
import type { DeviceData } from '../../src/types/data';
import { RtspMonitor, probeRtsp } from '../../src/utils/rtsp-monitor';

function makeLog() {
  return { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logging & {
    info: jest.Mock; debug: jest.Mock; warn: jest.Mock; error: jest.Mock;
  };
}

async function server(reply: string | null): Promise<{ port: number; close: () => void }> {
  const srv = net.createServer((socket) => {
    socket.on('data', () => {
      if (reply === null) {
        socket.destroy();
      } else {
        socket.write(reply);
      }
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return { port: (srv.address() as AddressInfo).port, close: () => srv.close() };
}

async function freePort(): Promise<number> {
  const s = await server('');
  s.close();
  await new Promise((r) => setTimeout(r, 20));
  return s.port;
}

function camera(serial: string, ip: string, extra: Partial<DeviceData> = {}): DeviceData {
  return {
    UUID: serial, Serial: serial, Name: `Cam ${serial}`, Type: 'Camera',
    Connection: { localIp: ip, localRtspPort: 554 },
    DeviceInfo: { deviceSerial: serial, name: `Cam ${serial}`, status: 1 },
    HBConfig: { serial, code: 'ABCDEF', username: 'admin' },
    ...extra,
  } as unknown as DeviceData;
}

describe('probeRtsp', () => {
  test('an RTSP server is up (401 counts)', async () => {
    const s = await server('RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\n\r\n');
    await expect(probeRtsp('127.0.0.1', s.port)).resolves.toBe('up');
    s.close();
  });

  test('a closed port is refused (RTSP disabled)', async () => {
    await expect(probeRtsp('127.0.0.1', await freePort())).resolves.toBe('refused');
  });

  test('a non-RTSP service is not-rtsp', async () => {
    const s = await server('HTTP/1.1 400 Bad Request\r\n\r\n');
    await expect(probeRtsp('127.0.0.1', s.port)).resolves.toBe('not-rtsp');
    s.close();
  });

  test('no answer is unreachable', async () => {
    const srv = net.createServer(() => { /* accept and stay silent */ });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;
    await expect(probeRtsp('127.0.0.1', port, 300)).resolves.toBe('unreachable');
    srv.close();
  });
});

describe('RtspMonitor', () => {
  test('targets: offline cameras skipped, dual-camera lenses checked once', () => {
    const cams = [
      camera('A_1', '10.0.0.1', { DeviceInfo: { deviceSerial: 'A', name: 'A', status: 1 } } as Partial<DeviceData>),
      camera('A_2', '10.0.0.1', { DeviceInfo: { deviceSerial: 'A', name: 'A', status: 1 } } as Partial<DeviceData>),
      camera('B', '10.0.0.2', { DeviceInfo: { deviceSerial: 'B', name: 'B', status: 2 } } as Partial<DeviceData>),
    ];
    const monitor = new RtspMonitor(makeLog(), { enabled: true }, () => cams);
    expect(monitor.targets().map((t) => t.serial)).toEqual(['A']);
  });

  const auto = { autoEnable: true };
  const enabled = { ok: true, service: 'rtsp', value: 1, enabled: true, changed: true, verified: 'configuration' };

  test('RTSP up: nothing done, nothing logged', async () => {
    const log = makeLog();
    const enabler = jest.fn();
    const monitor = new RtspMonitor(log, auto, () => [camera('A', '10.0.0.1')],
      { probe: jest.fn().mockResolvedValue('up'), enabler });
    await monitor.checkAll();
    expect(enabler).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('RTSP disabled without autoEnable: one warning, not repeated, no login attempt', async () => {
    const log = makeLog();
    const enabler = jest.fn();
    const monitor = new RtspMonitor(log, {}, () => [camera('A', '10.0.0.1')],
      { probe: jest.fn().mockResolvedValue('refused'), enabler });
    await monitor.checkAll();
    await monitor.checkAll();
    expect(enabler).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toContain('RTSP is disabled on Cam A');
  });

  test('RTSP disabled with autoEnable: login with the camera code on port 8000, recheck, success logged', async () => {
    jest.useFakeTimers();
    const log = makeLog();
    const probe = jest.fn().mockResolvedValueOnce('refused').mockResolvedValueOnce('up');
    const enabler = jest.fn().mockResolvedValue(enabled);
    const monitor = new RtspMonitor(log, auto, () => [camera('A', '10.0.0.1')], { probe, enabler });
    const done = monitor.checkAll();
    await jest.advanceTimersByTimeAsync(10_000);
    await done;
    expect(enabler).toHaveBeenCalledWith({ host: '10.0.0.1', port: 8000, username: 'admin', password: 'ABCDEF' });
    expect(log.info).toHaveBeenCalledWith('RTSP enabled on Cam A (10.0.0.1:554)');
    jest.useRealTimers();
  });

  test('custom SDK port is used', async () => {
    const enabler = jest.fn().mockResolvedValue({ ...enabled, changed: false });
    const monitor = new RtspMonitor(makeLog(), { autoEnable: true, sdkPort: 8443 }, () => [camera('A', '10.0.0.1')],
      { probe: jest.fn().mockResolvedValue('refused'), enabler });
    await monitor.checkAll();
    expect(enabler.mock.calls[0][0].port).toBe(8443);
  });

  test('camera without verification code: reported, no login attempt', async () => {
    const log = makeLog();
    const enabler = jest.fn();
    const cam = camera('A', '10.0.0.1', { HBConfig: { serial: 'A' } } as Partial<DeviceData>);
    const monitor = new RtspMonitor(log, auto, () => [cam], { probe: jest.fn().mockResolvedValue('refused'), enabler });
    await monitor.checkAll();
    expect(enabler).not.toHaveBeenCalled();
    expect(log.warn.mock.calls[0][0]).toContain('no verification code');
  });

  test('camera not answering at all: no login attempt', async () => {
    const enabler = jest.fn();
    const monitor = new RtspMonitor(makeLog(), auto, () => [camera('A', '10.0.0.1')],
      { probe: jest.fn().mockResolvedValue('unreachable'), enabler });
    await monitor.checkAll();
    expect(enabler).not.toHaveBeenCalled();
  });

  test('failed attempt is logged (code masked) and not retried before the 10 min cooldown', async () => {
    let now = 0;
    const log = makeLog();
    const enabler = jest.fn().mockResolvedValue({
      ok: false, service: 'rtsp', stage: 'write', outcome: 'unknown', authFailed: false, message: 'refused for ABCDEF',
    });
    const monitor = new RtspMonitor(log, { ...auto, interval: 60 }, () => [camera('A', '10.0.0.1')],
      { probe: jest.fn().mockResolvedValue('refused'), enabler, now: () => now });
    await monitor.checkAll();
    expect(log.error).toHaveBeenCalledWith('Could not enable RTSP on Cam A (10.0.0.1:554) (write, unknown): refused for ***');
    now = 5 * 60_000;
    await monitor.checkAll();
    expect(enabler).toHaveBeenCalledTimes(1);
    now = 11 * 60_000;
    await monitor.checkAll();
    expect(enabler).toHaveBeenCalledTimes(2);
  });

  test('refused login: attempts stop for that camera (no account lock-out)', async () => {
    let now = 0;
    const log = makeLog();
    const enabler = jest.fn().mockResolvedValue({
      ok: false, service: 'rtsp', stage: 'read', outcome: 'not-written', authFailed: true, message: 'login failed',
    });
    const monitor = new RtspMonitor(log, auto, () => [camera('A', '10.0.0.1')],
      { probe: jest.fn().mockResolvedValue('refused'), enabler, now: () => now });
    await monitor.checkAll();
    now = 60 * 60_000;
    await monitor.checkAll();
    expect(enabler).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Automatic RTSP enabling stopped for Cam A'));
  });

  test('setting already on but port closed: warning suggesting a camera restart', async () => {
    const log = makeLog();
    const enabler = jest.fn().mockResolvedValue({ ...enabled, changed: false });
    const monitor = new RtspMonitor(log, auto, () => [camera('A', '10.0.0.1')],
      { probe: jest.fn().mockResolvedValue('refused'), enabler });
    await monitor.checkAll();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('restarting the camera may help'));
  });
});
