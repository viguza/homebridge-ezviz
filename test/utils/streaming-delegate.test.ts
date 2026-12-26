jest.mock('execa', () => jest.fn());
jest.mock('axios', () => ({ get: jest.fn() }));
// rtp.ts pulls in the ESM-only get-port, and these tests don't need real sockets.
jest.mock('../../src/utils/rtp', () => ({
  reservePorts: async (count = 1) => Array.from({ length: count }, (_, i) => 40000 + i),
  RtpSplitter: jest.fn().mockImplementation(() => ({ close: jest.fn() })),
}));

import axios from 'axios';
import execa from 'execa';
import { HAP, Logging, PrepareStreamRequest, SnapshotRequest, StreamingRequest, VideoInfo, AudioInfo } from 'homebridge';
import { StreamingDelegate } from '../../src/utils/streaming-delegate';
import { HksvPrebuffer } from '../../src/utils/hksv-prebuffer';
import { AlarmSnapshot, DeviceData } from '../../src/types/data';

const device = {
  Name: 'Garage',
  HBConfig: { username: 'admin', code: 'ABCDEF' },
  Connection: { localIp: '192.168.1.50', localRtspPort: 554 },
  DeviceInfo: { channelNumber: 1, deviceSerial: 'SERIAL' },
} as unknown as DeviceData;

const hap = { CameraController: { generateSynchronisationSource: () => 1234 } } as unknown as HAP;

const prepareRequest = {
  sessionID: 'session',
  targetAddress: '10.0.0.2',
  video: { port: 50000, srtpCryptoSuite: 0, srtp_key: Buffer.alloc(16), srtp_salt: Buffer.alloc(14) },
  audio: { port: 50002, srtp_key: Buffer.alloc(16), srtp_salt: Buffer.alloc(14) },
} as unknown as PrepareStreamRequest;

const videoInfo = {
  pt: 99, mtu: 1378, width: 1920, height: 1080, fps: 30, max_bit_rate: 802, profile: 2, level: 2,
} as unknown as VideoInfo;
const audioInfo = { pt: 110, max_bit_rate: 24, sample_rate: 16 } as unknown as AudioInfo;

type Internals = { getCommand(video: VideoInfo, audio: AudioInfo, sessionId: string): string[] };

/** Fakes ffmpeg: `-codecs` for the capability checks, and the probe's input summary. */
function mockFfmpeg(probeStderr: string): void {
  (execa as unknown as jest.Mock).mockImplementation(async (_path: string, args: string[]) =>
    args.includes('-codecs') ? { stdout: '' } : { exitCode: 1, stderr: probeStderr });
}

async function streamCommand(log: Logging): Promise<string[]> {
  const delegate = new StreamingDelegate(hap, device, log);
  await delegate.prepareStream(prepareRequest, () => undefined);
  const command = (delegate as unknown as Internals).getCommand(videoInfo, audioInfo, 'session');
  delegate.stopStream('session');
  return command;
}

function videoArgs(command: string[]): string[] {
  return command.slice(command.indexOf('0:0') + 1, command.indexOf('-an'));
}

describe('StreamingDelegate live view codec', () => {
  const createLog = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }) as unknown as Logging;

  beforeEach(() => {
    (execa as unknown as jest.Mock).mockReset();
  });

  test('passes an H264 camera through unchanged', async () => {
    mockFfmpeg('  Stream #0:0: Video: h264 (Main), yuvj420p(pc, bt709), 1920x1080');
    const log = createLog();

    expect(videoArgs(await streamCommand(log))).toEqual(['-c:v', 'copy', '-pix_fmt', 'yuv420p']);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('converts an H265 camera to the H264 stream HomeKit asked for (issue #51)', async () => {
    mockFfmpeg('  Stream #0:0: Video: hevc (Main), yuvj420p(pc, bt709), 2880x1620');
    const log = createLog();

    const args = videoArgs(await streamCommand(log));
    expect(args).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-pix_fmt', 'yuv420p']));
    expect(args).toEqual(expect.arrayContaining(['-profile:v', 'high', '-level:v', '4.0']));
    expect(args).toEqual(expect.arrayContaining(['-r', '30', '-b:v', '802k', '-maxrate', '802k']));
    expect(args).toEqual(expect.arrayContaining([
      '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2',
    ]));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('HEVC'));
  });

  test('warns about the conversion only once per camera', async () => {
    mockFfmpeg('  Stream #0:0: Video: hevc (Main)');
    const log = createLog();
    const delegate = new StreamingDelegate(hap, device, log);
    const internals = delegate as unknown as Internals;

    for (let i = 0; i < 2; i++) {
      await delegate.prepareStream(prepareRequest, () => undefined);
      internals.getCommand(videoInfo, audioInfo, 'session');
      delegate.stopStream('session');
    }

    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('converts when the codec could not be determined, and probes again next time', async () => {
    mockFfmpeg('rtsp://***:***@192.168.1.50/: Connection timed out');
    const log = createLog();
    const delegate = new StreamingDelegate(hap, device, log);

    await delegate.prepareStream(prepareRequest, () => undefined);
    const args = videoArgs((delegate as unknown as Internals).getCommand(videoInfo, audioInfo, 'session'));
    delegate.stopStream('session');
    expect(args).toEqual(expect.arrayContaining(['-c:v', 'libx264']));
    expect(log.warn).not.toHaveBeenCalled();

    mockFfmpeg('  Stream #0:0: Video: h264 (Main)');
    await delegate.prepareStream(prepareRequest, () => undefined);
    expect(videoArgs((delegate as unknown as Internals).getCommand(videoInfo, audioInfo, 'session')))
      .toEqual(['-c:v', 'copy', '-pix_fmt', 'yuv420p']);
    delegate.stopStream('session');
  });
});

describe('StreamingDelegate with a stream buffer', () => {
  const createLog = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }) as unknown as Logging;
  const bufferedInput = ['-f', 'mp4', '-i', 'tcp://127.0.0.1:5000'];

  test('live view reads from the buffer and carries the parameter sets with the video', async () => {
    mockFfmpeg('  Stream #0:0: Video: h264 (Main)');
    const delegate = new StreamingDelegate(hap, device, createLog());
    await delegate.prepareStream(prepareRequest, () => undefined);
    const command = (delegate as unknown as {
      getCommand(video: VideoInfo, audio: AudioInfo, sessionId: string, input: string[]): string[];
    }).getCommand(videoInfo, audioInfo, 'session', bufferedInput);
    delegate.stopStream('session');

    expect(command.join(' ')).toContain('-use_wallclock_as_timestamps 1 -f mp4 -i tcp://127.0.0.1:5000');
    expect(command.join(' ')).not.toContain('rtsp://');
    expect(videoArgs(command)).toEqual(expect.arrayContaining(['-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb']));
  });

  test('does not start ffmpeg for a stream HomeKit stopped while it was starting', async () => {
    mockFfmpeg('  Stream #0:0: Video: h264 (Main)');
    const buffer = { videoCodec: 'h264', getInput: jest.fn(async () => bufferedInput) } as unknown as HksvPrebuffer;
    const delegate = new StreamingDelegate(hap, device, createLog(), undefined, buffer);
    await delegate.prepareStream(prepareRequest, () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    (execa as unknown as jest.Mock).mockClear();

    const callback = jest.fn();
    delegate.handleStreamRequest({ type: 'start', sessionID: 'session', video: videoInfo, audio: audioInfo } as unknown as StreamingRequest, callback);
    delegate.stopStream('session');
    await new Promise((resolve) => setImmediate(resolve));

    expect(callback).toHaveBeenCalledWith(expect.any(Error));
    expect(execa).not.toHaveBeenCalled();
  });
});

describe('StreamingDelegate snapshots', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 1]);
  const live = Buffer.from('live');
  const createLog = () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }) as unknown as Logging;
  const freshAlarm = (): AlarmSnapshot => ({ url: 'https://pic', alarmTime: Date.now() });

  /** Fakes ffmpeg's snapshot output, counting how many times the camera was opened. */
  function mockSnapshots(grab: () => Promise<{ stdout: Buffer }>): { grabs: () => number } {
    let grabs = 0;
    (execa as unknown as jest.Mock).mockReset().mockImplementation(async (_path: string, args: string[]) => {
      if (args.includes('-codecs')) {
        return { stdout: '' };
      }
      if (args.includes('pipe:0')) {
        return { stdout: Buffer.from('buffered') };
      }
      if (args.includes('mjpeg')) {
        grabs++;
        return grab();
      }
      return { exitCode: 1, stderr: '' };
    });
    return { grabs: () => grabs };
  }

  const request = (delegate: StreamingDelegate) => new Promise<Buffer>((resolve, reject) =>
    delegate.handleSnapshotRequest({ width: 640, height: 360 } as SnapshotRequest,
      (error, image) => error ? reject(error) : resolve(image!)));

  test('uses the buffered keyframe without opening the camera', async () => {
    const { grabs } = mockSnapshots(async () => ({ stdout: live }));
    const buffer = { videoCodec: 'h264', isReady: () => true, waitUntilReady: async () => true, getLatestKeyframe: () => Buffer.from('keyframe'),
    } as unknown as HksvPrebuffer;
    const delegate = new StreamingDelegate(hap, device, createLog(), undefined, buffer);

    expect(String(await request(delegate))).toBe('buffered');
    expect(grabs()).toBe(0);
  });

  test('simultaneous requests share one connection to the camera', async () => {
    const { grabs } = mockSnapshots(async () => ({ stdout: live }));
    const delegate = new StreamingDelegate(hap, device, createLog());

    await Promise.all([request(delegate), request(delegate)]);
    expect(grabs()).toBe(1);
    await request(delegate);
    expect(grabs()).toBe(2);
  });

  test('a slow live grab does not hold up a ready alarm picture', async () => {
    mockSnapshots(() => new Promise(() => undefined));
    (axios.get as jest.Mock).mockResolvedValue({ data: jpeg });
    const delegate = new StreamingDelegate(hap, device, createLog(), freshAlarm);

    expect(await request(delegate)).toEqual(jpeg);
  });

  test('an alarm picture that cannot be decrypted is never sent to HomeKit', async () => {
    mockSnapshots(async () => ({ stdout: live }));
    (axios.get as jest.Mock).mockResolvedValue({ data: Buffer.from('hikencodepicture'.padEnd(80, 'x')) });
    const delegate = new StreamingDelegate(hap, device, createLog(), freshAlarm);

    expect(await request(delegate)).toEqual(live);
  });

  test('reports the live grab\'s error, redacted, when nothing works', async () => {
    mockSnapshots(async () => {
      throw new Error('rtsp://admin:s3cr3t@1.2.3.4/: timed out');
    });
    const delegate = new StreamingDelegate(hap, device, createLog());

    await expect(request(delegate)).rejects.toThrow('rtsp://***:***@1.2.3.4/: timed out');
  });
});
