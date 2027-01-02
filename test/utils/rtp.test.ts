import { createSocket, Socket } from 'dgram';
import { reservePorts, RtpSplitter } from '../../src/utils/rtp';

describe('reservePorts', () => {
  test('returns consecutive ports that can be opened', async () => {
    const [first, second] = await reservePorts(2);
    expect(second).toBe(first + 1);
    const sockets = await Promise.all([first, second].map((port) => new Promise<Socket>((resolve, reject) => {
      const socket = createSocket('udp4');
      socket.once('error', reject);
      socket.bind(port, () => resolve(socket));
    })));
    sockets.forEach((socket) => socket.close());
  });

  test('never gives two live views starting together the same port', async () => {
    const ports = (await Promise.all(Array.from({ length: 60 }, (_, i) => reservePorts(1 + i % 2)))).flat();
    expect(new Set(ports).size).toBe(ports.length);
  });
});

describe('RtpSplitter', () => {
  const open = () => new Promise<Socket>((resolve) => {
    const socket = createSocket('udp4');
    socket.bind(0, '127.0.0.1', () => resolve(socket));
  });

  /** Sends packets to a splitter, and returns what it passed on to ffmpeg's RTCP port, waiting for `expected` of them. */
  async function passedOn(controllerAddress: string | undefined, packets: Buffer[], expected: number): Promise<Buffer[]> {
    const [rtcp, audio, sender] = await Promise.all([open(), open(), open()]);
    const received: Buffer[] = [];
    rtcp.on('message', (message) => received.push(message));
    const splitter = new RtpSplitter(0, rtcp.address().port, audio.address().port, controllerAddress);
    await new Promise<void>((resolve) => splitter.socket.once('listening', () => resolve()));
    // Chosen by the system: one reserved beforehand could be taken by another socket by now.
    const { port } = splitter.socket.address();
    for (const packet of packets) {
      await new Promise((resolve) => sender.send(packet, port, '127.0.0.1', resolve));
    }
    // The splitter looks up "localhost" for each packet, which can take a while on a busy computer.
    for (const deadline = Date.now() + 4_000; received.length < expected && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Time for any that shouldn't have been passed on.
    await new Promise((resolve) => setTimeout(resolve, 100));
    splitter.close();
    [rtcp, audio, sender].forEach((socket) => socket.close());
    return received;
  }

  const report = Buffer.from([0x81, 0xc9, 0, 1, 0, 0, 0, 1]);

  test('ignores packets too short to be valid, and keeps working', async () => {
    expect(await passedOn('127.0.0.1', [Buffer.alloc(0), Buffer.from([0x80]), report], 1)).toEqual([report]);
  });

  test('ignores packets from anyone but the controller', async () => {
    expect(await passedOn('10.0.0.2', [report], 0)).toEqual([]);
  });

  test('accepts any sender when the controller uses IPv6', async () => {
    expect(await passedOn('fe80::1', [report], 1)).toEqual([report]);
  });
});
