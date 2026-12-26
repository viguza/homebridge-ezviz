import { PlatformConfig } from 'homebridge';
import { Credentials } from './login.js';

export interface DeviceConfig {
  deviceName?: string;
  serial: string;
  code: string;
}

export type PlugConfig = DeviceConfig

export interface CameraConfig extends DeviceConfig {
  username: string;
  dualCamera?: boolean;
}

export interface EZVIZConfig extends PlatformConfig {
  region: number;
  email: string;
  password: string;
  credentials: Credentials;
  domain: string;
  cameras?: Array<CameraConfig>;
  plugs?: Array<PlugConfig>;
  /**
   * Enables HomeKit Secure Video recording for every camera. Off by default: it runs a
   * continuous background ffmpeg prebuffer process per camera and requires a HomeKit Hub
   * (Apple TV/HomePod) plus iCloud+ storage, so it isn't something every install wants.
   */
  enableHksv?: boolean;
  /**
   * Keeps a stream open to every regular IP camera (not battery models or doorbells) so live view and snapshots start
   * immediately. Off by default since it uses constant network traffic; with HKSV
   * recording on, the same buffer already runs and is used either way.
   */
  fastLiveView?: boolean;
  /**
   * Seconds between REST polls of each camera's alarm history, the fallback for motion
   * events MQTT push doesn't deliver. Clamped to MIN/MAX_MOTION_POLL_INTERVAL_S.
   */
  motionPollInterval?: number;
}