jest.mock('../../src/accessories/ip-camera', () => ({ IPCamera: class {} }));
jest.mock('../../src/utils/mqtt-client', () => ({ EzvizMqttClient: class {} }));

import type { API, Logging } from 'homebridge';
import { EZVIZPlatform } from '../../src/platform';
import { EZVIZAPI } from '../../src/api/ezviz-api';
import { EZVIZConfig } from '../../src/types/config';
import { DeviceData } from '../../src/types/data';

const flush = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

function build() {
  const log = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const unregister = jest.fn();
  const api = {
    hap: { Service: {}, Characteristic: {}, uuid: { generate: (input: string) => input } },
    on: jest.fn(),
    unregisterPlatformAccessories: unregister,
  } as unknown as API;
  const config = { name: 'EZVIZ', securitySystem: { enabled: false } } as unknown as EZVIZConfig;
  return { platform: new EZVIZPlatform(log as unknown as Logging, config, api), log, unregister };
}

const listing = (deviceInfos: unknown[] = []) => ({ deviceInfos, CONNECTION: {}, WIFI: {}, SWITCH: {} });

describe('device list', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('is asked for again when EZVIZ does not answer at startup', async () => {
    const { platform } = build();
    const listDevices = jest.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(listing());
    const discovery = platform.discoverDevices({ listDevices } as unknown as EZVIZAPI);
    await flush();
    expect(listDevices).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(15_000);
    await discovery;
    expect(listDevices).toHaveBeenCalledTimes(2);
  });

  test('coming back empty does not remove the accessories', async () => {
    const { platform, log, unregister } = build();
    platform.configureAccessory({ UUID: 'camera', displayName: 'Garage' } as never);
    await platform.discoverDevices({ listDevices: async () => listing() } as unknown as EZVIZAPI);
    expect(unregister).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no devices at all'));
  });

  test('updates a camera\'s address and switches, and tells it when the address changed', async () => {
    const { platform } = build();
    const device = {
      Name: 'Garage', Serial: 'A', DeviceInfo: { deviceSerial: 'A' }, Connection: { localIp: '10.0.0.7' }, Switches: [],
    } as unknown as DeviceData;
    const camera = { onAddressChanged: jest.fn() };
    const internals = platform as unknown as {
      cameraDevices: DeviceData[]; cameras: Map<string, unknown>; refreshCameraDetails(api: EZVIZAPI): Promise<void>;
    };
    internals.cameraDevices = [device];
    internals.cameras.set('A', camera);
    const refresh = (localIp: string) => internals.refreshCameraDetails({
      listDevices: async () => ({ ...listing(), CONNECTION: { A: { localIp } }, SWITCH: { A: [{ type: 21, enable: true }] } }),
    } as unknown as EZVIZAPI);

    await refresh('10.0.0.7');
    expect(device.Switches).toEqual([{ type: 21, enable: true }]);
    expect(camera.onAddressChanged).not.toHaveBeenCalled();
    await refresh('0.0.0.0'); // what EZVIZ reports while the camera is offline
    await refresh('10.0.0.8');
    expect(camera.onAddressChanged).toHaveBeenCalledTimes(1);
  });
});
