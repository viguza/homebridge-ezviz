import { PlatformConfig } from 'homebridge';
import { Credentials } from './login.js';
import type { RtspCheckSettings } from '../utils/rtsp-monitor.js';

export interface DeviceConfig {
  deviceName?: string;
  serial: string;
  code: string;
}

export type PlugConfig = DeviceConfig

export interface CameraConfig extends DeviceConfig {
  username: string;
  dualCamera?: boolean;
  /** Overrides the platform's motionPollInterval for this camera, in seconds. */
  motionPollInterval?: number;
}

export type SecuritySystemDefaultState = 'armedstay' | 'armedaway' | 'armednight' | 'disarmed';

/**
 * Security System (EZVIZ defence mode) settings, modelled on homebridge-virtual-accessories.
 * EZVIZ only has two usable states (off/on); HomeKit has four. Home + Disarmed map to off,
 * Away maps to Away mode and Night to Sleep mode (both on). Without a change, polls keep the exact
 * HomeKit state; a change made in EZVIZ restores the last HomeKit state used on that side (stateful,
 * default) or the EZVIZ-native one.
 */
export interface SecuritySystemConfig {
  /** Expose the Security System accessory (default true). */
  enabled?: boolean;
  /** Accessory name in HomeKit (default "Alarm Mode"). */
  name?: string;
  /** Offer Night mode in HomeKit (default true). */
  hasNightMode?: boolean;
  /** Offer Home (Stay) in HomeKit (default true). When off, Home becomes Disarmed. */
  hasHomeMode?: boolean;
  /** HomeKit state used when there is no saved state (default "disarmed"). Never pushed to EZVIZ. */
  defaultState?: SecuritySystemDefaultState;
  /** Keep the HomeKit state across Homebridge restarts (default true). */
  accessoryIsStateful?: boolean;
  /** Seconds to wait before arming Away (0-60, default 0). */
  awayArmingDelay?: number;
  /** Seconds between EZVIZ alarm polls (15-300, default 60). */
  pollInterval?: number;
  /** How a change made in EZVIZ is shown in HomeKit (default "stateful"). */
  externalChangeMode?: 'stateful' | 'stateless';
  /** Stateless mode only: HomeKit state shown when EZVIZ is switched off outside HomeKit (default "disarmed"). */
  externalOffState?: 'disarmed' | 'armedstay';
  /** Raw EZVIZ defence mode written for "off" (default 1 = HOME_MODE). */
  ezvizOffMode?: number;
  /** Raw EZVIZ defence mode written for Night (default 3 = SLEEP_MODE, or 2 = AWAY_MODE). */
  ezvizNightMode?: number;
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
  /** Periodic check that RTSP is enabled on each camera. */
  rtspCheck?: RtspCheckSettings;
  /**
   * Seconds between REST polls of each camera's alarm history, the fallback for motion
   * events MQTT push doesn't deliver. Clamped to MIN/MAX_MOTION_POLL_INTERVAL_S.
   */
  motionPollInterval?: number;
  securitySystem?: SecuritySystemConfig;
}
