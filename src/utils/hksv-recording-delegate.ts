import { spawn, ChildProcess } from 'child_process';
import {
  AudioRecordingCodecType,
  AudioRecordingSamplerate,
  CameraRecordingConfiguration,
  CameraRecordingDelegate,
  HDSProtocolSpecificErrorReason,
  Logging,
  RecordingPacket,
} from 'homebridge';
import pathToFfmpeg from 'ffmpeg-for-homebridge';
import { h264LevelName, h264ProfileName } from './h264.js';
import { parseMp4Boxes } from './mp4-parser.js';
import { HKSV_PREBUFFER_LENGTH_MS, HksvPrebuffer } from './hksv-prebuffer.js';
import { redactCredentials } from './sanitize.js';

function sampleRateHz(rate: AudioRecordingSamplerate): number {
  switch (rate) {
  case AudioRecordingSamplerate.KHZ_8: return 8000;
  case AudioRecordingSamplerate.KHZ_16: return 16000;
  case AudioRecordingSamplerate.KHZ_24: return 24000;
  case AudioRecordingSamplerate.KHZ_32: return 32000;
  case AudioRecordingSamplerate.KHZ_44_1: return 44100;
  case AudioRecordingSamplerate.KHZ_48: return 48000;
  default: return 16000;
  }
}

// How far a fragment's length may stray from the one HomeKit asked for.
const FRAGMENT_TOLERANCE_MS = 500;

function audioArgs(configuration: CameraRecordingConfiguration): string[] {
  return [
    '-map', '0:a:0?',
    '-c:a', 'aac',
    '-profile:a', configuration.audioCodec.type === AudioRecordingCodecType.AAC_LC ? 'aac_low' : 'aac_eld',
    '-ar', `${sampleRateHz(configuration.audioCodec.samplerate)}`,
    '-b:a', `${configuration.audioCodec.bitrate}k`,
    '-ac', `${configuration.audioCodec.audioChannels ?? 1}`,
  ];
}

/**
 * Builds the ffmpeg args that repackage `input` for HKSV without converting its video. The
 * camera's keyframes decide where fragments can start, so short intervals are grouped up
 * to the length HomeKit asked for.
 */
function buildCopyArgs(input: string[], configuration: CameraRecordingConfiguration, includeAudio: boolean): string[] {
  const minFragmentMs = configuration.mediaContainerConfiguration.fragmentLength - FRAGMENT_TOLERANCE_MS;
  return [
    ...input,
    '-map', '0:v:0',
    '-c:v', 'copy',
    ...(includeAudio ? audioArgs(configuration) : ['-an']),
    '-min_frag_duration', `${minFragmentMs * 1000}`,
    '-f', 'mp4',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    'pipe:1',
  ];
}

/**
 * Builds the ffmpeg args that transcode `input` into the fragmented-mp4 output HKSV
 * expects, matching the H264/AAC parameters HomeKit selected for this recording.
 */
function buildRecordingArgs(input: string[], configuration: CameraRecordingConfiguration, includeAudio: boolean): string[] {
  const { parameters, resolution } = configuration.videoCodec;
  const profile = h264ProfileName(parameters.profile);
  const level = h264LevelName(parameters.level);
  const [width, height, fps] = resolution;
  // HKSV fragments must start with a keyframe and run for mediaContainerConfiguration's
  // fragmentLength; the selected iFrameInterval is HomeKit's negotiated keyframe cadence
  // for that, so force real keyframes at that rate. They have to be the only ones: every
  // keyframe starts a new fragment, and -g counts frames while the forced ones follow
  // time, so equal intervals drift apart and leave fragments of a few frames in between.
  const iFrameIntervalSeconds = Math.max(1, Math.round(parameters.iFrameInterval / 1000));

  const args = [
    ...input,
    '-map', '0:v:0',
    '-an',
    '-c:v', 'libx264',
    // EZVIZ main streams can be 2K+, more than HomeKit asked for (and than the H264
    // level below allows), and encoding all of it makes every fragment slower to arrive.
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    '-pix_fmt', 'yuv420p',
    '-profile:v', profile,
    '-level:v', level,
    // The fastest one: a Raspberry Pi 4 can't keep up with 'veryfast', and a recording that
    // falls behind real time can be dropped by HomeKit.
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-b:v', `${parameters.bitRate}k`,
    '-bufsize', `${parameters.bitRate * 2}k`,
    '-maxrate', `${parameters.bitRate}k`,
    '-g', `${fps * iFrameIntervalSeconds * 10}`,
    '-sc_threshold', '0',
    '-force_key_frames', `expr:gte(t,n_forced*${iFrameIntervalSeconds})`,
    // A limit, not a target: repeating a 15fps camera's frames only doubles the work.
    '-fpsmax', `${fps}`,
  ];

  if (includeAudio) {
    args.splice(args.indexOf('-an'), 1, ...audioArgs(configuration));
  }

  args.push(
    '-f', 'mp4',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    'pipe:1',
  );

  return args;
}

/**
 * Implements HomeKit Secure Video recording for one camera: maintains a prebuffer
 * while recording is enabled, and on a HomeKit-triggered recording request transcodes
 * prebuffer + live video into the fragmented-mp4 packet stream HAP-NodeJS expects.
 */
export class HksvRecordingDelegate implements CameraRecordingDelegate {
  private configuration?: CameraRecordingConfiguration;
  private active = false;
  // Keyed by streamId: HomeKit can request a new recording stream before the previous
  // one's generator has finished draining, so a single shared field would get
  // overwritten and closeRecordingStream() would end up killing the wrong process,
  // orphaning the old one against the camera's RTSP connection indefinitely.
  private readonly processes = new Map<number, ChildProcess>();

  constructor(
    private readonly getUrl: () => string | null,
    private readonly cameraName: string,
    private readonly log: Logging,
    private readonly getRecordingAudioActive: () => boolean,
    private readonly prebuffer = new HksvPrebuffer(getUrl, cameraName, log),
  ) {}

  updateRecordingActive(active: boolean): void {
    this.log.debug(`HKSV recording ${active ? 'enabled' : 'disabled'} for ${this.cameraName}`);
    this.active = active;
    if (active) {
      this.prebuffer.start().catch((error) => {
        this.log.error(`Failed to start HKSV prebuffer for ${this.cameraName}:`, error);
      });
    } else {
      this.prebuffer.stop();
    }
  }

  updateRecordingConfiguration(configuration: CameraRecordingConfiguration | undefined): void {
    this.configuration = configuration;
  }

  async *handleRecordingStreamRequest(streamId: number): AsyncGenerator<RecordingPacket> {
    const configuration = this.configuration;
    if (!configuration) {
      this.log.error(`HKSV recording requested for ${this.cameraName} with no selected configuration`);
      return;
    }

    const includeAudio = this.getRecordingAudioActive();
    // Right after startup or a camera reconnect there's nothing buffered yet. Recording
    // from the camera directly loses the pre-roll but still captures the event.
    const buffered = this.active
      ? await this.prebuffer.getInput(configuration.prebufferLength ?? HKSV_PREBUFFER_LENGTH_MS)
      : null;
    const url = this.getUrl();
    if (!buffered && !url) {
      this.log.error(`HKSV recording requested for ${this.cameraName}, whose address isn't known yet`);
      return;
    }
    const input = buffered ?? [
      '-rtsp_transport', 'tcp',
      // Without it, a camera that accepts the connection but never answers hangs ffmpeg.
      '-timeout', '10000000',
      '-probesize', '32768', '-analyzeduration', '500000', '-i', url!,
    ];

    const videoProcessor = (pathToFfmpeg as unknown as string) || 'ffmpeg';
    const copy = buffered !== null && this.canCopyVideo(configuration);
    const args = copy
      ? buildCopyArgs(input, configuration, includeAudio)
      : buildRecordingArgs(input, configuration, includeAudio);

    this.log.debug(
      `HKSV recording stream ${streamId} for ${this.cameraName} starting (${copy ? 'video as is' : 'converting video'})`,
    );
    const cp = spawn(videoProcessor, args, { env: process.env });
    this.processes.set(streamId, cp);
    cp.stderr?.resume();
    cp.on('error', (error) => {
      this.log.error(`HKSV recording ffmpeg for ${this.cameraName} failed to start: ${redactCredentials((error as Error).message)}`);
    });

    let pendingInit: Buffer[] = [];
    let sawMoov = false;
    let moof: Buffer | null = null;

    try {
      try {
        if (!cp.stdout) {
          throw new Error('ffmpeg produced no stdout stream');
        }

        for await (const box of parseMp4Boxes(cp.stdout)) {
          if (!sawMoov) {
            pendingInit.push(box.header, box.data);
            if (box.type === 'moov') {
              sawMoov = true;
              yield { data: Buffer.concat(pendingInit), isLast: false };
              pendingInit = [];
            }
            continue;
          }

          if (box.type === 'moof') {
            moof = Buffer.concat([box.header, box.data]);
          } else if (box.type === 'mdat' && moof) {
            yield { data: Buffer.concat([moof, box.header, box.data]), isLast: false };
            moof = null;
          }
        }
      } catch (error) {
        this.log.debug(`HKSV recording stream ${streamId} for ${this.cameraName} ended: ${(error as Error).message}`);
      }

      // Still registered means HomeKit didn't end it: the camera dropped. Unless told that
      // this is all there is, HomeKit keeps waiting for the rest of the clip.
      if (sawMoov && this.processes.get(streamId) === cp) {
        yield { data: Buffer.alloc(0), isLast: true };
      }
    } finally {
      if (this.processes.get(streamId) === cp) {
        this.processes.delete(streamId);
      }
      this.stopFfmpeg(cp);
    }
  }

  /**
   * Whether the camera's own video can be recorded as it is: H264, with keyframes often
   * enough for the fragments HomeKit asked for. Converting needs far more CPU.
   */
  private canCopyVideo(configuration: CameraRecordingConfiguration): boolean {
    const interval = this.prebuffer.keyframeIntervalMs;
    return this.prebuffer.videoCodec === 'h264' && interval !== null
      && interval <= configuration.mediaContainerConfiguration.fragmentLength + FRAGMENT_TOLERANCE_MS;
  }

  acknowledgeStream(streamId: number): void {
    this.log.debug(`HKSV recording stream ${streamId} for ${this.cameraName} acknowledged`);
  }

  closeRecordingStream(streamId: number, reason: HDSProtocolSpecificErrorReason | undefined): void {
    this.log.debug(`HKSV recording stream ${streamId} for ${this.cameraName} closed (reason=${reason ?? 'connection closed'})`);
    const cp = this.processes.get(streamId);
    if (cp) {
      this.processes.delete(streamId);
      this.stopFfmpeg(cp);
    }
  }

  private stopFfmpeg(cp: ChildProcess): void {
    if (cp.exitCode !== null || cp.signalCode !== null) {
      return;
    }
    cp.kill('SIGTERM');
    // cp.killed only reflects that kill() was called, not that the process actually
    // exited, so it can't be used to decide whether to escalate — track real exit
    // instead, otherwise a process that ignores SIGTERM never gets force-killed.
    const forceKill = setTimeout(() => {
      if (cp.exitCode === null && cp.signalCode === null) {
        cp.kill('SIGKILL');
      }
    }, 2000);
    cp.once('exit', () => clearTimeout(forceKill));
  }
}
