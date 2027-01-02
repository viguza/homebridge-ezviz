import mqtt, { MqttClient } from 'mqtt';
import { httpRequest } from './http.js';
import { Logging } from 'homebridge';
import { EZVIZ_HOST_SUFFIXES, MQTT_APP_KEY, MQTT_APP_SECRET, MQTT_PORT } from '../api/ezviz-constants.js';

// Field order of the comma-separated "ext" payload from EZVIZ MQTT messages
const EXT_FIELD_NAMES = [
  'channel_type', 'time', 'device_serial', 'channel_no',
  'alert_type_code', 'default_pic_url', 'media_url_alt1',
  'media_url_alt2', 'resource_type', 'status_flag', 'file_id',
  'is_encrypted', 'picChecksum', 'is_dev_video', 'metadata',
  'msgId', 'image', 'device_name', 'reserved', 'sequence_number',
] as const;

const EXT_INT_FIELDS = new Set([
  'channel_type', 'channel_no', 'alert_type_code',
  'resource_type', 'status_flag', 'is_encrypted',
  'is_dev_video', 'sequence_number',
]);

export type MqttMessageCallback = (deviceSerial: string, pictureUrl?: string) => void;

/**
 * The picture address in a push, if it's one of EZVIZ's own over HTTPS. Pushes arrive over
 * an unencrypted connection, so one could be forged to make the plugin open any address, or
 * show any picture. Without one the plugin asks EZVIZ's API for it instead.
 */
export function trustedPictureUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) {
    return undefined;
  }
  const { protocol, hostname, username, password } = new URL(value);
  const trusted = protocol === 'https:' && !username && !password
    && EZVIZ_HOST_SUFFIXES.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
  return trusted ? value : undefined;
}

/**
 * Decodes a raw EZVIZ MQTT payload. `ext` normally arrives as a comma-separated string
 * whose fields are positional (see EXT_FIELD_NAMES) rather than a JSON object, so this
 * expands it into a named, typed record.
 */
export function decodeMqttPayload(payload: Buffer): Record<string, unknown> {
  const data = JSON.parse(payload.toString('utf-8')) as Record<string, unknown>;
  if (typeof data.ext === 'string') {
    const parts = data.ext.split(',');
    const ext: Record<string, unknown> = {};
    for (let i = 0; i < EXT_FIELD_NAMES.length; i++) {
      const name = EXT_FIELD_NAMES[i];
      let value: string | number | undefined = parts[i];
      if (value !== undefined && EXT_INT_FIELDS.has(name)) {
        const n = parseInt(value, 10);
        if (!isNaN(n)) {
          value = n;
        }
      }
      ext[name] = value;
    }
    data.ext = ext;
  }
  return data;
}

interface PushResponse {
  status?: number;
  data?: { clientId?: string };
}

export class EzvizMqttClient {
  private mqttClient: MqttClient | null = null;
  private clientId: string | null = null;
  private readonly topic = `${MQTT_APP_KEY}/#`;
  private onMessage: MqttMessageCallback;

  constructor(
    private readonly pushAddr: string,
    private readonly sessionId: string,
    private readonly username: string,
    onMessage: MqttMessageCallback,
    private readonly log: Logging,
    // Identifies this client to EZVIZ's push service: the same identity the session was
    // logged in with. Never a constant, or every user's plugin registers as one device.
    private readonly deviceId: string,
  ) {
    this.onMessage = onMessage;
  }

  async connect(): Promise<void> {
    this.clientId = await this.register();
    await this.startPush();
    this.connectMqtt();
  }

  stop(): void {
    this.stopPush().catch(() => undefined);
    if (this.mqttClient) {
      this.mqttClient.end(true);
      this.mqttClient = null;
    }
  }

  private async register(): Promise<string> {
    const auth = Buffer.from(`${MQTT_APP_KEY}:${MQTT_APP_SECRET}`).toString('base64');
    const response = await httpRequest<PushResponse>({
      method: 'POST',
      url: `https://${this.pushAddr}/v1/getClientId`,
      data: new URLSearchParams({
        appKey: MQTT_APP_KEY,
        clientType: '5',
        mac: this.deviceId,
        token: '123456',
        version: 'v1.3.0',
      }).toString(),
      headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    this.log.debug(`MQTT register response: status=${response.data?.status}`);
    if (response.data?.status !== 200) {
      throw new Error(`MQTT registration failed (status ${response.data?.status})`);
    }
    return response.data.data?.clientId as string;
  }

  private async startPush(): Promise<void> {
    const response = await httpRequest<PushResponse>({
      method: 'POST',
      url: `https://${this.pushAddr}/api/push/start`,
      data: new URLSearchParams({
        appKey: MQTT_APP_KEY,
        clientId: this.clientId!,
        clientType: '5',
        sessionId: this.sessionId,
        username: this.username,
        token: '123456',
      }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    this.log.debug(`MQTT startPush response: status=${response.data?.status}`);
    if (response.data?.status !== 200) {
      throw new Error(`MQTT push start failed (status ${response.data?.status})`);
    }
  }

  private async stopPush(): Promise<void> {
    if (!this.clientId) {
      return;
    }
    await httpRequest<PushResponse>({
      method: 'POST',
      url: `https://${this.pushAddr}/api/push/stop`,
      data: new URLSearchParams({
        appKey: MQTT_APP_KEY,
        clientId: this.clientId,
        clientType: '5',
        sessionId: this.sessionId,
        username: this.username,
      }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }).catch(() => undefined);
  }

  private connectMqtt(): void {
    const client = mqtt.connect(`mqtt://${this.pushAddr}:${MQTT_PORT}`, {
      clientId: this.clientId!,
      username: MQTT_APP_KEY,
      password: MQTT_APP_SECRET,
      protocolVersion: 4,
      clean: false,
      keepalive: 30,
      reconnectPeriod: 5000,
    });

    // mqtt.js reconnects on its own after a drop. Those reconnects are logged at info so
    // a normal log shows whether the connection was lost around when pushes stopped.
    let connectedBefore = false;
    client.on('connect', (connack) => {
      if (connectedBefore) {
        this.log.info(`MQTT reconnected (broker kept session: ${connack.sessionPresent ? 'yes' : 'no'})`);
      } else {
        this.log.debug(`MQTT connected (sessionPresent=${connack.sessionPresent})`);
      }
      connectedBefore = true;
      // With clean:false the broker may restore a stored session that already has our
      // subscription; re-subscribing is only needed for fresh sessions.
      if (!connack.sessionPresent) {
        client.subscribe(this.topic, { qos: 1 }, (err, granted) => {
          if (err) {
            this.log.error('MQTT subscribe error:', err.message);
          } else {
            this.log.debug('MQTT subscribed:', JSON.stringify(granted));
          }
        });
      }
    });

    client.on('message', (topic, payload) => {
      this.log.debug(`MQTT raw message: topic=${topic} bytes=${payload.length}`);
      try {
        const decoded = decodeMqttPayload(payload);
        const ext = decoded.ext as Record<string, unknown>;
        const serial = ext?.device_serial as string;
        if (!serial) {
          this.log.debug('MQTT message: no device_serial, ignoring');
          return;
        }
        // ext.time (field index 1) is an EZVIZ internal code, not a Unix timestamp.
        // MQTT is real-time push so Date.now() is the correct alarm time.
        const rawMsgId = ext?.msgId;
        const msgId = (typeof rawMsgId === 'string' && rawMsgId.trim() !== '')
          ? rawMsgId
          : serial;
        this.log.debug(`MQTT message: serial=${serial} alert_type_code=${ext?.alert_type_code} msgId=${msgId}`);
        this.onMessage(serial, trustedPictureUrl(ext?.default_pic_url));
      } catch (err) {
        // Not the error itself: JSON.parse's quotes the message, which has picture addresses.
        this.log.debug(`MQTT message could not be read (${(err as Error).name})`);
      }
    });

    client.on('error', (err) => {
      this.log.error('MQTT error:', err.message);
    });

    client.on('close', () => {
      this.log.debug('MQTT connection closed');
    });

    // Emitted once per outage (not on every failed retry), so this can't flood the log.
    client.on('offline', () => {
      this.log.info('MQTT connection lost, reconnecting');
    });

    this.mqttClient = client;
  }
}
