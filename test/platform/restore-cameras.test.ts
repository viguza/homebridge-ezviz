jest.mock('../../src/accessories/ip-camera', () => ({
  IPCamera: jest.fn().mockImplementation(function (this: object) {
    return Object.assign(this, {
      getMotionService: jest.fn(), startPolling: jest.fn(), onAddressChanged: jest.fn(), stop: jest.fn(),
    });
  }),
}));
jest.mock('../../src/accessories/camera-motion-sensor', () => ({ CameraMotionSensor: jest.fn() }));
jest.mock('../../src/utils/mqtt-client', () => ({ EzvizMqttClient: class {} }));
jest.mock('../../src/utils/ffmpeg', () => ({ checkFfmpegAvailability: jest.fn(async () => undefined) }));

import type { API, Logging } from 'homebridge';
import { EZVIZPlatform } from '../../src/platform';
import { EZVIZAPI } from '../../src/api/ezviz-api';
import { IPCamera } from '../../src/accessories/ip-camera';
import { DeviceTypes } from '../../src/utils/enums';
import { EZVIZConfig } from '../../src/types/config';

const created = IPCamera as unknown as jest.Mock;

function build(camera: object | null = {}) {
  const log = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const unregister = jest.fn();
  const update = jest.fn();
  const api = {
    hap: { Service: {}, Characteristic: {}, uuid: { generate: (input: string) => input } },
    on: jest.fn(),
    unregisterPlatformAccessories: unregister,
    updatePlatformAccessories: update,
  } as unknown as API;
  const cameras = camera ? [{ serial: 'A', username: 'admin', code: 'NEWCODE', ...camera }] : [];
  const platform = new EZVIZPlatform(log as unknown as Logging, {
    name: 'EZVIZ', cameras, securitySystem: { enabled: false },
  } as unknown as EZVIZConfig, api);
  const accessory = {
    UUID: 'A',
    displayName: 'Garage',
    context: {
      device: {
        UUID: 'A', Serial: 'A', Name: 'Garage', Type: DeviceTypes.IPC, DeviceInfo: { deviceSerial: 'A' },
        Connection: { localIp: '10.0.0.7' }, HBConfig: { serial: 'A', username: 'admin', code: 'OLDCODE' },
      },
    },
  };
  platform.configureAccessory(accessory as never);
  return { platform, accessory, unregister, update };
}

const listing = (serials: string[], localIp: string) => ({
  deviceInfos: serials.map((deviceSerial) => ({ deviceSerial, name: 'Garage', deviceCategory: 'IPC' })),
  CONNECTION: { A: { localIp } }, WIFI: {}, STATUS: {}, SWITCH: {}, P2P: {}, resourceInfos: [],
});

describe('cached cameras', () => {
  beforeEach(() => {
    created.mockClear();
    // Never answers, as when EZVIZ can't be reached.
    jest.spyOn(EZVIZPlatform.prototype, 'authenticateWithRetry').mockReturnValue(new Promise(() => undefined));
  });

  afterEach(() => jest.restoreAllMocks());

  test('are set up before Homebridge publishes them, without waiting for EZVIZ', () => {
    const { platform, accessory } = build();
    void platform.didFinishLaunching();
    // Homebridge goes on to publish as soon as the call returns.
    expect(created).toHaveBeenCalledTimes(1);
    expect(accessory.context.device.HBConfig.code).toBe('NEWCODE');
  });

  test('never have their verification code saved, and lose the one an older version saved', () => {
    const { platform, accessory, update } = build();
    void platform.didFinishLaunching();
    expect(update).toHaveBeenCalledWith([accessory]);
    expect(JSON.stringify(accessory.context)).not.toMatch(/OLDCODE|NEWCODE/);

    // Also when the camera is no longer in the config.
    const removed = build(null);
    void removed.platform.didFinishLaunching();
    expect(JSON.stringify(removed.accessory.context)).not.toContain('OLDCODE');
  });

  test.each([
    ['is no longer configured', null],
    ['has no verification code', { code: '' }],
    ['became a dual camera', { dualCamera: true }],
  ])('are left to discovery when one %s', (_name, config) => {
    void build(config).platform.didFinishLaunching();
    expect(created).not.toHaveBeenCalled();
  });

  test('are updated, not set up twice, once EZVIZ lists them', async () => {
    const { platform, accessory } = build();
    void platform.didFinishLaunching();
    const device = accessory.context.device;
    await platform.discoverDevices({ listDevices: async () => listing(['A'], '10.0.0.8') } as unknown as EZVIZAPI);

    expect(created).toHaveBeenCalledTimes(1);
    const camera = created.mock.instances[0] as jest.Mocked<IPCamera>;
    expect(accessory.context.device).toBe(device); // the camera reads its address from it
    expect(device.Connection.localIp).toBe('10.0.0.8');
    expect(camera.onAddressChanged).toHaveBeenCalledTimes(1);
    expect(camera.startPolling).toHaveBeenCalledTimes(1);
    clearInterval((platform as unknown as { deviceRefreshTimer: NodeJS.Timeout }).deviceRefreshTimer);
  });

  test('are stopped when they are gone from the account', async () => {
    const { platform, unregister } = build();
    void platform.didFinishLaunching();
    await platform.discoverDevices({ listDevices: async () => listing(['B'], '') } as unknown as EZVIZAPI);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect((created.mock.instances[0] as jest.Mocked<IPCamera>).stop).toHaveBeenCalledTimes(1);
  });
});
