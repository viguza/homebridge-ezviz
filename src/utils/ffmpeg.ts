import { ChildProcess, spawn } from 'child_process';
import { Logging, StreamRequestCallback } from 'homebridge';
import { StreamingDelegate } from './streaming-delegate.js';
import { Readable, Writable } from 'stream';
import pathToFfmpeg from 'ffmpeg-for-homebridge';
import { run } from './run.js';
import { redactCredentials } from './sanitize.js';

export async function getCodecsOutput(ffmpegPath: string): Promise<string> {
  const output = await run(ffmpegPath, ['-codecs']);
  return output.stdout.toString();
}

export async function isFfmpegInstalled(ffmpegPath: string): Promise<boolean> {
  try {
    await run(ffmpegPath, ['-codecs']);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * ffmpeg-for-homebridge downloads its binary in an npm install script, which newer npm
 * versions skip unless the install is approved. Without it, every camera feature fails
 * with low-level errors, so explain the fallback (or the fix) once at startup instead.
 */
export async function checkFfmpegAvailability(
  log: Logging,
  bundledPath: string | null = (pathToFfmpeg as unknown as string | undefined) ?? null,
): Promise<void> {
  if (bundledPath) {
    return;
  }
  const missing = 'The bundled ffmpeg from ffmpeg-for-homebridge is missing (npm may have skipped its install script)';
  const fix = 'To get the bundled ffmpeg, reinstall the plugin with install scripts allowed ' +
    '(npm install @viguza/homebridge-ezviz --allow-scripts=ffmpeg-for-homebridge), ' +
    'or install ffmpeg on this system.';
  if (await isFfmpegInstalled('ffmpeg')) {
    log.warn(`${missing}, so the system ffmpeg is being used. ${fix}`);
  } else {
    log.error(`${missing} and there is no ffmpeg on this system. Live view, snapshots and recording will not work. ${fix}`);
  }
}

// HomeKit abandons a snapshot request that takes too long and retries it, so an
// unbounded ffmpeg grab (e.g. a flaky RTSP connection that hangs) can leave a stale
// attempt to eventually resolve alongside a fresher retry, delivering the image twice.
const SNAPSHOT_TIMEOUT_MS = 8_000;

export async function getSnapshot(url: string, customFfmpeg?: string): Promise<Buffer> {
  const command = [
    // TCP avoids the packet loss/corruption UDP RTSP suffers on WiFi cameras (see
    // streaming-delegate.ts's live-view command for the same fix). -timeout bounds the
    // RTSP socket I/O itself (5s, in microseconds) so a dead/unreachable camera fails
    // with an ffmpeg error well before SNAPSHOT_TIMEOUT_MS hard-kills it.
    '-rtsp_transport', 'tcp',
    '-timeout', '5000000',
    // Same trimmed analysis as live view. ffmpeg's defaults spend around two seconds
    // measuring the stream before decoding the one frame needed here.
    '-probesize', '32768',
    '-analyzeduration', '500000',
    '-i', url,
    '-map', '0:v:0',
    '-vframes', '1',
    '-f', 'mjpeg',
    '-',
  ];
  const videoProcessor = customFfmpeg || pathToFfmpeg as unknown as string || 'ffmpeg';
  const ff = await run(videoProcessor, command, { timeout: SNAPSHOT_TIMEOUT_MS });
  return ff.stdout;
}

/** Decodes a buffered keyframe to a JPEG no larger than HomeKit asked for. */
export async function decodeKeyframe(keyframe: Buffer, width: number, height: number, customFfmpeg?: string): Promise<Buffer> {
  const command = [
    '-probesize', '32768',
    '-analyzeduration', '500000',
    '-f', 'mp4',
    '-i', 'pipe:0',
    '-map', '0:v:0',
    '-vframes', '1',
    '-vf', `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    '-f', 'mjpeg',
    '-',
  ];
  const videoProcessor = customFfmpeg || pathToFfmpeg as unknown as string || 'ffmpeg';
  const ff = await run(videoProcessor, command, { input: keyframe, timeout: SNAPSHOT_TIMEOUT_MS });
  if (!ff.stdout.length) {
    throw new Error('ffmpeg decoded no picture');
  }
  return ff.stdout;
}

/**
 * Pulls the first video stream's codec out of ffmpeg's input summary, e.g. `hevc` from
 * "Stream #0:0: Video: hevc (Main), yuvj420p(pc, bt709), 2880x1620". Null if absent.
 */
export function parseVideoCodec(ffmpegOutput: string): string | null {
  const match = ffmpegOutput.match(/Stream #\d+:\d+\S*: Video: (\w+)/);
  return match ? match[1].toLowerCase() : null;
}

const PROBE_TIMEOUT_MS = 8_000;

/** ffmpeg input args for black video, in real time. */
export function blackInput(width: number, height: number, fps: number): string[] {
  return ['-re', '-f', 'lavfi', '-i', `color=black:size=${width}x${height}:rate=${fps}`];
}

/** A black JPEG, shown for a camera that is asleep. */
export async function blackPicture(width: number, height: number, customFfmpeg?: string): Promise<Buffer> {
  const command = [...blackInput(width, height, 1), '-frames:v', '1', '-f', 'mjpeg', '-'];
  const videoProcessor = customFfmpeg || pathToFfmpeg as unknown as string || 'ffmpeg';
  return (await run(videoProcessor, command, { timeout: SNAPSHOT_TIMEOUT_MS })).stdout;
}

/**
 * Opens the RTSP stream just long enough for ffmpeg to report its input, and returns the
 * video codec (null if the camera couldn't be reached or reported no video) and whether
 * there is sound. With no
 * output given ffmpeg exits non-zero after printing the input summary, which is expected.
 */
export async function probeStream(url: string, customFfmpeg?: string): Promise<{ videoCodec: string | null; hasAudio: boolean }> {
  const command = [
    '-hide_banner',
    '-rtsp_transport', 'tcp',
    '-timeout', '5000000',
    // Same trimmed analysis as live view: the codec is known from the RTSP SDP, so
    // there's no need to sit through ffmpeg's multi-second default analysis.
    '-probesize', '32768',
    '-analyzeduration', '500000',
    '-i', url,
  ];
  const videoProcessor = customFfmpeg || pathToFfmpeg as unknown as string || 'ffmpeg';
  const result = await run(videoProcessor, command, { allowFailure: true, timeout: PROBE_TIMEOUT_MS });
  return { videoCodec: parseVideoCodec(result.stderr), hasAudio: /Stream #\d+:\d+\S*: Audio: /.test(result.stderr) };
}

export class FfmpegProcess {
  private ff: ChildProcess | undefined;
  private killTimeout?: NodeJS.Timeout;
  private startTimeout?: NodeJS.Timeout;

  constructor(
    title: string,
    command: Array<string>,
    log: Logging,
    callback: StreamRequestCallback | undefined,
    delegate: StreamingDelegate,
    sessionId: string,
    ffmpegDebugOutput: boolean,
    customFfmpeg?: string,
  ) {
    let started = false;
    let startedCallback = false;
    const controller = delegate.controller;
    const cmdOutput = `${title} command: ffmpeg ${redactCredentials(command.join(' '))}`;
    if (ffmpegDebugOutput) {
      log.info(cmdOutput);
    } else {
      log.debug(cmdOutput);
    }

    const videoProcessor = customFfmpeg || pathToFfmpeg as unknown as string || 'ffmpeg';
    let lastOutput = '';
    try {
      const ff = spawn(videoProcessor, command, { env: process.env });
      this.ff = ff;
      // Otherwise a live view open while Homebridge stops keeps the camera connected.
      const killOnExit = () => ff.kill('SIGTERM');
      process.once('exit', killOnExit);
      ff.once('close', () => process.off('exit', killOnExit));
      // Writing to an ffmpeg that has just ended is not worth crashing over.
      ff.stdin?.on('error', () => undefined);

      this.startTimeout = setTimeout(() => {
        if (!started && callback && !startedCallback) {
          started = true;
          startedCallback = true;
          log.debug(`${title}: Stream start timeout reached, calling callback`);
          callback();
        }
      }, 3000);

      this.ff.stderr?.on('data', (data) => {
        // ffmpeg echoes its input URL (e.g. "Input #0, rtsp, from 'rtsp://user:pass@...'"
        // and in connection errors), and this text feeds both the logs and the error
        // passed to HomeKit's callback.
        const output = redactCredentials(String(data));
        lastOutput = `${title}: ${output}`;
        if (ffmpegDebugOutput) {
          log.info(lastOutput);
        } else {
          log.debug(lastOutput);
        }

        // "Output #0" is printed once the outputs are open and video is about to flow. Not
        // just any "size=": errors quote the output URL, which has pkt_size= in it.
        if (!started && /(^|\s)(Output #|(frame|fps|size)=)/.test(output)) {
          started = true;
          if (callback && !startedCallback) {
            startedCallback = true;
            if (this.startTimeout) {
              clearTimeout(this.startTimeout);
              this.startTimeout = undefined;
            }
            callback();
          }
        }
      });

      this.ff.stdout?.on('data', (data) => {
        if (ffmpegDebugOutput) {
          log.debug(`${title} stdout: ${String(data)}`);
        }
      });

      this.ff.on('exit', (code, signal) => {
        if (this.killTimeout) {
          clearTimeout(this.killTimeout);
          this.killTimeout = undefined;
        }
        if (this.startTimeout) {
          clearTimeout(this.startTimeout);
          this.startTimeout = undefined;
        }

        if (code !== null && code !== 0 && !signal) {
          const lines = lastOutput.split('\n');
          let output = '';
          if (lines.length > 1) {
            output = lines[lines.length - 2];
            if (!output.includes('Exiting normally') && !output.includes('SIGTERM')) {
              log.error(`${title} exited with error: ${output}`);
            }
          }

          if (!started && callback && !startedCallback) {
            startedCallback = true;
            callback(new Error(output || 'FFmpeg process failed to start'));
          }
        }

        delegate.stopStream(sessionId);
        controller?.forceStopStreamingSession(sessionId);
      });

      this.ff.on('error', (error) => {
        log.error(`${title} process error: ${error.message}`);
        if (callback && !startedCallback) {
          startedCallback = true;
          callback(new Error(`FFmpeg process error: ${error.message}`));
        }
        delegate.stopStream(sessionId);
        controller?.forceStopStreamingSession(sessionId);
      });
    } catch (error) {
      log.error(`[${title}] Failed to start stream: ` + error);
      if (callback && !startedCallback) {
        startedCallback = true;
        callback(new Error('ffmpeg process creation failed!'));
        delegate.stopStream(sessionId);
      }
    }
  }

  public stop(): void {
    if (!this.ff) {
      return;
    }

    try {
      this.ff.stdin?.end();
      this.ff.kill('SIGTERM');

      // Set a timeout to force kill if process doesn't terminate gracefully
      this.killTimeout = setTimeout(() => {
        this.ff?.kill('SIGKILL');
      }, 5000);
    } catch (error) {
      // Process might already be dead, ignore the error
    }
  }

  public getStdin(): Writable | null | undefined {
    return this.ff?.stdin;
  }

  public getStdout(): Readable | null | undefined {
    return this.ff?.stdout;
  }
}