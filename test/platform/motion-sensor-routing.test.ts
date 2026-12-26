// The camera accessory pulls in the streaming delegate, which depends on the
// ESM-only `get-port`. Stubbing it keeps this suite to the platform's routing logic.
// The fake still implements getMotionService (real IPCamera's linking entry point)
// so CameraMotionSensor has a service to drive, matching production wiring.
jest.mock('../../src/accessories/ip-camera', () => ({
  IPCamera: class {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(private ezvizAPI: unknown, private platform: any, private accessory: any) {}

    getMotionService() {
      return this.accessory.getService(this.platform.Service.MotionSensor) ||
        this.accessory.addService(this.platform.Service.MotionSensor);
    }
  },
}));
jest.mock('../../src/utils/mqtt-client', () => ({ EzvizMqttClient: class {} }));

import type { API, Logging } from 'homebridge';
import { EZVIZPlatform } from '../../src/platform';
import { EZVIZAPI } from '../../src/api/ezviz-api';
import { EZVIZConfig } from '../../src/types/config';
import { ListDevicesResponse } from '../../src/types/devices';
import { CAMERA_DEVICE_TYPES, DeviceTypes } from '../../src/utils/enums';

/**
 * Motion events arrive keyed by the bare device serial, while a dual camera's
 * accessories carry a channel-suffixed serial. These tests pin the mapping between
 * the two so a suffixed serial can never again swallow every motion event.
 *
 * As of the linked-service change, the motion service lives on the camera's own
 * accessory rather than a separate one — CameraMotionSensor sets the service's Name
 * characteristic to distinguish it (e.g. "Front Door - Camera 1 Motion"), so the fake
 * service tracks that characteristic instead of using the accessory's own displayName.
 */

type Pushed = [string, string, unknown];

function buildHarness(extraConfig: Record<string, unknown> = {}) {
  const pushed: Pushed[] = [];
  const registered: string[] = [];

  const makeService = (initialName: string) => {
    const service = {
      displayName: initialName,
      setCharacteristic(characteristic: string, value: unknown) {
        if (characteristic === 'N') {
          service.displayName = value as string;
        }
        return service;
      },
      getCharacteristic() {
        return { onGet() {
          return this;
        } };
      },
      updateCharacteristic(characteristic: string, value: unknown) {
        pushed.push([service.displayName, characteristic, value]);
      },
    };
    return service;
  };

  class FakeAccessory {
    displayName: string;
    UUID: string;
    context: Record<string, unknown> = {};
    private info = makeService('info');
    private motion: ReturnType<typeof makeService> | null = null;

    constructor(name: string, uuid: string) {
      this.displayName = name;
      this.UUID = uuid;
    }

    getService(service: string) {
      return service === 'Info' ? this.info : this.motion;
    }

    addService() {
      this.motion = makeService(this.displayName);
      return this.motion;
    }
  }

  const log = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logging;

  const api = {
    hap: {
      Service: { AccessoryInformation: 'Info', MotionSensor: 'Motion' },
      Characteristic: { Manufacturer: 'M', Model: 'Mo', SerialNumber: 'S', Name: 'N', MotionDetected: 'MotionDetected' },
      uuid: { generate: (input: string) => `uuid(${input})` },
    },
    on: jest.fn(),
    registerPlatformAccessories: (_p: string, _n: string, [accessory]: FakeAccessory[]) => {
      registered.push(accessory.displayName);
    },
    platformAccessory: FakeAccessory,
  } as unknown as API;

  const config = {
    name: 'EZVIZ',
    cameras: [
      { serial: 'DUAL001', username: 'u', code: 'c', dualCamera: true },
      { serial: 'BATT001', username: 'u', code: 'c' },
    ],
    ...extraConfig,
  } as unknown as EZVIZConfig;

  return { platform: new EZVIZPlatform(log, config, api), pushed, registered };
}

const deviceListResponse = {
  deviceInfos: [
    { deviceSerial: 'DUAL001', name: 'Front Door', deviceCategory: 'IPC', deviceSubCategory: 'x' },
    { deviceSerial: 'BATT001', name: 'Driveway', deviceCategory: 'BatteryCamera', deviceSubCategory: 'x' },
  ],
  CONNECTION: { DUAL001: {}, BATT001: {} },
  WIFI: {},
  STATUS: { DUAL001: {}, BATT001: {} },
  SWITCH: { DUAL001: [], BATT001: [] },
  P2P: { DUAL001: [], BATT001: [] },
  resourceInfos: [],
} as unknown as ListDevicesResponse;

// Mirrors platform.ts's discoverDevices loop: create the camera accessory first (as
// IPCamera, mocked above), then attach a linked motion sensor onto it. Every camera
// gets one — there's no config opt-in.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createSensors(platform: any) {
  const ezvizApi = { getLatestAlarm: jest.fn().mockResolvedValue(null) } as unknown as EZVIZAPI;
  const devices = platform.extractDevicesData(deviceListResponse);
  for (const device of devices) {
    const accessory = new platform.api.platformAccessory(device.Name, device.UUID);
    accessory.context.device = device;
    platform.api.registerPlatformAccessories('plugin', 'platform', [accessory]);
    const camera = platform.createAccessory(ezvizApi, accessory, device.Type);
    if (CAMERA_DEVICE_TYPES.has(device.Type as DeviceTypes)) {
      platform.createCameraMotionSensor(ezvizApi, device, camera);
    }
  }
  return devices;
}

describe('motion sensor event routing', () => {
  // CameraMotionSensor schedules a poll interval and a motion auto-clear timeout; fake
  // timers keep those from holding the test process open.
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test('dual camera accessories keep a channel-suffixed serial', () => {
    const { platform } = buildHarness();
    const devices = createSensors(platform);

    expect(devices.map((d: { Serial: string }) => d.Serial)).toEqual(['DUAL001_1', 'DUAL001_2', 'BATT001']);
  });

  test('sensors are keyed on the bare device serial that events carry', () => {
    const { platform } = buildHarness();
    createSensors(platform);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sensors = (platform as any).motionSensors;
    expect([...sensors.keys()]).toEqual(['DUAL001', 'BATT001']);
    expect(sensors.get('DUAL001')).toHaveLength(2);
    expect(sensors.get('BATT001')).toHaveLength(1);
  });

  test('an MQTT alarm triggers every lens of a dual camera', () => {
    const { platform, pushed } = buildHarness();
    createSensors(platform);
    pushed.length = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (platform as any).handleMqttAlarm('DUAL001');

    expect(pushed).toEqual([
      ['Front Door - Camera 1 Motion', 'MotionDetected', true],
      ['Front Door - Camera 2 Motion', 'MotionDetected', true],
    ]);
  });

  test('battery cameras get a linked motion service and receive alarms', () => {
    const { platform, pushed, registered } = buildHarness();
    createSensors(platform);
    // Only the camera accessory itself is registered — motion no longer gets its own.
    expect(registered).toContain('Driveway');
    expect(registered).not.toContain('Driveway Motion');

    pushed.length = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (platform as any).handleMqttAlarm('BATT001');

    expect(pushed).toEqual([['Driveway Motion', 'MotionDetected', true]]);
  });

  test('polling uses the bare serial so alarm history can match it', () => {
    const { platform } = buildHarness();
    createSensors(platform);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const serials = [...(platform as any).motionSensors.values()]
      .flat()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((sensor: any) => sensor.serial);
    expect(serials).toEqual(['DUAL001', 'DUAL001', 'BATT001']);
  });

  test('an alarm for an unknown serial is ignored without throwing', () => {
    const { platform, pushed } = buildHarness();
    createSensors(platform);
    pushed.length = 0;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => (platform as any).handleMqttAlarm('UNKNOWN')).not.toThrow();
    expect(pushed).toHaveLength(0);
  });
});

describe('EZVIZPlatform alarm pictures', () => {
  test('a pushed picture is in place before motion triggers, without an alarm-history lookup', () => {
    const { platform } = buildHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = platform as any;
    internals.ezvizAPI = { getLatestAlarm: jest.fn().mockResolvedValue(null) };
    let atTrigger: string | undefined;
    internals.motionSensors.set('BATT001', [{ onMqttAlarm: () => {
      atTrigger = platform.getAlarmSnapshot('BATT001')?.url;
    } }]);

    internals.handleMqttAlarm('BATT001', 'https://pic');
    expect(atTrigger).toBe('https://pic');
    expect(internals.ezvizAPI.getLatestAlarm).not.toHaveBeenCalled();

    internals.handleMqttAlarm('BATT001');
    expect(internals.ezvizAPI.getLatestAlarm).toHaveBeenCalledWith('BATT001');
  });
});

describe('EZVIZPlatform MQTT self-heal', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function connectedPlatform(): any {
    const { platform } = buildHarness();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = platform as any;
    internals.mqttClient = { stop: jest.fn() };
    internals.ezvizAPI = {};
    internals.restartMqtt = jest.fn().mockResolvedValue(undefined);
    return internals;
  }

  afterEach(() => {
    jest.useRealTimers();
  });

  test('reconnects MQTT when a sensor reports a missed alert', () => {
    const platform = connectedPlatform();

    platform.handleMissedMqttAlarm('Driveway');

    expect(platform.restartMqtt).toHaveBeenCalledTimes(1);
    expect(platform.log.info).toHaveBeenCalledWith(expect.stringContaining('missed a motion alert for Driveway'));
  });

  test('reconnects at most once every 10 minutes', () => {
    jest.useFakeTimers();
    const platform = connectedPlatform();

    platform.handleMissedMqttAlarm('Driveway');
    jest.advanceTimersByTime(9 * 60_000);
    platform.handleMissedMqttAlarm('Front Door');
    expect(platform.restartMqtt).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(60_000);
    platform.handleMissedMqttAlarm('Front Door');
    expect(platform.restartMqtt).toHaveBeenCalledTimes(2);
  });

  test('does nothing when MQTT is not running', () => {
    const platform = connectedPlatform();
    platform.mqttClient = null;

    platform.handleMissedMqttAlarm('Driveway');

    expect(platform.restartMqtt).not.toHaveBeenCalled();
  });
});

describe('EZVIZPlatform motion poll interval', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function intervalFor(motionPollInterval: unknown): { seconds: number; platform: any } {
    const { platform } = buildHarness(motionPollInterval === undefined ? {} : { motionPollInterval });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = platform as any;
    return { seconds: internals.motionPollIntervalSeconds(), platform: internals };
  }

  test('defaults to 30 seconds without a warning', () => {
    const { seconds, platform } = intervalFor(undefined);
    expect(seconds).toBe(30);
    expect(platform.log.warn).not.toHaveBeenCalled();
  });

  test('uses a configured value inside the range', () => {
    const { seconds, platform } = intervalFor(5);
    expect(seconds).toBe(5);
    expect(platform.log.warn).not.toHaveBeenCalled();
  });

  test('clamps values outside 5-300 seconds and warns once', () => {
    const low = intervalFor(1);
    expect(low.seconds).toBe(5);
    low.platform.motionPollIntervalSeconds();
    expect(low.platform.log.warn).toHaveBeenCalledTimes(1);

    expect(intervalFor(1000).seconds).toBe(300);
  });

  test('falls back to the default for a non-numeric value', () => {
    const { seconds, platform } = intervalFor('fast');
    expect(seconds).toBe(30);
    expect(platform.log.warn).toHaveBeenCalledWith(expect.stringContaining('must be a number'));
  });

  test('passes the interval to every motion sensor', () => {
    jest.useFakeTimers();
    try {
      const { platform } = buildHarness({ motionPollInterval: 10 });
      createSensors(platform);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sensors = [...(platform as any).motionSensors.values()].flat();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (sensors[0] as any).api;
      (api.getLatestAlarm as jest.Mock).mockClear();

      jest.advanceTimersByTime(10_000);
      // One poll per sensor (two lenses + one battery camera).
      expect(api.getLatestAlarm).toHaveBeenCalledTimes(3);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sensors.forEach((sensor: any) => sensor.stopPolling());
    } finally {
      jest.useRealTimers();
    }
  });

  test('a camera can be polled more often than the others (#62)', () => {
    jest.useFakeTimers();
    try {
      const { platform } = buildHarness({
        cameras: [
          { serial: 'DUAL001', username: 'u', code: 'c', dualCamera: true },
          { serial: 'BATT001', username: 'u', code: 'c', motionPollInterval: 5 },
        ],
      });
      createSensors(platform);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sensors = [...(platform as any).motionSensors.values()].flat();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const getLatestAlarm = (sensors[0] as any).api.getLatestAlarm as jest.Mock;
      getLatestAlarm.mockClear();

      jest.advanceTimersByTime(30_000);
      const polls = (serial: string) => getLatestAlarm.mock.calls.filter(([polled]) => polled === serial).length;
      expect(polls('BATT001')).toBe(6);
      expect(polls('DUAL001')).toBe(2); // once per lens
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sensors.forEach((sensor: any) => sensor.stopPolling());
    } finally {
      jest.useRealTimers();
    }
  });
});
