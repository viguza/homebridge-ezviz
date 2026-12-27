import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { createServer, Server } from 'net';
import { Logging } from 'homebridge';
import pathToFfmpeg from 'ffmpeg-for-homebridge';
import { Mp4Box, parseMp4Boxes } from './mp4-parser.js';
import { readFragmentInfo, readVideoCodec } from './mp4-fragment.js';
import { redactCredentials } from './sanitize.js';

// How much pre-roll HomeKit is told we keep, and how much we actually buffer.
export const HKSV_PREBUFFER_LENGTH_MS = 4000;
// A splice server that nobody ever connects to (e.g. HomeKit gave up before the
// recording ffmpeg process reached it) would otherwise listen forever.
const SPLICE_SERVER_TIMEOUT_MS = 60_000;
// Short enough to have the buffer back soon after a dropped connection. Attempts that
// never get any video back off instead: the camera may be off for days, and repeated
// logins with a wrong verification code can make a camera lock this host out.
const RESTART_DELAY_MS = 10_000;
const MAX_RESTART_DELAY_MS = 5 * 60_000;
// Cameras drop a working connection now and then. One that had been fine for a while is
// worth reopening right away, since any motion before that is missed.
const HEALTHY_AFTER_MS = 60_000;
const QUICK_RESTART_DELAY_MS = 1_000;
// A camera that stops sending keyframes would otherwise grow the current group forever.
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
// Frames arrive many times a second, so a longer gap means the camera has stalled.
const STALE_AFTER_MS = 5_000;
// A reader this far behind has stalled: more would only fill up memory.
const MAX_READER_BACKLOG_BYTES = 64 * 1024 * 1024;

// How long to wait for a connection already being made before trying a separate one.
const READY_TIMEOUT_MS = 6_000;

/** A keyframe and everything that followed it, up to the next keyframe. */
interface FrameGroup {
  time: number;
  // Each entry is a complete moof + mdat pair.
  fragments: Buffer[];
}

/**
 * `onError` stays attached for the server's lifetime: a net.Server 'error' with no
 * listener (e.g. accept() failing with EMFILE) is thrown and would crash Homebridge.
 */
function listenOnEphemeralPort(server: Server, onError: (error: Error) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      server.on('error', onError);
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve(address.port);
      } else {
        reject(new Error('Failed to determine local port'));
      }
    });
  });
}

const boxBytes = (box: Mp4Box) => Buffer.concat([box.header, box.data]);

/**
 * Keeps one RTSP connection to a camera open and holds its last few seconds of video
 * (remuxed, not re-encoded — cheap), always starting on a keyframe.
 *
 * Without this, live view, snapshots and recordings each open their own connection and
 * then wait for the camera's next keyframe, which can be several seconds away. Here the
 * latest keyframe is already in memory, so all three can start from it immediately.
 *
 * ffmpeg writes one fragment per video frame, sometimes with audio alongside. Fragmenting on keyframes instead would only
 * deliver a frame once the *next* keyframe arrived, leaving the buffer always one full
 * keyframe interval behind.
 *
 * Runs all the time with `alwaysOn` (regular IP cameras), otherwise only while HKSV
 * recording is active.
 */
export class HksvPrebuffer {
  private readonly events = new EventEmitter();
  private groups: FrameGroup[] = [];
  private bufferedBytes = 0;
  private lastFragmentAt = 0;
  private lastKeyframeAt = 0;
  private keyframeInterval: number | null = null;
  private ftyp: Mp4Box | null = null;
  private moov: Mp4Box | null = null;
  private process: ChildProcess | null = null;
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private wanted = false;
  private restartDelayMs = RESTART_DELAY_MS;
  private firstFragmentAt = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    // Read on every connection, since a camera's address can change. Null while unknown.
    private readonly getUrl: () => string | null,
    private readonly cameraName: string,
    private readonly log: Logging,
    public alwaysOn = false,
  ) {
    // Several recordings and live views can follow the same camera at once.
    this.events.setMaxListeners(0);
  }

  /** Whether there's a recent keyframe to start from right now. */
  isReady(): boolean {
    return Boolean(this.ftyp && this.moov && this.groups.length)
      && Date.now() - this.lastFragmentAt < STALE_AFTER_MS;
  }

  /**
   * Resolves once there's a keyframe to start from. If a connection is being made, waits
   * for it: opening a second one wouldn't get a keyframe any sooner, and some cameras only
   * accept a few. Resolves false right away if there's nothing to wait for.
   */
  async waitUntilReady(): Promise<boolean> {
    await this.starting?.catch(() => undefined);
    if (this.isReady()) {
      return true;
    }
    if (!this.process || this.groups.length) {
      return false; // not connecting, or connected but stalled
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
      this.events.once('settled', (ready: boolean) => {
        clearTimeout(timer);
        resolve(ready);
      });
    });
  }

  /** The camera's video codec, or null until the stream has started. */
  get videoCodec(): string | null {
    return this.moov ? readVideoCodec(this.moov) : null;
  }

  /** Whether the stream has sound, or null until it has started. */
  get hasAudio(): boolean | null {
    return this.moov ? this.moov.data.includes('soun') : null;
  }

  /** Time between the camera's last two keyframes, or null until two have arrived. */
  get keyframeIntervalMs(): number | null {
    return this.keyframeInterval;
  }

  /** A decodable mp4 holding just the latest keyframe, or null if there isn't one yet. */
  getLatestKeyframe(): Buffer | null {
    if (!this.isReady()) {
      return null;
    }
    const latest = this.groups[this.groups.length - 1];
    return Buffer.concat([boxBytes(this.ftyp!), boxBytes(this.moov!), latest.fragments[0]]);
  }

  async start(): Promise<void> {
    this.wanted = true;
    if (this.process) {
      return;
    }
    if (!this.starting) {
      this.starting = this.doStart().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  /**
   * Reconnects now instead of at the next scheduled attempt. For when something else has
   * just reached the camera, so it's known to be back.
   */
  retryNow(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.restart();
  }

  private restart(): void {
    if (!this.wanted) {
      return;
    }
    this.start().catch((error) => {
      this.log.debug(`HKSV prebuffer restart for ${this.cameraName} failed: ${(error as Error).message}`);
    });
  }

  /** Called when HKSV recording is turned off; ignored if live view wants the buffer too. */
  stop(): void {
    if (this.alwaysOn) {
      return;
    }
    this.wanted = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.process?.kill('SIGKILL');
    this.process = null;
    this.resetStream();
  }

  /** Stops for good, also a permanent connection: the camera is gone. */
  close(): void {
    this.alwaysOn = false;
    this.stop();
  }

  private resetStream(): void {
    this.events.emit('reset');
    this.events.emit('settled', false);
    this.server?.close();
    this.server = null;
    this.groups = [];
    this.bufferedBytes = 0;
    this.lastFragmentAt = 0;
    this.firstFragmentAt = 0;
    this.lastKeyframeAt = 0;
    this.keyframeInterval = null;
    this.ftyp = null;
    this.moov = null;
  }

  /**
   * Returns ffmpeg input args yielding at least `prebufferMs` of already-buffered video
   * (starting on a keyframe) followed by the live stream, or null if nothing usable
   * is available, in which case the caller should read from the camera directly. With 0,
   * playback starts from the latest keyframe.
   */
  async getInput(prebufferMs: number): Promise<string[] | null> {
    if (!await this.waitUntilReady()) {
      return null;
    }

    const server = createServer((socket) => {
      server.close();
      socket.on('error', () => socket.destroy());
      // The camera connection may have dropped since the input was handed out. Without
      // an init segment ffmpeg can't decode anything, so fail right away.
      if (!this.ftyp || !this.moov) {
        socket.destroy();
        return;
      }
      socket.write(boxBytes(this.ftyp));
      socket.write(boxBytes(this.moov));

      const cutoff = Date.now() - prebufferMs;
      let first = this.groups.length - 1;
      while (first > 0 && this.groups[first].time > cutoff) {
        first--;
      }
      for (const group of this.groups.slice(Math.max(first, 0))) {
        for (const fragment of group.fragments) {
          socket.write(fragment);
        }
      }

      const onFragment = (fragment: Buffer) => {
        if (socket.writableLength > MAX_READER_BACKLOG_BYTES) {
          socket.destroy();
          return;
        }
        socket.write(fragment);
      };
      // A restarted camera stream has a new init segment and timeline, so it can't be
      // spliced onto this one.
      const onReset = () => socket.end();
      this.events.on('fragment', onFragment);
      this.events.once('reset', onReset);
      socket.once('close', () => {
        this.events.removeListener('fragment', onFragment);
        this.events.removeListener('reset', onReset);
      });
    });

    const port = await listenOnEphemeralPort(server, (error) => {
      this.log.debug(`HKSV splice server for ${this.cameraName} error: ${error.message}`);
    });
    setTimeout(() => server.close(), SPLICE_SERVER_TIMEOUT_MS).unref();

    // The init segment already describes the streams, so there's nothing to analyze.
    return ['-probesize', '32768', '-analyzeduration', '500000', '-f', 'mp4', '-i', `tcp://127.0.0.1:${port}`];
  }

  private async doStart(): Promise<void> {
    const url = this.getUrl();
    if (!url) {
      return; // retryNow() is called once the address is known
    }
    const server = createServer((socket) => {
      server.close();
      this.consume(socket).catch((error) => {
        this.log.debug(`HKSV prebuffer for ${this.cameraName} ended: ${(error as Error).message}`);
      });
    });
    const port = await listenOnEphemeralPort(server, (error) => {
      this.log.debug(`HKSV prebuffer server for ${this.cameraName} error: ${error.message}`);
    });
    this.server = server;

    const videoProcessor = (pathToFfmpeg as unknown as string) || 'ffmpeg';
    const args = [
      // Time packets by when they arrive. Some cameras report a random clock for their audio,
      // which ffmpeg also applies to the video: it jumps by hours and ffmpeg aborts.
      '-use_wallclock_as_timestamps', '1',
      '-rtsp_transport', 'tcp',
      // Exit (and get restarted) if the camera goes silent, rather than hang forever.
      '-timeout', '10000000',
      // Same trimmed analysis as live view, so the buffer is ready sooner.
      '-probesize', '32768',
      '-analyzeduration', '500000',
      '-i', url,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      // Packets arrive unevenly, but audio has to be continuous.
      '-af', 'aresample=async=1',
      // Not copied: some cameras send G.711, which mp4 can't carry.
      '-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', '32k',
      // Don't hold video back waiting for audio that has stalled.
      '-max_interleave_delta', '500000',
      '-f', 'mp4',
      // Keep the camera's timing instead of moving the first frame to zero (frag_discont
      // writes it as is). When the audio turns out to start before the video, that move
      // leaves it below zero and ffmpeg aborts. Starting at 10 s leaves room for it.
      '-output_ts_offset', '10',
      '-avoid_negative_ts', 'disabled',
      // One frame per fragment. Not frag_every_frame: when two packets arrive together,
      // ffmpeg gives them the same timestamp and one of them is lost.
      '-frag_duration', '1',
      '-movflags', 'empty_moov+default_base_moof+frag_discont',
      `tcp://127.0.0.1:${port}`,
    ];

    const cp = spawn(videoProcessor, args, { env: process.env });
    this.process = cp;
    // ffmpeg writes its normal progress output to stderr even on success; only the
    // process exit code indicates an actual failure.
    let lastOutput = '';
    cp.stderr?.on('data', (chunk) => {
      lastOutput = (lastOutput + String(chunk)).slice(-2_000);
    });
    cp.on('exit', (code, signal) => {
      this.log.debug(`HKSV prebuffer ffmpeg for ${this.cameraName} exited (code=${code}, signal=${signal})`);
      // The progress line is rewritten constantly and says nothing about why it stopped.
      const reason = lastOutput.split(/[\r\n]+/).filter((line) => line.trim() && !line.includes('speed=')).slice(-3);
      if (this.process !== cp) {
        return;
      }
      this.log.debug(`HKSV prebuffer ffmpeg for ${this.cameraName} last said: ${redactCredentials(reason.join(' | '))}`);
      // Died on its own (RTSP drop, camera reboot) rather than via stop(): drop this
      // instance's init segment so a restarted process's ftyp/moov aren't mistaken for
      // media boxes, and bring it back so later recordings still get pre-roll.
      this.process = null;
      const wasHealthy = this.lastFragmentAt - this.firstFragmentAt >= HEALTHY_AFTER_MS;
      this.resetStream();
      if (this.wanted && !this.restartTimer) {
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          this.restart();
        }, wasHealthy ? QUICK_RESTART_DELAY_MS : this.restartDelayMs);
        if (!wasHealthy) {
          this.restartDelayMs = Math.min(this.restartDelayMs * 2, MAX_RESTART_DELAY_MS);
        }
      }
    });
    cp.on('error', (error) => {
      this.log.error(`HKSV prebuffer ffmpeg for ${this.cameraName} failed to start: ${redactCredentials((error as Error).message)}`);
    });
  }

  private async consume(socket: NodeJS.ReadableStream): Promise<void> {
    const owner = this.process;
    let moof: Mp4Box | null = null;
    for await (const box of parseMp4Boxes(socket as NodeJS.ReadableStream & import('stream').Readable)) {
      if (this.process !== owner) {
        return; // leftovers from an ffmpeg that has already been replaced
      }
      if (box.type === 'ftyp') {
        this.ftyp = box;
      } else if (box.type === 'moov') {
        this.moov = box;
      } else if (box.type === 'moof') {
        moof = box;
      } else if (box.type === 'mdat' && moof) {
        this.addFragment(moof, box);
        moof = null;
      }
    }
  }

  private addFragment(moof: Mp4Box, mdat: Mp4Box): void {
    const now = Date.now();
    const info = readFragmentInfo(moof);
    const fragment = Buffer.concat([moof.header, moof.data, mdat.header, mdat.data]);
    this.lastFragmentAt = now;
    this.firstFragmentAt ||= now;
    this.restartDelayMs = RESTART_DELAY_MS;

    // Video is mapped first, so it's always track 1.
    if (info?.trackId === 1 && info.keyframe) {
      this.keyframeInterval = this.lastKeyframeAt ? now - this.lastKeyframeAt : null;
      this.lastKeyframeAt = now;
      this.groups.push({ time: now, fragments: [] });
      // Keep the newest group that starts before the pre-roll window, so the buffer
      // always covers the whole window and still begins on a keyframe.
      while (this.groups.length > 1 && this.groups[1].time <= now - HKSV_PREBUFFER_LENGTH_MS) {
        this.dropOldestGroup();
      }
    }
    const current = this.groups[this.groups.length - 1];
    if (current) {
      current.fragments.push(fragment);
      this.bufferedBytes += fragment.length;
      if (this.groups.length === 1 && current.fragments.length === 1) {
        this.events.emit('settled', true);
      }
      while (this.bufferedBytes > MAX_BUFFERED_BYTES && this.groups.length) {
        this.dropOldestGroup();
      }
    }
    this.events.emit('fragment', fragment);
  }

  private dropOldestGroup(): void {
    const dropped = this.groups.shift();
    this.bufferedBytes -= dropped?.fragments.reduce((total, fragment) => total + fragment.length, 0) ?? 0;
  }
}
