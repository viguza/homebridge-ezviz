import net from 'net';
import type { Logging } from 'homebridge';

import type { DeviceData } from '../types/data.js';
import { getCameraLocalIp } from './rtsp-url.js';

/**
 * Result of probing a camera's RTSP port:
 * - up: an RTSP server answered (any RTSP/1.0 status, 401 included)
 * - refused: the camera answered but nothing listens on the RTSP port (RTSP disabled)
 * - not-rtsp: something answered on the port, but not RTSP
 * - unreachable: no answer (camera offline, wrong IP, other network) -> not reported
 */
export type RtspProbeResult = 'up' | 'refused' | 'not-rtsp' | 'unreachable';

const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_INTERVAL_S = 300;
const MIN_INTERVAL_S = 60;
const MAX_INTERVAL_S = 3600;

/** Sends an RTSP OPTIONS request: works without credentials and does not start a stream. */
export function probeRtsp(host: string, port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<RtspProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let received = '';
    const socket = net.connect({ host, port });
    const done = (result: RtspProbeResult) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(result);
      }
    };
    socket.setTimeout(timeoutMs, () => done(received ? 'not-rtsp' : 'unreachable'));
    socket.on('connect', () => {
      socket.write(`OPTIONS rtsp://${host}:${port}/ RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: homebridge-ezviz\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1');
      if (received.includes('\r\n') || received.length > 64) {
        done(received.startsWith('RTSP/1.0') ? 'up' : 'not-rtsp');
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      done(error.code === 'ECONNREFUSED' ? 'refused' : 'unreachable');
    });
    socket.on('close', () => done(received ? 'not-rtsp' : 'refused'));
  });
}

export interface RtspTarget {
  serial: string;
  name: string;
  ip: string;
  port: number;
}

export interface RtspCheckSettings {
  enabled?: boolean;
  /** Seconds between checks (60-3600, default 300). */
  interval?: number;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
}

/**
 * Periodically checks that RTSP is enabled on each EZVIZ camera, and logs how to turn it back on
 * when it isn't. EZVIZ offers no cloud command to do that from here.
 */
export class RtspMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly lastState = new Map<string, RtspProbeResult>();
  private readonly intervalMs: number;

  constructor(
    private readonly log: Logging,
    private readonly settings: RtspCheckSettings,
    private readonly getCameras: () => DeviceData[],
    private readonly probe: typeof probeRtsp = probeRtsp,
  ) {
    this.intervalMs = clamp(settings.interval ?? DEFAULT_INTERVAL_S, MIN_INTERVAL_S, MAX_INTERVAL_S, DEFAULT_INTERVAL_S) * 1000;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.log.info(`RTSP check every ${this.intervalMs / 1000}s`);
    void this.checkAll();
    this.timer = setInterval(() => void this.checkAll(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Cameras to check, one entry per IP:port (the two lenses of a dual camera share one RTSP server). */
  targets(): RtspTarget[] {
    const byAddress = new Map<string, RtspTarget>();
    for (const device of this.getCameras()) {
      if (device.DeviceInfo?.status !== undefined && device.DeviceInfo.status !== 1) {
        continue; // offline in the EZVIZ cloud
      }
      const ip = getCameraLocalIp(device);
      if (!ip) {
        continue;
      }
      const port = device.Connection?.localRtspPort || 554;
      const key = `${ip}:${port}`;
      if (!byAddress.has(key)) {
        byAddress.set(key, {
          serial: device.DeviceInfo?.deviceSerial || device.Serial,
          name: device.DeviceInfo?.name || device.Name,
          ip,
          port,
        });
      }
    }
    return [...byAddress.values()];
  }

  async checkAll(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await Promise.all(this.targets().map((t) => this.checkOne(t)));
    } finally {
      this.running = false;
    }
  }

  private async checkOne(target: RtspTarget): Promise<void> {
    const result = await this.probe(target.ip, target.port);
    const previous = this.lastState.get(target.serial);
    this.lastState.set(target.serial, result);
    const where = `${target.name} (${target.ip}:${target.port})`;

    if (result === 'up') {
      if (previous && previous !== 'up') {
        this.log.info(`RTSP is available again on ${where}`);
      }
      return;
    }
    if (result === 'unreachable') {
      if (previous !== 'unreachable') {
        this.log.debug(`RTSP check: ${where} does not answer (offline or other network), nothing done`);
      }
      return;
    }

    // refused / not-rtsp: the camera answers but RTSP is not available. Warn once per outage.
    if (previous !== result) {
      this.log.warn(`RTSP is disabled on ${where}. Enable it in the EZVIZ app (Settings > LAN Live View > ` +
        'camera > Settings > Local Service Settings > RTSP).');
    }
  }
}
