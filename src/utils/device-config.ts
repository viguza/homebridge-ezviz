import { DeviceConfig } from '../types/config.js';
import { DeviceData } from '../types/data.js';

/**
 * Gives a device its settings without them being saved. Homebridge writes each accessory's
 * context, which holds the device, to its cache on disk as JSON. That leaves out
 * non-enumerable properties, so the verification code stays in config.json only.
 */
export function setDeviceConfig(device: DeviceData, config: DeviceConfig | undefined): DeviceData {
  return Object.defineProperty(device, 'HBConfig', { value: config, enumerable: false, writable: true, configurable: true });
}
