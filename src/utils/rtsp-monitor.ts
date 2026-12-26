import net from 'net';
import type { Logging } from 'homebridge';

import type { DeviceData } from '../types/data.js';
import type { CameraConfig } from '../types/config.js';
import { getCameraLocalIp } from './rtsp-url.js';
import { ezvizLanRtsp, EZVIZ_LAN_DEFAULT_PORT } from './ezviz-lan-sdk.js';
import type { EzvizLanEndpoint, EzvizLanServiceResult } from './ezviz-lan-sdk.js';

/**
 * Result of probing a camera's RTSP port:
 * - up: an RTSP server answered (any RTSP/1.0 status, 401 included)
 * - refused: the camera answered but nothing listens on the RTSP port (RTSP disabled)
 * - not-rtsp: something answered on the port, but not RTSP
 * - unreachable: no answer (camera offline, wrong IP, other network) -> never acted upon
 */
export type RtspProbeResult = 'up' | 'refused' | 'not-rtsp' | 'unreachable';

const PROBE_TIMEOUT_MS = 5_000;
const RECHECK_DELAY_MS = 10_000;
const DEFAULT_INTERVAL_S = 300;
const MIN_INTERVAL_S = 60;
const MAX_INTERVAL_S = 3600;
/** Minimum time between two enable attempts on the same camera. */
const MIN_COOLDOWN_MS = 10 * 60_000;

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
  username: string;
  code: string;
}

export interface RtspCheckSettings {
  enabled?: boolean;
  /** Seconds between checks (60-3600, default 300). */
  interval?: number;
  /** Re-enable RTSP automatically through the camera's local SDK port (default false). */
  autoEnable?: boolean;
  /** Camera local SDK command port (default 8000). */
  sdkPort?: number;
}

/** Switches RTSP on (ezvizLanRtsp 'enable'); replaceable in tests. */
export type RtspEnabler = (endpoint: EzvizLanEndpoint) => Promise<EzvizLanServiceResult>;

export interface RtspMonitorDeps {
  probe?: typeof probeRtsp;
  enabler?: RtspEnabler;
  now?: () => number;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
}

/**
 * Periodically checks that RTSP is enabled on each EZVIZ camera and, if enabled in the settings,
 * switches it back on through the camera's local SDK port (ezviz-lan-sdk.ts). EZVIZ offers no
 * cloud command for this: the EZVIZ app does it over the local network too.
 */
export class RtspMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly lastState = new Map<string, RtspProbeResult>();
  private readonly lastAttempt = new Map<string, number>();
  /** Cameras whose login failed for good (wrong code, locked account): no more automatic attempts. */
  private readonly blocked = new Set<string>();
  private readonly intervalMs: number;
  private readonly cooldownMs: number;
  private readonly sdkPort: number;
  private readonly probe: typeof probeRtsp;
  private readonly enabler: RtspEnabler;
  private readonly now: () => number;

  constructor(
    private readonly log: Logging,
    private readonly settings: RtspCheckSettings,
    private readonly getCameras: () => DeviceData[],
    deps: RtspMonitorDeps = {},
  ) {
    this.intervalMs = clamp(settings.interval ?? DEFAULT_INTERVAL_S, MIN_INTERVAL_S, MAX_INTERVAL_S, DEFAULT_INTERVAL_S) * 1000;
    this.cooldownMs = Math.max(this.intervalMs, MIN_COOLDOWN_MS);
    this.sdkPort = clamp(settings.sdkPort ?? EZVIZ_LAN_DEFAULT_PORT, 1, 65535, EZVIZ_LAN_DEFAULT_PORT);
    this.probe = deps.probe ?? probeRtsp;
    this.enabler = deps.enabler ?? ((endpoint) => ezvizLanRtsp(endpoint, 'enable'));
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.log.info(`RTSP check every ${this.intervalMs / 1000}s${this.autoEnableReady() ? ', with automatic re-enabling' : ' (warning only)'}`);
    void this.checkAll();
    this.timer = setInterval(() => void this.checkAll(), this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private autoEnableReady(): boolean {
    return Boolean(this.settings.autoEnable);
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
      const config = device.HBConfig as CameraConfig | undefined;
      const key = `${ip}:${port}`;
      if (!byAddress.has(key)) {
        byAddress.set(key, {
          serial: device.DeviceInfo?.deviceSerial || device.Serial,
          name: device.DeviceInfo?.name || device.Name,
          ip,
          port,
          username: config?.username || 'admin',
          code: config?.code || '',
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

    // refused / not-rtsp: the camera answers but RTSP is not available.
    if (!this.autoEnableReady() || this.blocked.has(target.serial)) {
      if (previous !== result) {
        this.log.warn(`RTSP is disabled on ${where}. Enable it in the EZVIZ app (Settings > LAN Live View > ` +
          'camera > Settings > Local Service Settings > RTSP), or turn on automatic re-enabling in the RTSP check settings.');
      }
      return;
    }
    if (!target.code) {
      if (previous !== result) {
        this.log.warn(`RTSP is disabled on ${where}, but no verification code is set for this camera: cannot re-enable it.`);
      }
      return;
    }

    const last = this.lastAttempt.get(target.serial);
    if (last !== undefined && this.now() - last < this.cooldownMs) {
      return;
    }
    this.lastAttempt.set(target.serial, this.now());

    this.log.warn(`RTSP is disabled on ${where}: enabling it through the camera's local SDK port (${this.sdkPort})`);
    const outcome = await this.enabler({
      host: target.ip,
      port: this.sdkPort,
      username: target.username,
      password: target.code,
    });

    if (!outcome.ok) {
      const message = outcome.message.split(target.code).join('***');
      this.log.error(`Could not enable RTSP on ${where} (${outcome.stage}, ${outcome.outcome}): ${message}`);
      if (outcome.authFailed) {
        this.blocked.add(target.serial);
        this.log.error(`Automatic RTSP enabling stopped for ${target.name} until Homebridge restarts, ` +
          'to avoid locking the camera account. Check its verification code in the plugin settings.');
      }
      return;
    }
    if (!outcome.changed) {
      this.log.warn(`RTSP is already on in the settings of ${where} but its port does not answer; ` +
        'restarting the camera may help.');
      return;
    }

    // The camera may restart its network services after the change.
    await new Promise((resolve) => setTimeout(resolve, RECHECK_DELAY_MS));
    const after = await this.probe(target.ip, target.port);
    this.lastState.set(target.serial, after);
    if (after === 'up') {
      this.log.info(`RTSP enabled on ${where}`);
    } else {
      this.log.error(`RTSP setting is now on for ${where}, but its port still does not answer`);
    }
  }
}
