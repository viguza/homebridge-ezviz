// rtp.ts pulls in the ESM-only get-port, and no real sockets or ffmpeg are needed here.
jest.mock('../../src/utils/rtp', () => ({ reservePorts: jest.fn(), RtpSplitter: jest.fn() }));
jest.mock('execa', () => jest.fn(async () => ({ stdout: '', stderr: '' })));
jest.mock('../../src/utils/hksv-recording-delegate', () => ({ HksvRecordingDelegate: jest.fn() }));

import * as hap from '@homebridge/hap-nodejs';
import type { EZVIZAPI } from '../../src/api/ezviz-api';
import type { EZVIZPlatform } from '../../src/platform';
import { IPCamera } from '../../src/accessories/ip-camera';
import { HksvRecordingDelegate } from '../../src/utils/hksv-recording-delegate';

const SAVED = 'ip-camera-test';

function configure(accessory: hap.Accessory, { enableHksv = true, privacySwitch = false } = {}): IPCamera {
  Object.assign(accessory, {
    context: {
      device: {
        Name: 'Garage',
        Type: 'Battery Camera', // no permanent stream to start
        DeviceInfo: { deviceSerial: 'SERIAL', deviceSubCategory: 'C6', channelNumber: 1 },
        HBConfig: { username: 'admin', code: 'ABCDEF' },
        Connection: { localIp: '192.168.1.50', localRtspPort: 554 },
        Switches: privacySwitch ? [{ type: 7, enable: false }] : [],
      },
    },
  });
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const camera = new IPCamera({ getSwitchState: async () => false } as unknown as EZVIZAPI, {
    api: { hap }, Service: hap.Service, Characteristic: hap.Characteristic, config: { enableHksv }, log,
  } as unknown as EZVIZPlatform, accessory as never);
  return camera;
}

/** What Homebridge does with a cached accessory when it restarts. */
function restart(accessory: hap.Accessory): hap.Accessory {
  return hap.Accessory.deserialize(JSON.parse(JSON.stringify(hap.Accessory.serialize(accessory))));
}

const services = (accessory: hap.Accessory) => accessory.services.map((s) => `${s.UUID}|${s.subtype ?? ''}`).sort();
const newCamera = () => new hap.Accessory('Garage', hap.uuid.generate(SAVED));

// These use the real HAP-NodeJS services, since fake ones would accept a characteristic
// that doesn't belong to them, and wouldn't restore saved ones the way HomeKit sees it.
test('recordings follow the audio setting HomeKit changes', () => {
  const accessory = newCamera();
  configure(accessory);

  const isAudioActive = (HksvRecordingDelegate as unknown as jest.Mock).mock.calls[0][3] as () => boolean;
  const management = accessory.getService(hap.Service.CameraRecordingManagement)!;
  const operatingMode = accessory.getService(hap.Service.CameraOperatingMode)!;

  expect(isAudioActive()).toBe(false);
  management.updateCharacteristic(hap.Characteristic.RecordingAudioActive, 1);
  expect(isAudioActive()).toBe(true);
  expect(operatingMode.testCharacteristic(hap.Characteristic.RecordingAudioActive)).toBe(false);
});

test.each([
  ['with HKSV', { enableHksv: true, privacySwitch: false }],
  ['with HKSV and a privacy switch', { enableHksv: true, privacySwitch: true }],
  ['with only a privacy switch', { enableHksv: false, privacySwitch: true }],
])('a camera %s keeps the same services after every restart', (_name, options) => {
  let accessory = newCamera();
  configure(accessory, options);
  const expected = services(accessory);
  expect(accessory.getService(hap.Service.CameraOperatingMode)).toBeDefined();

  for (let i = 0; i < 3; i++) {
    accessory = restart(accessory);
    // Taking the service off, even to put it back, can make HomeKit see a different one.
    const removed = jest.spyOn(accessory, 'removeService');
    configure(accessory, options);
    expect(removed).not.toHaveBeenCalled();
    expect(services(accessory)).toEqual(expected);
  }
});

test('the operating mode follows HKSV being turned on and off', () => {
  let accessory = newCamera();
  configure(accessory, { enableHksv: false, privacySwitch: true });
  const count = () => accessory.services.filter((s) => s.UUID === hap.Service.CameraOperatingMode.UUID).length;

  for (const enableHksv of [true, false, true]) {
    accessory = restart(accessory);
    configure(accessory, { enableHksv, privacySwitch: true });
    expect(count()).toBe(1);
    expect(Boolean(accessory.getService(hap.Service.CameraRecordingManagement))).toBe(enableHksv);
  }

  accessory = restart(accessory);
  configure(accessory, { enableHksv: false, privacySwitch: false });
  expect(count()).toBe(0);
});

test('the privacy switch is not asked for before signing in, and keeps its last state until then', async () => {
  let accessory = newCamera();
  configure(accessory, { privacySwitch: true });
  accessory.getService(hap.Service.CameraOperatingMode)!.updateCharacteristic(hap.Characteristic.HomeKitCameraActive, 0);
  accessory = restart(accessory);
  const camera = configure(accessory, { privacySwitch: true });
  const getSwitchState = jest.fn(async () => false);
  Object.assign(camera, { api: { getSwitchState } });
  expect(camera.getCameraActive()).toBe(false);

  camera.startPolling();
  camera.startPolling();
  expect(getSwitchState).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  await Promise.resolve();
  expect(camera.getCameraActive()).toBe(true);
  camera.stop();
});
