import { createSocket } from 'dgram';
import { isIPv4 } from 'net';

// Ports are free again until ffmpeg opens them, so remember the ones just handed out:
// another live view starting at the same time must not get them too.
const RECENT_PORT_MS = 30_000;
// The shortest valid packet: an RTCP one with just its header and sender.
const MIN_PACKET_BYTES = 8;
const recentPorts = new Map<number, number>();

/** Opens a UDP port for a moment and returns its number, or null if it's taken. 0 picks a free one. */
function tryPort(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    socket.once('error', () => {
      socket.close();
      resolve(null);
    });
    socket.bind(port, () => {
      const free = socket.address().port;
      socket.close(() => resolve(free));
    });
  });
}

function getPayloadType(message: Buffer): number {
  return message.readUInt8(1) & 0x7f;
}

function isRtpMessage(message: Buffer): boolean {
  const payloadType = getPayloadType(message);
  return payloadType > 90 || payloadType === 0;
}

export class RtpSplitter {
  public readonly socket = createSocket('udp4');

  /**
   * @param controllerAddress - The only address packets are accepted from. The port is open
   *   to the whole network while a live view is.
   */
  constructor(serverPort: number, audioRTCPPort: number, returnAudioPort: number, controllerAddress?: string) {
    // emits when any error occurs
    const socket = this.socket;
    socket.on('error', (error) => {
      console.log('Error: ' + error);
      socket.close();
    });

    // emits on new datagram msg
    socket.on('message', (msg, sender) => {
      // An exception in here would take all of Homebridge down.
      if (msg.length < MIN_PACKET_BYTES) {
        return;
      }
      if (controllerAddress && isIPv4(controllerAddress) && sender.address !== controllerAddress) {
        return;
      }
      if (isRtpMessage(msg)) {
        if (msg.length > 50) {
          socket.send(msg, returnAudioPort, 'localhost');
        } else {
          socket.send(msg, audioRTCPPort, 'localhost');
        }
      } else {
        socket.send(msg, audioRTCPPort, 'localhost');
        // Send RTCP to return audio as a heartbeat
        socket.send(msg, returnAudioPort, 'localhost');
      }
    });

    socket.bind(serverPort);
  }

  close(): void {
    this.socket.close();
  }
}

// Need to reserve ports in sequence because ffmpeg uses the next port up by default.  If it's taken, ffmpeg will error
export async function reservePorts(count = 1): Promise<Array<number>> {
  const now = Date.now();
  for (const [port, time] of recentPorts) {
    if (now - time > RECENT_PORT_MS) {
      recentPorts.delete(port);
    }
  }

  for (let attempt = 0; attempt < 100; attempt++) {
    const first = await tryPort(0);
    if (first === null) {
      continue;
    }
    const ports = Array.from({ length: count }, (_, i) => first + i);
    if (ports.some((port) => port > 65535 || recentPorts.has(port))) {
      continue;
    }
    // Claim them before checking the rest, which gives other calls a chance to run.
    ports.forEach((port) => recentPorts.set(port, now));
    const others = await Promise.all(ports.slice(1).map(tryPort));
    if (others.every((port) => port !== null)) {
      return ports;
    }
    ports.forEach((port) => recentPorts.delete(port));
  }
  throw new Error('No free UDP ports for the live view');
}
