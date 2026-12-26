// rtp.ts pulls in the ESM-only get-port, and no real sockets or ffmpeg are needed here.
jest.mock('../../src/utils/rtp', () => ({ reservePorts: jest.fn(), RtpSplitter: jest.fn() }));
jest.mock('execa', () => jest.fn(async () => ({ stdout: '', stderr: '' })));
jest.mock('../../src/utils/hksv-recording-delegate', () => ({ HksvRecordingDelegate: jest.fn() }));

import * as hap from '@homebridge/hap-nodejs';
import type { EZVIZAPI } from '../../src/api/ezviz-api';
import type { EZVIZPlatform } from '../../src/platform';
import { IPCamera } from '../../src/accessories/ip-camera';
import { HksvRecordingDelegate } from '../../src/utils/hksv-recording-delegate';

// Uses the real HAP-NodeJS services, since a fake one would accept a characteristic that
// doesn't belong to it.
test('recordings follow the audio setting HomeKit changes', () => {
  const accessory = new hap.Accessory('Garage', hap.uuid.generate('garage'));
  Object.assign(accessory, {
    context: {
      device: {
        Name: 'Garage',
        Type: 'Battery Camera', // no permanent stream to start
        DeviceInfo: { deviceSerial: 'SERIAL', deviceSubCategory: 'C6', channelNumber: 1 },
        HBConfig: { username: 'admin', code: 'ABCDEF' },
        Connection: { localIp: '192.168.1.50', localRtspPort: 554 },
        Switches: [],
      },
    },
  });
  const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  new IPCamera({} as EZVIZAPI, {
    api: { hap }, Service: hap.Service, Characteristic: hap.Characteristic, config: { enableHksv: true }, log,
  } as unknown as EZVIZPlatform, accessory as never);

  const isAudioActive = (HksvRecordingDelegate as unknown as jest.Mock).mock.calls[0][3] as () => boolean;
  const management = accessory.getService(hap.Service.CameraRecordingManagement)!;
  const operatingMode = accessory.getService(hap.Service.CameraOperatingMode)!;

  expect(isAudioActive()).toBe(false);
  management.updateCharacteristic(hap.Characteristic.RecordingAudioActive, 1);
  expect(isAudioActive()).toBe(true);
  expect(operatingMode.testCharacteristic(hap.Characteristic.RecordingAudioActive)).toBe(false);
});
