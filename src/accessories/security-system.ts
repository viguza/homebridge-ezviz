import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { EZVIZPlatform } from '../platform.js';
import { EZVIZAPI } from '../api/ezviz-api.js';
import { DefenceMode } from '../utils/enums.js';
import { DEFAULT_GROUP_ID } from '../api/ezviz-constants.js';
import type { SecuritySystemConfig, SecuritySystemDefaultState } from '../types/config.js';

const DEFAULT_POLL_INTERVAL_S = 60;
const MIN_POLL_INTERVAL_S = 15;
const MAX_POLL_INTERVAL_S = 300;
const MAX_AWAY_ARMING_DELAY_S = 60;
/** Readings taken this soon after a HomeKit write may still show the old mode (EZVIZ cloud lag): ignored. */
export const WRITE_GRACE_MS = 30_000;
/** A change made outside HomeKit is applied only after this many consecutive identical readings. */
export const EXTERNAL_CHANGE_CONFIRMATIONS = 2;
/**
 * Hard limit for one HomeKit change (EZVIZ read + switch + read-back, each with their own timeouts/retries).
 * Past it, the change is treated as failed so HomeKit never stays on "Arming…/Disarming…".
 */
export const WRITE_TIMEOUT_MS = 45_000;
/** An external change contradicting a HomeKit write made less than this long ago is logged as a warning. */
const WRITE_CONTRADICTION_WINDOW_MS = 10 * 60_000;

/**
 * HomeKit SecuritySystem state values. Target and Current share the numbering for
 * STAY/AWAY/NIGHT; DISARM (target) and DISARMED (current) are both 3.
 */
export const HomeKitState = {
  STAY_ARM: 0,
  AWAY_ARM: 1,
  NIGHT_ARM: 2,
  DISARMED: 3,
} as const;
export type HomeKitStateValue = typeof HomeKitState[keyof typeof HomeKitState];

/** EZVIZ only offers two usable alarm states for the group defence mode: off and on. */
export enum EzvizArmState {
  OFF = 0,
  ON = 1,
}

const CONTEXT_KEY = 'securitySystem';

/** Persisted in accessory.context so the HomeKit-only nuance (Home vs Disarmed, Away vs Night) survives restarts. */
export interface PersistedSecurityState {
  state: HomeKitStateValue;
  /** Last HomeKit state used while EZVIZ was off (Home or Disarmed). */
  lastOffState: HomeKitStateValue;
  /** Last HomeKit state used while EZVIZ was on (Away or Night). */
  lastOnState: HomeKitStateValue;
}

export type ExternalChangeMode = 'stateful' | 'stateless';

/**
 * HomeKit state to show after a confirmed change made outside HomeKit.
 * - stateful (default): restore the last HomeKit state used on that side (off: Home/Disarmed, on: Away/Night).
 *   When EZVIZ itself tells Away and Night apart (nightIsDistinct), its answer is used for the on side.
 * - stateless: use the EZVIZ-native equivalent (Away mode -> Away, Sleep mode -> Night, off -> externalOffState).
 */
export function resolveExternalState(
  reading: { arm: EzvizArmState; native: HomeKitStateValue },
  mode: ExternalChangeMode,
  lastOffState: HomeKitStateValue,
  lastOnState: HomeKitStateValue,
  nightIsDistinct = false,
): HomeKitStateValue {
  if (mode === 'stateless' || (nightIsDistinct && reading.arm === EzvizArmState.ON)) {
    return reading.native;
  }
  return reading.arm === EzvizArmState.ON ? lastOnState : lastOffState;
}

/** Whether Away and Night use different EZVIZ modes, so a reading says which of the two is on. */
export function nightIsDistinct(cfg: ResolvedSecuritySystemConfig): boolean {
  return cfg.hasNightMode && cfg.ezvizNightMode === DefenceMode.SLEEP_MODE;
}

/** Raw EZVIZ mode written for a HomeKit state. */
export function homeKitStateToMode(state: HomeKitStateValue, cfg: ResolvedSecuritySystemConfig): DefenceMode {
  switch (state) {
  case HomeKitState.AWAY_ARM:
    return DefenceMode.AWAY_MODE;
  case HomeKitState.NIGHT_ARM:
    return cfg.ezvizNightMode;
  default:
    return cfg.ezvizOffMode;
  }
}

/** HomeKit -> EZVIZ: Home (0) and Disarmed (3) => OFF; Away (1) and Night (2) => ON. */
export function homeKitStateToEzviz(state: CharacteristicValue): EzvizArmState {
  return state === HomeKitState.AWAY_ARM || state === HomeKitState.NIGHT_ARM
    ? EzvizArmState.ON
    : EzvizArmState.OFF;
}

export function defaultStateToHomeKit(value: SecuritySystemDefaultState | undefined): HomeKitStateValue {
  switch (value) {
  case 'armedstay':
    return HomeKitState.STAY_ARM;
  case 'armedaway':
    return HomeKitState.AWAY_ARM;
  case 'armednight':
    return HomeKitState.NIGHT_ARM;
  case 'disarmed':
  default:
    return HomeKitState.DISARMED;
  }
}

const STATE_NAMES: Record<number, string> = {
  0: 'HOME (STAY_ARM)',
  1: 'AWAY_ARM',
  2: 'NIGHT_ARM',
  3: 'DISARMED',
};
export function stateName(state: number): string {
  return STATE_NAMES[state] ?? String(state);
}

/** Resolved configuration with defaults applied. */
export interface ResolvedSecuritySystemConfig {
  name: string;
  hasNightMode: boolean;
  /** Offer Home (Stay) in HomeKit. When off, Home becomes Disarmed (both are EZVIZ off). */
  hasHomeMode: boolean;
  defaultState: HomeKitStateValue;
  accessoryIsStateful: boolean;
  awayArmingDelay: number;
  pollInterval: number;
  ezvizOffMode: DefenceMode;
  ezvizNightMode: DefenceMode;
  /** How a confirmed change made outside HomeKit is shown in HomeKit. */
  externalChangeMode: ExternalChangeMode;
  /** HomeKit state shown when EZVIZ is switched off outside HomeKit (stateless mode only). */
  externalOffState: HomeKitStateValue;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : fallback;
}

export function resolveSecuritySystemConfig(config: SecuritySystemConfig = {}): ResolvedSecuritySystemConfig {
  const hasNightMode = config.hasNightMode ?? true;
  const hasHomeMode = config.hasHomeMode ?? true;
  let defaultState = defaultStateToHomeKit(config.defaultState);
  if (!hasNightMode && defaultState === HomeKitState.NIGHT_ARM) {
    defaultState = HomeKitState.AWAY_ARM;
  }
  if (!hasHomeMode && defaultState === HomeKitState.STAY_ARM) {
    defaultState = HomeKitState.DISARMED;
  }

  return {
    name: config.name?.trim() || 'Alarm Mode',
    hasNightMode,
    hasHomeMode,
    defaultState,
    accessoryIsStateful: config.accessoryIsStateful ?? true,
    awayArmingDelay: clampInt(config.awayArmingDelay ?? 0, 0, MAX_AWAY_ARMING_DELAY_S, 0),
    pollInterval: clampInt(
      config.pollInterval ?? DEFAULT_POLL_INTERVAL_S, MIN_POLL_INTERVAL_S, MAX_POLL_INTERVAL_S, DEFAULT_POLL_INTERVAL_S,
    ),
    // HOME_MODE is the only EZVIZ mode that really disarms (see CHANGELOG #45); UNSET_MODE shows as armed.
    ezvizOffMode: config.ezvizOffMode === DefenceMode.UNSET_MODE ? DefenceMode.UNSET_MODE : DefenceMode.HOME_MODE,
    ezvizNightMode: config.ezvizNightMode === DefenceMode.AWAY_MODE ? DefenceMode.AWAY_MODE : DefenceMode.SLEEP_MODE,
    externalChangeMode: config.externalChangeMode === 'stateless' ? 'stateless' : 'stateful',
    externalOffState: config.externalOffState === 'armedstay' && hasHomeMode
      ? HomeKitState.STAY_ARM : HomeKitState.DISARMED,
  };
}

/**
 * Classifies a raw EZVIZ reading. Returns undefined for a reading that cannot be trusted
 * (e.g. UNSET_MODE, which getDefenceMode also returns when the response has no mode field):
 * such a reading never changes anything.
 *
 * `native` is the stateless HomeKit equivalent, used only when EZVIZ was changed outside HomeKit.
 */
export function classifyDefenceMode(
  mode: DefenceMode,
  cfg: ResolvedSecuritySystemConfig,
): { arm: EzvizArmState; native: HomeKitStateValue } | undefined {
  if (mode === cfg.ezvizOffMode) {
    return { arm: EzvizArmState.OFF, native: cfg.externalOffState };
  }
  if (mode === DefenceMode.AWAY_MODE) {
    return { arm: EzvizArmState.ON, native: HomeKitState.AWAY_ARM };
  }
  if (mode === DefenceMode.SLEEP_MODE) {
    return { arm: EzvizArmState.ON, native: cfg.hasNightMode ? HomeKitState.NIGHT_ARM : HomeKitState.AWAY_ARM };
  }
  return undefined;
}

/**
 * Security System accessory for EZVIZ.
 * Exposes the EZVIZ group defence mode (off, away, sleep) as a 4-state HomeKit SecuritySystem.
 *
 * Rules:
 * - HomeKit change: written to EZVIZ (Home/Disarmed -> off, Away -> away, Night -> sleep); the exact HomeKit state is kept.
 * - No change anywhere: polls never modify either side (a poll agreeing with the HomeKit state keeps it exactly).
 * - EZVIZ change (EZVIZ app, schedule...): once confirmed by consecutive readings, HomeKit restores the
 *   last state used on that side (stateful, default), or takes the EZVIZ-native state (stateless).
 * - The plugin never writes to EZVIZ on its own (not at startup, not after a poll).
 */
export class SecuritySystemAccessory {
  private api: EZVIZAPI;
  private readonly securityService: Service;
  private readonly cfg: ResolvedSecuritySystemConfig;

  /** HomeKit state shown as Current (and Target when nothing is pending). */
  private state: HomeKitStateValue;
  private lastOffState: HomeKitStateValue;
  private lastOnState: HomeKitStateValue;

  /** Target requested by HomeKit but not yet applied (EZVIZ call running, or away arming delay). */
  private pendingTarget: HomeKitStateValue | undefined;
  private armingTimer: ReturnType<typeof setTimeout> | null = null;
  /** Identifies the latest HomeKit change: results of an older, superseded change are ignored. */
  private operationId = 0;

  /** Incremented on every write so an in-flight poll started before the write is discarded. */
  private writeSeq = 0;
  private lastWriteAt = 0;
  private lastWrittenArm: EzvizArmState | undefined;
  /** HomeKit changes are sent to EZVIZ one at a time, so an older one can't land after a newer one. */
  private writeQueue: Promise<void> = Promise.resolve();
  /** Mode of the last switch actually sent to EZVIZ, whether or not HomeKit still wanted it by then. */
  private lastSentMode: DefenceMode | undefined;

  /** Pending external change waiting for confirmation. */
  private candidateMode: DefenceMode | undefined;
  private candidateCount = 0;
  /** The first trusted reading after startup is applied without confirmation. */
  private initialSyncDone = false;

  private reachable = true;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    api: EZVIZAPI,
    private readonly platform: EZVIZPlatform,
    private readonly accessory: PlatformAccessory,
    config: SecuritySystemConfig = {},
  ) {
    this.api = api;
    this.cfg = resolveSecuritySystemConfig(config);
    const seeded = this.seedState();
    this.state = seeded.state;
    this.lastOffState = seeded.lastOffState;
    this.lastOnState = seeded.lastOnState;

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'EZVIZ')
      .setCharacteristic(this.platform.Characteristic.Model, 'Security System')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, 'EZVIZ-AlarmMode');

    // An accessory upgraded from the old alarm-mode Switch still carries that service.
    const staleSwitch = this.accessory.getService(this.platform.Service.Switch);
    if (staleSwitch) {
      this.accessory.removeService(staleSwitch);
    }

    this.securityService = this.accessory.getService(this.platform.Service.SecuritySystem) ||
      this.accessory.addService(this.platform.Service.SecuritySystem, this.cfg.name);

    this.securityService.setCharacteristic(this.platform.Characteristic.Name, this.cfg.name);

    this.applyValidValues();

    // Reads answer from cache so they never wait on the network (HomeKit drops reads > 9s).
    this.securityService.getCharacteristic(this.platform.Characteristic.SecuritySystemTargetState)
      .onSet(this.setTargetState.bind(this))
      .onGet(this.getTargetState.bind(this));

    this.securityService.getCharacteristic(this.platform.Characteristic.SecuritySystemCurrentState)
      .onGet(this.getCurrentState.bind(this));

    this.pushState();

    this.refreshState();
    this.refreshTimer = setInterval(() => this.refreshState(), this.cfg.pollInterval * 1000);
  }

  // ---------------------------------------------------------------- setup helpers

  private sanitize(state: HomeKitStateValue): HomeKitStateValue {
    if (!this.cfg.hasNightMode && state === HomeKitState.NIGHT_ARM) {
      return HomeKitState.AWAY_ARM;
    }
    if (!this.cfg.hasHomeMode && state === HomeKitState.STAY_ARM) {
      return HomeKitState.DISARMED;
    }
    return state;
  }

  private seedState(): PersistedSecurityState {
    const def = this.cfg.defaultState;
    const fallback: PersistedSecurityState = {
      state: def,
      lastOffState: homeKitStateToEzviz(def) === EzvizArmState.OFF ? def : HomeKitState.DISARMED,
      lastOnState: homeKitStateToEzviz(def) === EzvizArmState.ON ? def : HomeKitState.AWAY_ARM,
    };
    if (!this.cfg.accessoryIsStateful) {
      return fallback;
    }

    const saved = this.accessory.context?.[CONTEXT_KEY] as Partial<PersistedSecurityState> | undefined;
    const isValid = (v: unknown): v is HomeKitStateValue => v === 0 || v === 1 || v === 2 || v === 3;
    if (!saved || !isValid(saved.state)) {
      return fallback;
    }
    const state = this.sanitize(saved.state);
    const isOff = (v: unknown): v is HomeKitStateValue => isValid(v) && homeKitStateToEzviz(v) === EzvizArmState.OFF;
    const isOn = (v: unknown): v is HomeKitStateValue => isValid(v) && homeKitStateToEzviz(v) === EzvizArmState.ON;
    return {
      state,
      // Older saved data (no lastOff/lastOn) falls back to the current state on its side, then to the default.
      lastOffState: isOff(saved.lastOffState) ? this.sanitize(saved.lastOffState)
        : isOff(state) ? state : fallback.lastOffState,
      lastOnState: isOn(saved.lastOnState) ? this.sanitize(saved.lastOnState)
        : isOn(state) ? state : fallback.lastOnState,
    };
  }

  private applyValidValues(): void {
    const target = [HomeKitState.STAY_ARM, HomeKitState.AWAY_ARM, HomeKitState.NIGHT_ARM, HomeKitState.DISARMED]
      .filter((s) => this.cfg.hasNightMode || s !== HomeKitState.NIGHT_ARM)
      .filter((s) => this.cfg.hasHomeMode || s !== HomeKitState.STAY_ARM);
    // Current also allows ALARM_TRIGGERED (4), even though this plugin does not set it.
    const current = [...target, 4];

    this.securityService.getCharacteristic(this.platform.Characteristic.SecuritySystemTargetState)
      .setProps({ validValues: target });
    this.securityService.getCharacteristic(this.platform.Characteristic.SecuritySystemCurrentState)
      .setProps({ validValues: current });
  }

  // ---------------------------------------------------------------- state management

  /** Records the HomeKit state chosen on its side (off: Home/Disarmed, on: Away/Night). */
  private rememberSide(state: HomeKitStateValue): void {
    if (homeKitStateToEzviz(state) === EzvizArmState.ON) {
      this.lastOnState = state;
    } else {
      this.lastOffState = state;
    }
  }

  private commitState(state: HomeKitStateValue): void {
    this.state = state;
    this.rememberSide(state);
    this.persist();
    this.pushState();
  }

  private pushState(): void {
    this.securityService.updateCharacteristic(this.platform.Characteristic.SecuritySystemCurrentState, this.state);
    this.securityService.updateCharacteristic(
      this.platform.Characteristic.SecuritySystemTargetState,
      this.pendingTarget ?? this.state,
    );
  }

  private persist(): void {
    if (!this.cfg.accessoryIsStateful) {
      return;
    }
    const value: PersistedSecurityState = {
      state: this.state,
      lastOffState: this.lastOffState,
      lastOnState: this.lastOnState,
    };
    this.accessory.context[CONTEXT_KEY] = value;
    // Write the Homebridge accessory cache now rather than only at shutdown (a crash would lose it).
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }

  private resetCandidate(): void {
    this.candidateMode = undefined;
    this.candidateCount = 0;
  }

  private cancelPendingArming(): void {
    if (this.armingTimer) {
      clearTimeout(this.armingTimer);
      this.armingTimer = null;
    }
    this.pendingTarget = undefined;
  }

  // ---------------------------------------------------------------- HomeKit handlers

  /**
   * HomeKit set. Answers HomeKit immediately and does the EZVIZ work in the background:
   * EZVIZ calls (with retries) can take longer than HomeKit's ~10s write limit. While the work
   * runs, HomeKit shows "Arming…/Disarming…" (Target = requested, Current = previous). It always
   * ends with Current = Target on success, or Target pushed back to the real state on failure,
   * so the tile never stays on "Disarming…".
   */
  async setTargetState(value: CharacteristicValue): Promise<void> {
    const target = this.sanitize(value as HomeKitStateValue);
    this.cancelPendingArming();
    this.resetCandidate();
    this.writeSeq++;
    const op = ++this.operationId;
    // Remember the user's choice immediately, even if the EZVIZ call fails or times out:
    // a later sync on that side must restore Night, not fall back to Away.
    this.rememberSide(target);
    this.persist();
    this.pendingTarget = target;

    const delay = target === HomeKitState.AWAY_ARM ? this.cfg.awayArmingDelay : 0;
    if (delay > 0) {
      this.platform.log.info(`Arming ${stateName(target)} in ${delay}s`);
      this.armingTimer = setTimeout(() => {
        this.armingTimer = null;
        void this.runWrite(target, op);
      }, delay * 1000);
      return;
    }
    void this.runWrite(target, op);
  }

  /** Runs one HomeKit change to completion and always leaves HomeKit in a final state. */
  private async runWrite(target: HomeKitStateValue, op: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from EZVIZ within ${WRITE_TIMEOUT_MS / 1000}s`)), WRITE_TIMEOUT_MS);
    });
    try {
      const write = this.writeQueue.then(() => this.writeTarget(target, op));
      this.writeQueue = write.catch(() => undefined);
      await Promise.race([write, timeout]);
    } catch (error) {
      if (op !== this.operationId) {
        return; // superseded by a newer HomeKit change
      }
      this.platform.log.error('Unable to set alarm mode:', error);
      // Put Target back to the last confirmed state and resync with EZVIZ right away.
      this.pendingTarget = undefined;
      this.writeSeq++;
      this.pushState();
      void this.refreshState();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Reads EZVIZ and tells whether it is already in the requested mode. Never throws. */
  private async ezvizIsInMode(mode: DefenceMode): Promise<boolean> {
    try {
      return await this.api.getDefenceMode(DEFAULT_GROUP_ID) === mode;
    } catch {
      return false;
    }
  }

  private applyWritten(target: HomeKitStateValue, op: number, detail: string): void {
    if (op !== this.operationId) {
      return; // superseded by a newer HomeKit change
    }
    this.reachable = true;
    this.pendingTarget = undefined;
    this.resetCandidate();
    this.commitState(target);
    this.platform.log.info(`Alarm set from HomeKit to ${stateName(target)} (${detail})`);
  }

  private async writeTarget(target: HomeKitStateValue, op: number): Promise<void> {
    if (op !== this.operationId) {
      return; // superseded while waiting for an earlier change to finish
    }
    const arm = homeKitStateToEzviz(target);
    const mode = homeKitStateToMode(target, this.cfg);
    this.writeSeq++;
    // Set before the call: if it times out but EZVIZ applied it anyway, the grace period still applies.
    this.lastWriteAt = Date.now();
    this.lastWrittenArm = arm;

    // Home <-> Disarmed, or Away <-> Night when both use the same mode: nothing changes on the EZVIZ side. Check EZVIZ with a
    // fresh read instead of sending a no-op switch, which EZVIZ may reject (and HomeKit would then
    // revert the change, e.g. Disarmed back to Home). Not when the last switch sent was for another
    // mode (Away, then Disarmed right after): a read this soon may still show the mode before it,
    // and skipping would leave EZVIZ armed while HomeKit shows Disarmed.
    const lastSwitchAgrees = this.lastSentMode === undefined || this.lastSentMode === mode;
    if (lastSwitchAgrees && homeKitStateToMode(this.state, this.cfg) === mode && await this.ezvizIsInMode(mode)) {
      this.applyWritten(target, op, `EZVIZ already ${DefenceMode[mode]}, no switch needed`);
      return;
    }

    this.lastSentMode = mode;
    try {
      await this.api.setDefenceMode(DEFAULT_GROUP_ID, mode);
    } catch (error) {
      // The switch may have been applied anyway (timeout) or rejected because EZVIZ already is in
      // that state: trust a fresh read rather than the error.
      if (await this.ezvizIsInMode(mode)) {
        this.platform.log.debug('EZVIZ reported an error but is in the requested state:', error);
        this.applyWritten(target, op, `EZVIZ ${DefenceMode[mode]}, confirmed by read-back`);
        return;
      }
      throw error;
    }
    this.applyWritten(target, op, `EZVIZ ${DefenceMode[mode]}`);
  }

  getCurrentState(): CharacteristicValue {
    if (!this.reachable) {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.state;
  }

  getTargetState(): CharacteristicValue {
    if (!this.reachable) {
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.pendingTarget ?? this.state;
  }

  // ---------------------------------------------------------------- EZVIZ poll

  /**
   * Background poll. Never writes to EZVIZ. Changes HomeKit only for a confirmed change made
   * outside HomeKit; a reading that agrees with the HomeKit state keeps it exactly.
   */
  private async refreshState(): Promise<void> {
    if (this.pendingTarget !== undefined) {
      return; // arming delay running
    }
    const seq = this.writeSeq;
    let mode: DefenceMode;
    try {
      mode = await this.api.getDefenceMode(DEFAULT_GROUP_ID);
    } catch (error) {
      this.reachable = false;
      this.platform.log.error('Unable to get alarm mode:', error);
      return;
    }
    if (seq !== this.writeSeq || this.pendingTarget !== undefined) {
      return; // a HomeKit write happened while polling: this reading is stale
    }
    this.reachable = true;

    const reading = classifyDefenceMode(mode, this.cfg);
    this.platform.log.debug(
      `Alarm poll: EZVIZ ${DefenceMode[mode] ?? mode} (${mode}), HomeKit ${stateName(this.state)}`,
    );

    if (!reading) {
      this.platform.log.debug(`Ignoring untrusted EZVIZ reading ${DefenceMode[mode] ?? mode} (${mode})`);
      return;
    }

    const distinct = nightIsDistinct(this.cfg);
    const next = resolveExternalState(reading, this.cfg.externalChangeMode, this.lastOffState, this.lastOnState, distinct);
    const sameSide = reading.arm === homeKitStateToEzviz(this.state);
    if (sameSide && (reading.arm === EzvizArmState.OFF || !distinct || next === this.state)) {
      // Both agree: nothing to do. EZVIZ can't tell Home from Disarmed, so the HomeKit choice is kept.
      this.initialSyncDone = true;
      this.resetCandidate();
      return;
    }

    if (this.lastWriteAt && Date.now() - this.lastWriteAt < WRITE_GRACE_MS) {
      this.platform.log.debug('Ignoring EZVIZ reading taken just after a HomeKit change');
      return;
    }

    if (this.initialSyncDone) {
      if (this.candidateMode !== mode) {
        this.candidateMode = mode;
        this.candidateCount = 1;
      } else {
        this.candidateCount++;
      }
      if (this.candidateCount < EXTERNAL_CHANGE_CONFIRMATIONS) {
        this.platform.log.debug(
          `EZVIZ reports ${DefenceMode[mode]}, waiting for confirmation (${this.candidateCount}/${EXTERNAL_CHANGE_CONFIRMATIONS})`,
        );
        return;
      }
    }

    if (this.lastWrittenArm !== undefined && this.lastWrittenArm !== reading.arm &&
        Date.now() - this.lastWriteAt < WRITE_CONTRADICTION_WINDOW_MS) {
      this.platform.log.warn(
        `EZVIZ reports ${DefenceMode[mode]} although HomeKit set the alarm ${this.lastWrittenArm === EzvizArmState.ON ? 'on' : 'off'} ` +
        `${Math.round((Date.now() - this.lastWriteAt) / 1000)}s ago. Check EZVIZ app schedules/automations.`,
      );
    }

    this.initialSyncDone = true;
    this.resetCandidate();
    this.platform.log.info(
      `Alarm changed outside HomeKit: EZVIZ ${DefenceMode[mode]} -> ${stateName(next)} (${this.cfg.externalChangeMode})`,
    );
    this.commitState(next);
  }

  stopPolling(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.cancelPendingArming();
  }

  getAccessory() {
    return this.accessory;
  }
}
