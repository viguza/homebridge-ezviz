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

  test('RTSP up: nothing logged', async () => {
    const log = makeLog();
    const monitor = new RtspMonitor(log, {}, () => [camera('A', '10.0.0.1')], jest.fn().mockResolvedValue('up'));
    await monitor.checkAll();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  test('RTSP disabled: one warning per outage, and a note when it is back', async () => {
    const log = makeLog();
    const probe = jest.fn().mockResolvedValue('refused');
    const monitor = new RtspMonitor(log, {}, () => [camera('A', '10.0.0.1')], probe);
    await monitor.checkAll();
    await monitor.checkAll();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toContain('RTSP is disabled on Cam A');

    probe.mockResolvedValue('up');
    await monitor.checkAll();
    expect(log.info).toHaveBeenCalledWith('RTSP is available again on Cam A (10.0.0.1:554)');
  });

  test('camera not answering at all: no warning', async () => {
    const log = makeLog();
    const monitor = new RtspMonitor(log, {}, () => [camera('A', '10.0.0.1')], jest.fn().mockResolvedValue('unreachable'));
    await monitor.checkAll();
    expect(log.warn).not.toHaveBeenCalled();
  });
});
