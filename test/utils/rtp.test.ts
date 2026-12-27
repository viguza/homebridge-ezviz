import { createSocket, Socket } from 'dgram';
import { reservePorts } from '../../src/utils/rtp';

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
