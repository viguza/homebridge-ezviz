import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, Service } from 'homebridge';
import { SmartPlug } from './accessories/smart-plug.js';
import { IPCamera } from './accessories/ip-camera.js';
import { SecuritySystemAccessory } from './accessories/security-system.js';
import { RtspMonitor } from './utils/rtsp-monitor.js';
import {
  CameraMotionSensor,
  DEFAULT_MOTION_POLL_INTERVAL_S,
  MAX_MOTION_POLL_INTERVAL_S,
  MIN_MOTION_POLL_INTERVAL_S,
} from './accessories/camera-motion-sensor.js';
import { EzvizMqttClient } from './utils/mqtt-client.js';
import { checkFfmpegAvailability } from './utils/ffmpeg.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { EZVIZAPI } from './api/ezviz-api.js';
import { isRetryableError } from './api/ezviz-requests.js';
import { EZVIZConfig, CameraConfig } from './types/config.js';
import { Credentials } from './types/login.js';
import { DeviceTypes, CAMERA_DEVICE_TYPES } from './utils/enums.js';
import { setDeviceConfig } from './utils/device-config.js';
import { getCameraLocalIp } from './utils/rtsp-url.js';
import { ListDevicesResponse } from './types/devices.js';
import { DeviceData, AlarmSnapshot } from './types/data.js';

const MQTT_SELF_HEAL_INTERVAL_MS = 10 * 60_000;
const DEVICE_REFRESH_INTERVAL_MS = 60_000;

/**
 * EZVIZ Platform for Homebridge
 * Handles device discovery, authentication, and accessory management
 */
export class EZVIZPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  private readonly accessoriesToResave: PlatformAccessory[] = [];
  public readonly discoveredCacheUUIDs: string[] = [];
  private readonly motionSensors: Map<string, CameraMotionSensor[]> = new Map();
  private mqttClient: EzvizMqttClient | null = null;
  private mqttLifecycle: Promise<void> = Promise.resolve();
  private lastMqttSelfHealAt = 0;
  private pollIntervalSeconds: number | undefined;
  private ezvizAPI: EZVIZAPI | null = null;
  private rtspMonitor: RtspMonitor | null = null;
  private deviceRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private cameraDevices: DeviceData[] = [];
  private readonly cameras: Map<string, IPCamera> = new Map();
  // Latest alarm snapshot URL per device serial, used as a fast path for HomeKit
  // snapshot requests shortly after a motion event instead of a live RTSP grab.
  private readonly alarmSnapshots: Map<string, AlarmSnapshot> = new Map();

  constructor(
    public readonly log: Logging,
    public readonly config: EZVIZConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.api.on('didFinishLaunching', this.didFinishLaunching.bind(this));
    this.api.on('shutdown', () => this.rtspMonitor?.stop());
    this.log.debug('Finished initializing platform:', this.config.name);
  }

  /**
   * Called when Homebridge finishes launching
   * Handles authentication and device discovery
   */
  async didFinishLaunching(): Promise<void> {
    if (this.accessoriesToResave.length) {
      this.api.updatePlatformAccessories(this.accessoriesToResave.splice(0));
    }
    if (this.config.cameras?.length) {
      void checkFfmpegAvailability(this.log);
    }

    try {
      const ezvizAPI = new EZVIZAPI(this.config, this.log);
      this.ezvizAPI = ezvizAPI;
      this.restoreCameras(ezvizAPI);
      const credentials = await this.authenticateWithRetry(ezvizAPI);
      
      if (credentials) {
        // The MQTT push subscription is registered against the current sessionId, so it
        // must be re-established after every rotation — the 12h refresh below or a 401
        // mid-request — or it silently stops receiving pushes while the socket stays up.
        ezvizAPI.onSessionRefreshed = () => {
          void this.restartMqtt(ezvizAPI);
        };

        // Refresh session every 12 hours (uses refresh token, falls back to full re-auth).
        setInterval(async () => {
          this.log.debug('Refreshing EZVIZ session');
          try {
            await ezvizAPI.refreshSession();
          } catch (error) {
            this.log.error('Session refresh failed:', error);
          }
        }, 3600000 * 12);

        await this.discoverDevices(ezvizAPI);
        await this.restartMqtt(ezvizAPI);
      } else {
        this.log.error('Could not authenticate with EZVIZ API. Please check your credentials.');
      }
    } catch (error) {
      this.log.error('Error during platform initialization:', error);
    }

    this.log.debug('Executed didFinishLaunching callback');
  }

  /**
   * Authenticates with the EZVIZ API
   * @param ezvizAPI - The EZVIZ API instance
   * @returns Promise resolving to credentials or undefined if authentication fails
   * @throws if the failure looks transient (network unreachable, DNS not resolving yet,
   *         etc.) so authenticateWithRetry can retry instead of giving up permanently
   */
  async authenticate(ezvizAPI: EZVIZAPI): Promise<Credentials | undefined> {
    const region = this.config.region;
    const email = this.config.email;
    const password = this.config.password;

    if (!email || !password) {
      this.log.error('You must provide your email and password in config.json.');
      return;
    }

    if (!region) {
      this.log.error('You must provide your region in config.json.');
      return;
    }

    try {
      this.config.domain = await ezvizAPI.getDomain(region);
      const credentials = await ezvizAPI.authenticate();

      if (credentials) {
        this.log.info('Successfully authenticated with EZVIZ API');
      }

      return credentials;
    } catch (error) {
      if (isRetryableError(error)) {
        throw error;
      }
      this.log.error('Authentication failed:', error);
      return;
    }
  }

  /**
   * Wraps authenticate() with retry/backoff for startup, since a transient failure here
   * (most commonly: the host just rebooted after a power outage and its network isn't up
   * yet) would otherwise leave the plugin silently dead until Homebridge itself is
   * restarted again. Retries indefinitely on network-looking errors — the host may stay
   * offline for a while after a power event — but gives up immediately on a non-retryable
   * rejection (bad credentials, unsupported 2FA, missing config) since retrying can't fix
   * those.
   */
  async authenticateWithRetry(ezvizAPI: EZVIZAPI): Promise<Credentials | undefined> {
    const maxDelayMs = 5 * 60 * 1000;
    let delayMs = 15000;

    for (;;) {
      try {
        return await this.authenticate(ezvizAPI);
      } catch (error) {
        this.log.warn(
          `EZVIZ authentication failed, possibly because the network isn't up yet — retrying in ${Math.round(delayMs / 1000)}s:`,
          (error as Error).message ?? error,
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs = Math.min(delayMs * 2, maxDelayMs);
      }
    }
  }

  /**
   * Configures an accessory from cache
   * @param accessory - The accessory to configure
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
    // Older versions saved the camera's settings, verification code included, in the cache.
    if (accessory.context?.device?.HBConfig) {
      delete accessory.context.device.HBConfig;
      this.accessoriesToResave.push(accessory);
    }
  }

  /**
   * Sets up the cached cameras from what is already known about them. Homebridge publishes
   * cached accessories right after didFinishLaunching, so this has to run before anything
   * is awaited: a home hub reconnects at once, and until the camera is set up its request
   * to open the recording channel is answered but goes nowhere.
   */
  private restoreCameras(ezvizAPI: EZVIZAPI): void {
    for (const accessory of this.accessories.values()) {
      const device: DeviceData | undefined = accessory.context?.device;
      if (!device?.DeviceInfo || !CAMERA_DEVICE_TYPES.has(device.Type as DeviceTypes)) {
        continue;
      }
      const serial = device.DeviceInfo.deviceSerial;
      const config = this.config.cameras?.find((camera) => camera.serial === serial);
      const wasDual = device.Serial !== serial;
      if (!config || this.cameraConfigErrors(config) || wasDual !== Boolean(config.dualCamera)) {
        continue; // discovery decides what to do with it
      }
      setDeviceConfig(device, config);
      const camera = this.createAccessory(ezvizAPI, accessory, device.Type);
      if (camera instanceof IPCamera) {
        this.cameras.set(device.Serial, camera);
      }
    }
  }

  /**
   * Discovers and manages EZVIZ devices
   * @param ezvizAPI - The EZVIZ API instance
   */
  async discoverDevices(ezvizAPI: EZVIZAPI) {
    try {
      const devicesResponse = await this.listDevicesWithRetry(ezvizAPI);
      if (!devicesResponse) {
        this.log.error('No devices found or failed to retrieve device list');
        return;
      }
      
      const devices = this.extractDevicesData(devicesResponse);
      this.log.info(`Found ${devices.length} devices`);
      
      const cameraDevices: DeviceData[] = [];
      for (const found of devices) {
        let device = found;
        const existingAccessory = this.accessories.get(device.UUID);
        const restored = this.cameras.get(device.Serial);
        let created: SmartPlug | IPCamera | undefined;
        if (existingAccessory && restored) {
          // Already running: update the object it shares instead of setting it up again.
          device = existingAccessory.context.device;
          const before = getCameraLocalIp(device);
          Object.assign(device, found);
          if (getCameraLocalIp(device) !== before) {
            restored.onAddressChanged();
          }
          created = restored;
        } else if (existingAccessory) {
          this.log.debug(`Restoring existing ${device.Type} from cache: ${existingAccessory.displayName}`);
          existingAccessory.context.device = device;
          created = this.createAccessory(ezvizAPI, existingAccessory, device.Type);
        } else {
          this.log.info(`Adding new ${device.Type}: ${device.Name}`);
          const accessory = new this.api.platformAccessory(device.Name, device.UUID);
          accessory.context.device = device;
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
          created = this.createAccessory(ezvizAPI, accessory, device.Type);
        }

        this.discoveredCacheUUIDs.push(device.UUID);

        if (CAMERA_DEVICE_TYPES.has(device.Type as DeviceTypes) && created instanceof IPCamera) {
          this.cameras.set(device.Serial, created);
          cameraDevices.push(device);
          created.startPolling();
          this.createCameraMotionSensor(ezvizAPI, device, created);
        }
      }

      // RTSP check (general setting): one check per camera at each interval.
      this.cameraDevices = cameraDevices;
      if (this.cameraDevices.length && !this.deviceRefreshTimer) {
        this.deviceRefreshTimer = setInterval(() => this.refreshCameraDetails(ezvizAPI), DEVICE_REFRESH_INTERVAL_MS);
        this.deviceRefreshTimer.unref();
      }
      if (this.config.rtspCheck?.enabled && !this.rtspMonitor) {
        this.rtspMonitor = new RtspMonitor(this.log, this.config.rtspCheck, () => this.cameraDevices);
        this.rtspMonitor.start();
      }

      // Create a single alarm mode (security system) accessory, unless disabled in config.
      // When disabled, its UUID is not added to discoveredCacheUUIDs, so a cached one is removed below.
      const securityConfig = this.config.securitySystem ?? {};
      if (securityConfig.enabled !== false) {
        const alarmUuid = this.api.hap.uuid.generate('EZVIZ-AlarmMode');
        const existingAlarmAccessory = this.accessories.get(alarmUuid);

        if (existingAlarmAccessory) {
          this.log.debug('Restoring existing alarm mode accessory from cache');
          new SecuritySystemAccessory(ezvizAPI, this, existingAlarmAccessory, securityConfig);
        } else {
          this.log.info('Adding new alarm mode accessory');
          const alarmName = securityConfig.name?.trim() || 'Alarm Mode';
          const alarmAccessory = new this.api.platformAccessory(alarmName, alarmUuid);
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [alarmAccessory]);
          new SecuritySystemAccessory(ezvizAPI, this, alarmAccessory, securityConfig);
        }

        this.discoveredCacheUUIDs.push(alarmUuid);
      }

      // Removing an accessory loses its room and automations in HomeKit, so don't do it
      // on the word of an empty answer.
      if (!devicesResponse.deviceInfos.length && this.accessories.size) {
        this.log.warn('EZVIZ reported no devices at all, keeping the existing accessories');
        return;
      }

      // Remove accessories that are no longer available
      for (const [uuid, accessory] of this.accessories) {
        if (!this.discoveredCacheUUIDs.includes(uuid)) {
          this.log.info('Removing existing accessory from cache:', accessory.displayName);
          this.cameras.get(accessory.context?.device?.Serial)?.stop();
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        }
      }
    } catch (error) {
      this.log.error('Error discovering devices:', error);
    }
  }

  /**
   * The account's devices, retrying for as long as it takes. Nothing else would try again,
   * leaving every accessory unresponsive until Homebridge is restarted.
   */
  private async listDevicesWithRetry(ezvizAPI: EZVIZAPI): Promise<ListDevicesResponse | undefined> {
    for (let delayMs = 15_000; ; delayMs = Math.min(delayMs * 2, 5 * 60_000)) {
      try {
        return await ezvizAPI.listDevices();
      } catch (error) {
        this.log.warn(`Could not get the device list, retrying in ${Math.round(delayMs / 1000)}s:`, (error as Error).message);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Keeps what can change about a camera up to date: its address (a router may hand out
   * another one after a power cut) and its switches. The accessories share these objects.
   */
  private async refreshCameraDetails(ezvizAPI: EZVIZAPI): Promise<void> {
    let response: ListDevicesResponse | undefined;
    try {
      response = await ezvizAPI.listDevices();
    } catch {
      return; // already logged; the next refresh tries again
    }
    for (const device of this.cameraDevices) {
      const serial = device.DeviceInfo.deviceSerial;
      const before = getCameraLocalIp(device);
      device.Connection = response?.CONNECTION?.[serial] ?? device.Connection;
      device.Wifi = response?.WIFI?.[serial] ?? device.Wifi;
      device.Switches = response?.SWITCH?.[serial] ?? device.Switches;
      const address = getCameraLocalIp(device);
      if (address && address !== before) {
        this.log.info(`${device.Name} is now at ${address}${before ? ` (was ${before})` : ''}`);
        this.cameras.get(device.Serial)?.onAddressChanged();
      }
    }
  }

  /**
   * Creates the appropriate accessory based on device type
   * @param ezvizAPI - The EZVIZ API instance
   * @param accessory - The platform accessory
   * @param deviceType - The type of device
   * @returns The created accessory wrapper, or undefined if the type is unsupported
   */
  private createAccessory(ezvizAPI: EZVIZAPI, accessory: PlatformAccessory, deviceType: string): SmartPlug | IPCamera | undefined {
    try {
      if (deviceType === DeviceTypes.Socket) {
        return new SmartPlug(ezvizAPI, this, accessory);
      } else if (CAMERA_DEVICE_TYPES.has(deviceType as DeviceTypes)) {
        return new IPCamera(ezvizAPI, this, accessory);
      } else {
        this.log.warn(`Unsupported device type: ${deviceType}`);
        return undefined;
      }
    } catch (error) {
      this.log.error(`Error creating accessory for ${accessory.displayName}:`, error);
      return undefined;
    }
  }

  /**
   * Wires a CameraMotionSensor onto the Motion Sensor service the camera's own
   * CameraController already created and linked via `sensors.motion` — see
   * IPCamera.getMotionService. This replaces the previous design of a separate
   * "X Motion" accessory: existing installs will see that standalone accessory
   * disappear and motion reappear as part of the camera accessory, which means
   * any room assignment or automation built on the old accessory must be redone.
   */
  private createCameraMotionSensor(ezvizAPI: EZVIZAPI, device: DeviceData, camera: IPCamera) {
    // Dual cameras carry a channel-suffixed accessory serial (ABC123_1), but MQTT push
    // and the alarm history both report the bare device serial, so events must be
    // matched on that.
    const serial = device.DeviceInfo.deviceSerial;
    const service = camera.getMotionService();
    const interval = this.clampPollInterval(
      (device.HBConfig as CameraConfig | undefined)?.motionPollInterval,
      this.motionPollIntervalSeconds(),
      `motionPollInterval for ${device.Name}`,
    );
    const sensor = new CameraMotionSensor(ezvizAPI, this, service, serial, device.Name, interval);

    const sensors = this.motionSensors.get(serial) ?? [];
    sensors.push(sensor);
    this.motionSensors.set(serial, sensors);
  }

  /**
   * The platform-wide motion poll interval. Resolved once, so a bad value is only
   * reported once however many cameras use it.
   */
  private motionPollIntervalSeconds(): number {
    this.pollIntervalSeconds ??= this.clampPollInterval(
      this.config.motionPollInterval, DEFAULT_MOTION_POLL_INTERVAL_S, 'motionPollInterval',
    );
    return this.pollIntervalSeconds;
  }

  /**
   * Clamps a poll interval to the supported range, with a warning. Very short intervals
   * multiply requests to EZVIZ's cloud (one per camera per poll).
   */
  private clampPollInterval(configured: unknown, fallback: number, label: string): number {
    if (configured === undefined || configured === null) {
      return fallback;
    }
    if (typeof configured !== 'number' || !Number.isFinite(configured)) {
      this.log.warn(`${label} must be a number of seconds, using ${fallback}`);
      return fallback;
    }
    const seconds = Math.min(MAX_MOTION_POLL_INTERVAL_S, Math.max(MIN_MOTION_POLL_INTERVAL_S, Math.round(configured)));
    if (seconds !== configured) {
      this.log.warn(
        `${label} ${configured} is outside ${MIN_MOTION_POLL_INTERVAL_S}-${MAX_MOTION_POLL_INTERVAL_S} seconds, using ${seconds}`,
      );
    }
    return seconds;
  }

  /**
   * Routes an MQTT push alarm to every motion sensor registered for that device.
   * A dual camera has one sensor per lens sharing a single device serial.
   */
  private handleMqttAlarm(serial: string, pictureUrl?: string): void {
    const sensors = this.motionSensors.get(serial);
    if (!sensors?.length) {
      this.log.debug(`MQTT: no motion sensor for serial=${serial}, ignoring`);
      return;
    }
    // HomeKit asks for the notification's snapshot as soon as motion triggers, so the
    // picture has to be in place first. The push already names it.
    if (pictureUrl) {
      this.updateAlarmSnapshot(serial, pictureUrl, Date.now());
    }
    for (const sensor of sensors) {
      sensor.onMqttAlarm();
    }
    if (!pictureUrl) {
      this.refreshAlarmSnapshot(serial);
    }
  }

  /**
   * Fetches the freshest alarm snapshot for a device right after an MQTT push, so the
   * camera's next HomeKit snapshot request can serve it instead of a live RTSP grab.
   * Fire-and-forget: never blocks motion sensor triggering above.
   */
  private refreshAlarmSnapshot(serial: string): void {
    if (!this.ezvizAPI) {
      return;
    }
    this.ezvizAPI.getLatestAlarm(serial)
      .then((alarm) => {
        if (alarm?.picUrl) {
          this.updateAlarmSnapshot(serial, alarm.picUrl, alarm.time);
        }
      })
      .catch((error) => {
        this.log.debug(`Failed to refresh alarm snapshot for ${serial}:`, error);
      });
  }

  /**
   * Records the latest alarm snapshot URL for a device (called from the MQTT push
   * handler and from CameraMotionSensor's REST poll fallback). alarmTime is the alarm's
   * own occurrence time, not now — see AlarmSnapshot.
   */
  updateAlarmSnapshot(serial: string, url: string, alarmTime: number): void {
    this.alarmSnapshots.set(serial, { url, alarmTime });
  }

  /**
   * Returns the cached alarm snapshot for a device, if any, for StreamingDelegate's
   * snapshot-request fast path.
   */
  getAlarmSnapshot(serial: string): AlarmSnapshot | undefined {
    return this.alarmSnapshots.get(serial);
  }

  /**
   * Called by a motion sensor when the poll caught an alarm that MQTT never pushed. The
   * connection can stay up while EZVIZ stops delivering to it, so reconnect rather than
   * wait for the next 12h session refresh. Rate-limited, so a camera whose alarms never
   * arrive over MQTT can't keep the connection cycling.
   */
  handleMissedMqttAlarm(displayName: string): void {
    if (!this.mqttClient || !this.ezvizAPI) {
      return;
    }
    const now = Date.now();
    if (now - this.lastMqttSelfHealAt < MQTT_SELF_HEAL_INTERVAL_MS) {
      this.log.debug(`MQTT missed an alert for ${displayName}; reconnected recently, not reconnecting again yet`);
      return;
    }
    this.lastMqttSelfHealAt = now;
    this.log.info(`MQTT push missed a motion alert for ${displayName} (caught by polling); reconnecting MQTT`);
    void this.restartMqtt(this.ezvizAPI);
  }

  /**
   * Tears down and re-establishes the MQTT push connection, used after a session refresh
   * since the push subscription is registered against the sessionId active at connect
   * time — see startMqtt.
   */
  private restartMqtt(ezvizAPI: EZVIZAPI): Promise<void> {
    // Serialized so overlapping restarts can't each create a client and leak one.
    this.mqttLifecycle = this.mqttLifecycle.then(async () => {
      if (this.mqttClient) {
        this.mqttClient.stop();
        this.mqttClient = null;
      }
      await this.startMqtt(ezvizAPI);
    });
    return this.mqttLifecycle;
  }

  private async startMqtt(ezvizAPI: EZVIZAPI): Promise<void> {
    if (this.motionSensors.size === 0) {
      return;
    }
    try {
      const pushAddr = await ezvizAPI.getServiceUrls();
      const creds = this.config.credentials;
      if (!pushAddr || !creds?.username || !creds?.sessionId) {
        this.log.debug('MQTT: missing pushAddr or credentials, skipping');
        return;
      }
      this.mqttClient = new EzvizMqttClient(
        pushAddr,
        creds.sessionId,
        creds.username,
        (serial, pictureUrl) => this.handleMqttAlarm(serial, pictureUrl),
        this.log,
        creds.featureCode,
      );
      await this.mqttClient.connect();
      this.log.info('MQTT push connected — real-time alerts active, polling continues as fallback');
    } catch (error) {
      this.log.warn('MQTT push failed to connect, motion sensors will fall back to polling:', (error as Error).message);
    }
  }

  /**
   * Extracts device data from the API response
   * @param devicesResponse - The API response containing device information
   * @returns Array of processed device data
   */
  extractDevicesData(devicesResponse: ListDevicesResponse): DeviceData[] {
    const devices: DeviceData[] = [];

    for (const device of devicesResponse.deviceInfos) {
      const uuid = this.api.hap.uuid.generate(device.deviceSerial);

      const deviceType = DeviceTypes[device.deviceCategory as keyof typeof DeviceTypes];
      if (!deviceType) {
        this.log.error(`Device ${device.name} has an unsupported type ${device.deviceCategory} and will be skipped`);
        continue;
      }

      let deviceConfig;
      if (deviceType === DeviceTypes.Socket) {
        deviceConfig = this.config.plugs?.find((plug) => plug.serial === device.deviceSerial);
      } else if (CAMERA_DEVICE_TYPES.has(deviceType)) {
        deviceConfig = this.config.cameras?.find((camera) => camera.serial === device.deviceSerial);
        if (!deviceConfig) {
          this.log.info(`Camera ${device.name} (${device.deviceSerial}) is not configured and will be skipped`);
          continue;
        }
        const error = this.cameraConfigErrors(deviceConfig as CameraConfig);
        if (error) {
          this.log.info(`Device ${device.name} (${device.deviceSerial}) is not configured correctly and will be skipped: ${error}`);
          continue;
        }
      }

      // Check if this is a dual camera
      const isDualCamera = deviceType === DeviceTypes.IPC && !!(deviceConfig as CameraConfig)?.dualCamera;

      if (isDualCamera) {
        // Create two separate camera accessories for dual camera devices
        const cameraChannels = [
          { suffix: '1', channelNumber: 101 },
          { suffix: '2', channelNumber: 201 },
        ];

        for (const { suffix, channelNumber } of cameraChannels) {
          const deviceSerial = `${device.deviceSerial}_${suffix}`;
          const deviceUuid = this.api.hap.uuid.generate(deviceSerial);
          const deviceName = `${device.name} - Camera ${suffix}`;
          const deviceData = { ...device };
          deviceData.channelNumber = channelNumber;

          const data = {
            UUID: deviceUuid,
            Serial: deviceSerial,
            Name: deviceName,
            Type: deviceType,
            Connection: devicesResponse.CONNECTION[device.deviceSerial],
            Wifi: devicesResponse.WIFI?.[device.deviceSerial],
            Status: devicesResponse.STATUS[device.deviceSerial],
            Switches: devicesResponse.SWITCH[device.deviceSerial],
            P2P: devicesResponse.P2P[device.deviceSerial],
            ResourceInfo: devicesResponse.resourceInfos.find((resource) => resource.deviceSerial === device.deviceSerial),
            DeviceInfo: deviceData,
          } as DeviceData;

          devices.push(setDeviceConfig(data, deviceConfig));
        }
      } else {
        const data = {
          UUID: uuid,
          Serial: device.deviceSerial,
          Name: device.name,
          Type: deviceType,
          Connection: devicesResponse.CONNECTION[device.deviceSerial],
          Wifi: devicesResponse.WIFI?.[device.deviceSerial],
          Status: devicesResponse.STATUS[device.deviceSerial],
          Switches: devicesResponse.SWITCH[device.deviceSerial],
          P2P: devicesResponse.P2P[device.deviceSerial],
          ResourceInfo: devicesResponse.resourceInfos.find((resource) => resource.deviceSerial === device.deviceSerial),
          DeviceInfo: device,
        } as DeviceData;

        devices.push(setDeviceConfig(data, deviceConfig));
      }
    };

    return devices;
  }

  /**
   * Validates camera configuration
   * @param camera - The camera configuration to validate
   * @returns Error message if validation fails, empty string if valid
   */
  cameraConfigErrors(camera: CameraConfig): string {
    if (!camera.username) {
      return 'No Username';
    }
    if (!camera.code) {
      return 'No Verification Code';
    }
    return '';
  }
}
