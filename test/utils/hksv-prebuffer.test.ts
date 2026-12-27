import { EventEmitter } from 'events';
import { connect, Server, Socket } from 'net';
import { PassThrough } from 'stream';
import { Logging } from 'homebridge';

jest.mock('child_process', () => ({
  spawn: jest.fn(() => Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
    kill: jest.fn(),
  })),
}));

import { spawn } from 'child_process';
import { HksvPrebuffer } from '../../src/utils/hksv-prebuffer';
import { Mp4Box } from '../../src/utils/mp4-parser';
import { box, ftyp, moof, moov, NON_SYNC, SYNC } from '../test-utils/fake-mp4';

describe('HksvPrebuffer', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('restarts with a fresh init segment after ffmpeg exits on its own', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    const prebuffer = new HksvPrebuffer(() => 'rtsp://user:pass@camera/', 'Garage', log);
    const internals = prebuffer as unknown as { ftyp: unknown; moov: unknown };
    const spawnMock = spawn as unknown as jest.Mock;
    spawnMock.mockClear();

    try {
      await prebuffer.start();
      internals.ftyp = { type: 'ftyp' };
      internals.moov = { type: 'moov' };

      spawnMock.mock.results[0].value.emit('exit', 1, null);
      expect(internals.ftyp).toBeNull();
      expect(internals.moov).toBeNull();

      jest.advanceTimersByTime(10_000);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(spawnMock).toHaveBeenCalledTimes(2);
    } finally {
      prebuffer.stop();
    }
  });

  test('reopens a connection that had been working for a while right away', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    const prebuffer = new HksvPrebuffer(() => 'rtsp://user:pass@camera/', 'Garage', log);
    const internals = prebuffer as unknown as { addFragment: (moof: Mp4Box, mdat: Mp4Box) => void };
    const box = { type: 'moof', header: Buffer.alloc(8), data: Buffer.alloc(0) } as Mp4Box;
    const spawnMock = spawn as unknown as jest.Mock;
    spawnMock.mockClear();
    const dropAfter = async (ms: number) => {
      internals.addFragment(box, box);
      jest.advanceTimersByTime(ms);
      internals.addFragment(box, box);
      spawnMock.mock.results[spawnMock.mock.results.length - 1].value.emit('exit', 0, null);
      jest.advanceTimersByTime(1_000);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    };

    try {
      await prebuffer.start();
      await dropAfter(60_000);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      // The new connection starts from zero: dropping right away waits as usual.
      await dropAfter(5_000);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    } finally {
      prebuffer.stop();
    }
  });

  test('backs off while the camera stays unreachable, and reconnects at once when told it is back', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    const prebuffer = new HksvPrebuffer(() => 'rtsp://user:pass@camera/', 'Garage', log, true);
    const spawnMock = spawn as unknown as jest.Mock;
    spawnMock.mockClear();
    const settle = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    };
    const fail = () => spawnMock.mock.results[spawnMock.mock.results.length - 1].value.emit('exit', 1, null);

    await prebuffer.start();
    fail();
    jest.advanceTimersByTime(10_000);
    await settle();
    expect(spawnMock).toHaveBeenCalledTimes(2);

    fail();
    jest.advanceTimersByTime(19_000);
    await settle();
    expect(spawnMock).toHaveBeenCalledTimes(2);

    prebuffer.retryNow();
    await settle();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    (prebuffer as unknown as { server: Server }).server.close();
  });

  test('does not restart after stop()', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    const prebuffer = new HksvPrebuffer(() => 'rtsp://user:pass@camera/', 'Garage', log);
    const spawnMock = spawn as unknown as jest.Mock;
    spawnMock.mockClear();

    await prebuffer.start();
    const cp = spawnMock.mock.results[0].value;
    prebuffer.stop();
    cp.emit('exit', null, 'SIGKILL');
    jest.advanceTimersByTime(10_000);

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  test('a server error after listening is logged instead of crashing the process', async () => {
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    const prebuffer = new HksvPrebuffer(() => 'rtsp://user:pass@camera/', 'Garage', log);
    await prebuffer.start();

    try {
      const server = (prebuffer as unknown as { server: Server }).server;
      expect(() => server.emit('error', new Error('accept EMFILE'))).not.toThrow();
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('accept EMFILE'));
    } finally {
      prebuffer.stop();
    }
  });

  describe('with a running camera stream', () => {
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    const frame = (name: string, flags = NON_SYNC, track = 1) =>
      Buffer.concat([moof(track, flags), box('mdat', Buffer.from(name))]);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
    let prebuffer: HksvPrebuffer;
    let camera: Socket;
    let now: number;

    /** Sends camera output to the prebuffer the way its ffmpeg would. */
    async function send(at: number, ...data: Buffer[]): Promise<void> {
      now = at;
      camera.write(Buffer.concat(data));
      await settle();
    }

    /** Plays the part of the ffmpeg given the input args. */
    async function read(input: string[] | null): Promise<{ socket: Socket; text: () => string }> {
      const port = Number(new URL(input![input!.length - 1]).port);
      const chunks: Buffer[] = [];
      const socket = connect(port, '127.0.0.1');
      socket.on('data', (chunk) => chunks.push(chunk));
      await settle();
      return { socket, text: () => (Buffer.concat(chunks).toString('latin1').match(/ftyp|moov|<\w+>/g) ?? []).join(' ') };
    }

    beforeEach(async () => {
      now = 100_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
      prebuffer = new HksvPrebuffer(() => 'rtsp://user:pass@camera/', 'Garage', log);
      (spawn as unknown as jest.Mock).mockClear();
      await prebuffer.start();
      const args = (spawn as unknown as jest.Mock).mock.calls[0][1] as string[];
      camera = connect(Number(new URL(args[args.length - 1]).port), '127.0.0.1');
      await settle();
    });

    afterEach(() => {
      camera.destroy();
      prebuffer.stop();
      jest.restoreAllMocks();
    });

    test('writes one frame per fragment without the option that loses audio', () => {
      const args = (spawn as unknown as jest.Mock).mock.calls[0][1] as string[];
      expect(args[args.indexOf('-frag_duration') + 1]).toBe('1');
      expect(args.join(' ')).not.toContain('frag_every_frame');
    });

    test('does not trust the camera\'s clock', () => {
      const args = (spawn as unknown as jest.Mock).mock.calls[0][1] as string[];
      expect(args[args.indexOf('-use_wallclock_as_timestamps') + 1]).toBe('1');
      expect(args.indexOf('-use_wallclock_as_timestamps')).toBeLessThan(args.indexOf('-i'));
    });

    test('keeps ffmpeg from aborting when the audio starts before the video', () => {
      const args = (spawn as unknown as jest.Mock).mock.calls[0][1] as string[];
      expect(args[args.indexOf('-avoid_negative_ts') + 1]).toBe('disabled');
      expect(Number(args[args.indexOf('-output_ts_offset') + 1])).toBeGreaterThan(0);
      expect(args[args.indexOf('-movflags') + 1]).toContain('frag_discont');
    });

    test('waits for the first keyframe of a connection being made instead of asking for another', async () => {
      const pending = prebuffer.getInput(4000);
      await send(100_000, ftyp, moov, frame('<p0>'));
      expect(prebuffer.getLatestKeyframe()).toBeNull();
      expect(prebuffer.videoCodec).toBe('h264');

      await send(100_100, frame('<k1>', SYNC));
      const recording = await read(await pending);
      expect(recording.text()).toBe('ftyp moov <k1>');
      recording.socket.destroy();
    });

    test('offers no input once the connection fails, so callers can try the camera directly', async () => {
      const pending = prebuffer.getInput(4000);
      await settle();
      (spawn as unknown as jest.Mock).mock.results[0].value.emit('exit', 1, null);
      expect(await pending).toBeNull();
      expect(await prebuffer.getInput(4000)).toBeNull();
    });

    test('live view starts at the latest keyframe, recordings cover the whole pre-roll', async () => {
      await send(100_000, ftyp, moov, frame('<k1>', SYNC), frame('<p1>'));
      await send(103_000, frame('<k2>', SYNC), frame('<a2>', SYNC, 2), frame('<p2>'));
      await send(106_000, frame('<k3>', SYNC), frame('<p3>'));

      const live = await read(await prebuffer.getInput(0));
      const recording = await read(await prebuffer.getInput(4000));
      await send(106_100, frame('<p4>'));

      expect(live.text()).toBe('ftyp moov <k3> <p3> <p4>');
      expect(recording.text()).toBe('ftyp moov <k1> <p1> <k2> <a2> <p2> <k3> <p3> <p4>');
      live.socket.destroy();
      recording.socket.destroy();
    });

    test('measures the time between the camera\'s keyframes', async () => {
      await send(100_000, ftyp, moov, frame('<k1>', SYNC));
      expect(prebuffer.keyframeIntervalMs).toBeNull();
      await send(102_000, frame('<k2>', SYNC));
      expect(prebuffer.keyframeIntervalMs).toBe(2_000);
    });

    test('drops keyframe groups the pre-roll no longer needs', async () => {
      await send(100_000, ftyp, moov, frame('<k1>', SYNC));
      await send(101_000, frame('<k2>', SYNC));
      await send(105_000, frame('<k3>', SYNC));

      const recording = await read(await prebuffer.getInput(4000));
      expect(recording.text()).toBe('ftyp moov <k2> <k3>');
      recording.socket.destroy();
    });

    test('a snapshot is just the init segment and latest keyframe', async () => {
      await send(100_000, ftyp, moov, frame('<k1>', SYNC), frame('<p1>'));
      expect(prebuffer.getLatestKeyframe()).toEqual(Buffer.concat([ftyp, moov, frame('<k1>', SYNC)]));
    });

    test('a stalled camera is not served as if it were live', async () => {
      await send(100_000, ftyp, moov, frame('<k1>', SYNC));
      now += 5_000;
      expect(prebuffer.getLatestKeyframe()).toBeNull();
      expect(await prebuffer.getInput(0)).toBeNull();
    });

    test('ends readers when the camera connection drops instead of leaving them waiting', async () => {
      await send(100_000, ftyp, moov, frame('<k1>', SYNC));
      const live = await read(await prebuffer.getInput(0));
      const closed = new Promise((resolve) => live.socket.once('close', resolve));

      (spawn as unknown as jest.Mock).mock.results[0].value.emit('exit', 1, null);
      await closed;
      expect(prebuffer.isReady()).toBe(false);
    });
  });

  test('keeps running when HKSV stops if live view wants it always on', async () => {
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    const prebuffer = new HksvPrebuffer(() => 'rtsp://user:pass@camera/', 'Garage', log, true);
    (spawn as unknown as jest.Mock).mockClear();
    await prebuffer.start();
    prebuffer.stop();
    expect((spawn as unknown as jest.Mock).mock.results[0].value.kill).not.toHaveBeenCalled();
    (prebuffer as unknown as { server: Server }).server.close();
  });

  test('waits for the camera\'s address, and uses the current one on every connection', async () => {
    const log = { debug: jest.fn(), error: jest.fn() } as unknown as Logging;
    let url: string | null = null;
    const prebuffer = new HksvPrebuffer(() => url, 'Garage', log, true);
    const spawnMock = spawn as unknown as jest.Mock;
    spawnMock.mockClear();
    const settle = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    };

    await prebuffer.start();
    expect(spawnMock).not.toHaveBeenCalled();
    await expect(prebuffer.waitUntilReady()).resolves.toBe(false);

    url = 'rtsp://10.0.0.7/';
    prebuffer.retryNow();
    await settle();
    expect(spawnMock.mock.calls[0][1]).toContain('rtsp://10.0.0.7/');

    url = 'rtsp://10.0.0.8/';
    spawnMock.mock.results[0].value.emit('exit', 1, null);
    prebuffer.retryNow();
    await settle();
    expect(spawnMock.mock.calls[1][1]).toContain('rtsp://10.0.0.8/');
    (prebuffer as unknown as { server: Server }).server.close();
  });
});
