import type { EZVIZAPI } from '../../src/api/ezviz-api';
import type { EZVIZPlatform } from '../../src/platform';
import type { SecuritySystemConfig } from '../../src/types/config';
import { DEFAULT_GROUP_ID } from '../../src/api/ezviz-constants';
import {
  EzvizArmState,
  HomeKitState,
  SecuritySystemAccessory,
  WRITE_TIMEOUT_MS,
  classifyDefenceMode,
  homeKitStateToEzviz,
  resolveExternalState,
  resolveSecuritySystemConfig,
} from '../../src/accessories/security-system';
import { DefenceMode } from '../../src/utils/enums';
import { FakeAccessory, makeFakePlatform } from '../test-utils/fake-hap';

const { STAY_ARM, AWAY_ARM, NIGHT_ARM, DISARMED } = HomeKitState;
const POLL = 60_000;
/** Away and Night both use EZVIZ's Away mode, so EZVIZ can't tell them apart. */
const SHARED = { ezvizNightMode: DefenceMode.AWAY_MODE };

describe('homeKitStateToEzviz', () => {
  test.each([
    [STAY_ARM, EzvizArmState.OFF],
    [DISARMED, EzvizArmState.OFF],
    [AWAY_ARM, EzvizArmState.ON],
    [NIGHT_ARM, EzvizArmState.ON],
  ])('HomeKit %i -> EZVIZ %i', (hk, ez) => {
    expect(homeKitStateToEzviz(hk)).toBe(ez);
  });
});

describe('classifyDefenceMode (stateless EZVIZ -> HomeKit)', () => {
  const cfg = resolveSecuritySystemConfig();
  test('HOME_MODE is off -> Disarmed', () => {
    expect(classifyDefenceMode(DefenceMode.HOME_MODE, cfg)).toEqual({ arm: EzvizArmState.OFF, native: DISARMED });
  });
  test('AWAY_MODE is on -> Away (never Night)', () => {
    expect(classifyDefenceMode(DefenceMode.AWAY_MODE, cfg)).toEqual({ arm: EzvizArmState.ON, native: AWAY_ARM });
  });
  test('SLEEP_MODE is on -> Night', () => {
    expect(classifyDefenceMode(DefenceMode.SLEEP_MODE, cfg)).toEqual({ arm: EzvizArmState.ON, native: NIGHT_ARM });
  });
  test('SLEEP_MODE -> Away when Night is disabled', () => {
    const c = resolveSecuritySystemConfig({ hasNightMode: false });
    expect(classifyDefenceMode(DefenceMode.SLEEP_MODE, c)?.native).toBe(AWAY_ARM);
  });
  test('UNSET_MODE is untrusted', () => {
    expect(classifyDefenceMode(DefenceMode.UNSET_MODE, cfg)).toBeUndefined();
  });
  test('externalOffState armedstay maps off to Home', () => {
    const c = resolveSecuritySystemConfig({ externalOffState: 'armedstay' });
    expect(classifyDefenceMode(DefenceMode.HOME_MODE, c)?.native).toBe(STAY_ARM);
  });
});

describe('resolveExternalState', () => {
  const on = { arm: EzvizArmState.ON, native: AWAY_ARM };
  const off = { arm: EzvizArmState.OFF, native: DISARMED };
  test('stateful restores the last armed state (Night)', () => {
    expect(resolveExternalState(on, 'stateful', DISARMED, NIGHT_ARM)).toBe(NIGHT_ARM);
  });
  test('stateful restores the last off state (Home)', () => {
    expect(resolveExternalState(off, 'stateful', STAY_ARM, AWAY_ARM)).toBe(STAY_ARM);
  });
  test('stateless uses the EZVIZ-native state', () => {
    expect(resolveExternalState(on, 'stateless', DISARMED, NIGHT_ARM)).toBe(AWAY_ARM);
    expect(resolveExternalState(off, 'stateless', STAY_ARM, AWAY_ARM)).toBe(DISARMED);
  });
});

describe('resolveSecuritySystemConfig', () => {
  test('defaults', () => {
    expect(resolveSecuritySystemConfig()).toEqual({
      name: 'Alarm Mode',
      hasNightMode: true,
      hasHomeMode: true,
      defaultState: DISARMED,
      accessoryIsStateful: true,
      awayArmingDelay: 0,
      pollInterval: 60,
      ezvizOffMode: DefenceMode.HOME_MODE,
      ezvizNightMode: DefenceMode.SLEEP_MODE,
      externalChangeMode: 'stateful',
      externalOffState: DISARMED,
    });
  });
  test('clamps and falls back', () => {
    const c = resolveSecuritySystemConfig({ hasNightMode: false, defaultState: 'armednight', awayArmingDelay: 500, pollInterval: 1 });
    expect(c.defaultState).toBe(AWAY_ARM);
    expect(c.awayArmingDelay).toBe(60);
    expect(c.pollInterval).toBe(15);
  });
});

function build(mode: DefenceMode | Error = DefenceMode.HOME_MODE, config: SecuritySystemConfig = {}, context = {}) {
  const platform = makeFakePlatform();
  const accessory = new FakeAccessory('Alarm Mode');
  accessory.context = context;
  const getDefenceMode = mode instanceof Error
    ? jest.fn().mockRejectedValue(mode)
    : jest.fn().mockResolvedValue(mode);
  const setDefenceMode = jest.fn().mockResolvedValue(undefined);
  const api = { getDefenceMode, setDefenceMode } as unknown as EZVIZAPI;
  const alarm = new SecuritySystemAccessory(api, platform as unknown as EZVIZPlatform, accessory as never, config);
  const service = accessory.getService(platform.Service.SecuritySystem)!;
  const target = service.getCharacteristic(platform.Characteristic.SecuritySystemTargetState);
  const current = service.getCharacteristic(platform.Characteristic.SecuritySystemCurrentState);
  return { platform, accessory, alarm, service, target, current, getDefenceMode, setDefenceMode };
}

const flush = async () => {
  for (let i = 0; i < 25; i++) {
    await Promise.resolve();
  }
};
const poll = async (times = 1) => {
  for (let i = 0; i < times; i++) {
    jest.advanceTimersByTime(POLL);
    await flush();
  }
};

describe('SecuritySystemAccessory', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test('removes a stale Switch service left over from the old alarm-mode accessory', () => {
    const platform = makeFakePlatform();
    const accessory = new FakeAccessory('Alarm Mode');
    accessory.addService(platform.Service.Switch);
    const api = { getDefenceMode: jest.fn().mockResolvedValue(1), setDefenceMode: jest.fn() } as unknown as EZVIZAPI;
    const alarm = new SecuritySystemAccessory(api, platform as unknown as EZVIZPlatform, accessory as never);
    expect(accessory.getService(platform.Service.Switch)).toBeUndefined();
    alarm.stopPolling();
  });

  test('Home is removed from valid values when hasHomeMode is false', () => {
    const { alarm, target } = build(DefenceMode.HOME_MODE, { hasHomeMode: false });
    expect(target.props?.validValues).toEqual([AWAY_ARM, NIGHT_ARM, DISARMED]);
    alarm.stopPolling();
  });

  test('both Home and Night can be removed (Away and Off only)', () => {
    const { alarm, target } = build(DefenceMode.HOME_MODE, { hasHomeMode: false, hasNightMode: false });
    expect(target.props?.validValues).toEqual([AWAY_ARM, DISARMED]);
    alarm.stopPolling();
  });

  test('hasHomeMode false: a saved Home state is restored as Disarmed, EZVIZ untouched', async () => {
    const saved = { securitySystem: { state: STAY_ARM, lastOffState: STAY_ARM, lastOnState: AWAY_ARM } };
    const { alarm, current, setDefenceMode } = build(DefenceMode.HOME_MODE, { hasHomeMode: false }, saved);
    await flush();
    expect(current.onGetHandler!()).toBe(DISARMED);
    expect(setDefenceMode).not.toHaveBeenCalled();
    alarm.stopPolling();
  });

  test('hasHomeMode false: disarmed from EZVIZ shows Disarmed, even if Home was the last off state', async () => {
    const saved = { securitySystem: { state: AWAY_ARM, lastOffState: STAY_ARM, lastOnState: AWAY_ARM } };
    const { alarm, current, getDefenceMode } = build(DefenceMode.AWAY_MODE, { hasHomeMode: false }, saved);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.HOME_MODE);
    await poll(2);
    expect(current.onGetHandler!()).toBe(DISARMED);
    alarm.stopPolling();
  });

  test('hasHomeMode false: default state and stateless off state fall back to Disarmed', () => {
    const c = resolveSecuritySystemConfig({
      hasHomeMode: false, defaultState: 'armedstay', externalChangeMode: 'stateless', externalOffState: 'armedstay',
    });
    expect(c.defaultState).toBe(DISARMED);
    expect(c.externalOffState).toBe(DISARMED);
  });

  test('Night is removed from valid values when hasNightMode is false', () => {
    const { alarm, target } = build(DefenceMode.HOME_MODE, { hasNightMode: false });
    expect(target.props?.validValues).toEqual([STAY_ARM, AWAY_ARM, DISARMED]);
    alarm.stopPolling();
  });

  test.each([
    [STAY_ARM, DefenceMode.HOME_MODE],
    [DISARMED, DefenceMode.HOME_MODE],
    [AWAY_ARM, DefenceMode.AWAY_MODE],
    [NIGHT_ARM, DefenceMode.SLEEP_MODE],
  ])('setting HomeKit %i writes EZVIZ mode %i and keeps the HomeKit state', async (hk, mode) => {
    // Start from the opposite EZVIZ side so a real switch is needed.
    const start = mode === DefenceMode.HOME_MODE ? DefenceMode.AWAY_MODE : DefenceMode.HOME_MODE;
    const { alarm, target, current, setDefenceMode } = build(start);
    await flush();
    await target.onSetHandler!(hk);
    await flush();
    expect(setDefenceMode).toHaveBeenCalledWith(DEFAULT_GROUP_ID, mode);
    expect(current.onGetHandler!()).toBe(hk);
    alarm.stopPolling();
  });

  test('shared mode: Away -> Night: no EZVIZ switch, HomeKit stays on Night (does not fall back to Away)', async () => {
    const { alarm, target, current, setDefenceMode, platform } = build(DefenceMode.AWAY_MODE, SHARED);
    await flush();
    expect(current.onGetHandler!()).toBe(AWAY_ARM); // initial sync
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    expect(setDefenceMode).not.toHaveBeenCalled();
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    await poll(10);
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    expect(platform.log.error).not.toHaveBeenCalled();
    alarm.stopPolling();
  });

  test('shared mode: Away -> Night when EZVIZ rejects the switch but is already armed: success, stays Night', async () => {
    const { alarm, target, current, setDefenceMode, getDefenceMode } = build(DefenceMode.HOME_MODE, SHARED);
    await flush();
    // EZVIZ armed meanwhile; the switch call errors (e.g. "already in this mode" or a timeout).
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE);
    setDefenceMode.mockRejectedValueOnce(new Error('mode unchanged'));
    await expect(target.onSetHandler!(NIGHT_ARM)).resolves.toBeUndefined();
    await flush();
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    await poll(10);
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    alarm.stopPolling();
  });

  test('Night is remembered even when the write fails; a later EZVIZ arm restores Night', async () => {
    const { alarm, target, current, setDefenceMode, getDefenceMode } = build(DefenceMode.HOME_MODE, SHARED);
    await flush();
    setDefenceMode.mockRejectedValueOnce(new Error('network down'));
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    expect(current.onGetHandler!()).toBe(DISARMED);
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE); // finally armed (EZVIZ app or late apply)
    await poll(3);
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    alarm.stopPolling();
  });

  test('Night can be set to use Away mode instead', async () => {
    const { alarm, target, current, setDefenceMode } = build(DefenceMode.HOME_MODE, SHARED);
    await flush();
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    expect(setDefenceMode).toHaveBeenCalledWith(DEFAULT_GROUP_ID, DefenceMode.AWAY_MODE);
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    alarm.stopPolling();
  });

  test('Away -> Night switches EZVIZ from Away to Sleep mode', async () => {
    const { alarm, target, current, setDefenceMode, getDefenceMode } = build(DefenceMode.AWAY_MODE);
    await flush();
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    expect(setDefenceMode.mock.calls).toEqual([[DEFAULT_GROUP_ID, DefenceMode.SLEEP_MODE]]);
    getDefenceMode.mockResolvedValue(DefenceMode.SLEEP_MODE);
    await poll(5);
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    alarm.stopPolling();
  });

  test('switching between Away and Sleep mode in the EZVIZ app reaches HomeKit once confirmed', async () => {
    const saved = { securitySystem: { state: AWAY_ARM, lastOffState: DISARMED, lastOnState: AWAY_ARM } };
    const { alarm, current, getDefenceMode } = build(DefenceMode.AWAY_MODE, {}, saved);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.SLEEP_MODE);
    await poll(1);
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    await poll(1);
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE);
    await poll(2);
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    alarm.stopPolling();
  });

  test('Sleep mode counts as Away when Night is not offered, without flapping', async () => {
    const { alarm, current, platform } = build(DefenceMode.SLEEP_MODE, { hasNightMode: false });
    await flush();
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    platform.log.info.mockClear();
    await poll(5);
    expect(platform.log.info).not.toHaveBeenCalled();
    alarm.stopPolling();
  });

  test('without any change, hours of polling never modify HomeKit nor write EZVIZ', async () => {
    for (const [hk, mode] of [[STAY_ARM, 1], [DISARMED, 1], [AWAY_ARM, 2], [NIGHT_ARM, 3]] as const) {
      const { alarm, target, current, getDefenceMode, setDefenceMode, platform } = build(mode);
      await flush();
      await target.onSetHandler!(hk);
      await flush();
      platform.log.info.mockClear();
      const writes = setDefenceMode.mock.calls.length;
      await poll(120);
      expect(getDefenceMode.mock.calls.length).toBeGreaterThan(100);
      expect(current.onGetHandler!()).toBe(hk);
      expect(setDefenceMode).toHaveBeenCalledTimes(writes);
      expect(platform.log.info).not.toHaveBeenCalledWith(expect.stringContaining('outside HomeKit'));
      alarm.stopPolling();
    }
  });

  test('stateful: armed from the EZVIZ app restores the last armed HomeKit state (Night)', async () => {
    const { alarm, target, current, getDefenceMode } = build(DefenceMode.AWAY_MODE, SHARED);
    await flush();
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    await target.onSetHandler!(STAY_ARM);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.HOME_MODE);
    await poll(3);
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE); // armed from the EZVIZ app
    await poll(2);
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    alarm.stopPolling();
  });

  test('stateful: disarmed from the EZVIZ app restores the last off HomeKit state (Home)', async () => {
    const { alarm, target, current, getDefenceMode } = build(DefenceMode.HOME_MODE);
    await flush();
    await target.onSetHandler!(STAY_ARM);
    await flush();
    await target.onSetHandler!(AWAY_ARM);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE);
    await poll(3);
    getDefenceMode.mockResolvedValue(DefenceMode.HOME_MODE); // disarmed from the EZVIZ app
    await poll(2);
    expect(current.onGetHandler!()).toBe(STAY_ARM);
    alarm.stopPolling();
  });

  test('stateless: armed from the EZVIZ app becomes Away, not Night', async () => {
    const { alarm, target, current, getDefenceMode } = build(DefenceMode.AWAY_MODE, { externalChangeMode: 'stateless' });
    await flush();
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    await target.onSetHandler!(STAY_ARM);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.HOME_MODE);
    await poll(3);
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE);
    await poll(2);
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    alarm.stopPolling();
  });

  test('stateless: switched off from EZVIZ becomes Disarmed', async () => {
    const { alarm, current, getDefenceMode } = build(DefenceMode.AWAY_MODE, { externalChangeMode: 'stateless' });
    await flush();
    expect(current.onGetHandler!()).toBe(AWAY_ARM); // initial sync
    getDefenceMode.mockResolvedValue(DefenceMode.HOME_MODE);
    await poll(2);
    expect(current.onGetHandler!()).toBe(DISARMED);
    alarm.stopPolling();
  });

  test('a single divergent reading is not applied (needs confirmation)', async () => {
    const { alarm, current, getDefenceMode } = build(DefenceMode.HOME_MODE);
    await flush();
    getDefenceMode.mockResolvedValueOnce(DefenceMode.AWAY_MODE);
    await poll(1);
    expect(current.onGetHandler!()).toBe(DISARMED);
    await poll(3);
    expect(current.onGetHandler!()).toBe(DISARMED);
    alarm.stopPolling();
  });

  test('stale readings just after a HomeKit write are ignored', async () => {
    const { alarm, target, current, getDefenceMode } = build(DefenceMode.HOME_MODE, { ...SHARED, pollInterval: 15 });
    await flush();
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.HOME_MODE); // cloud still shows the old mode
    jest.advanceTimersByTime(15_000);
    await flush();
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE);
    jest.advanceTimersByTime(15_000);
    await flush();
    jest.advanceTimersByTime(15_000);
    await flush();
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    alarm.stopPolling();
  });

  test('UNSET readings never change anything', async () => {
    const { alarm, target, current, getDefenceMode } = build(DefenceMode.HOME_MODE);
    await flush();
    await target.onSetHandler!(STAY_ARM);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.UNSET_MODE);
    await poll(5);
    expect(current.onGetHandler!()).toBe(STAY_ARM);
    alarm.stopPolling();
  });

  test('a contradicted HomeKit write is logged as a warning', async () => {
    const { alarm, target, current, getDefenceMode, platform } = build(DefenceMode.HOME_MODE);
    await flush();
    await target.onSetHandler!(DISARMED);
    await flush();
    getDefenceMode.mockResolvedValue(DefenceMode.AWAY_MODE);
    await poll(2);
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    expect(platform.log.warn).toHaveBeenCalledWith(expect.stringContaining('although HomeKit set the alarm off'));
    alarm.stopPolling();
  });

  test('restart restores the exact HomeKit state when EZVIZ agrees', async () => {
    const saved = { securitySystem: { state: NIGHT_ARM, lastOffState: STAY_ARM, lastOnState: NIGHT_ARM } };
    const { alarm, current } = build(DefenceMode.AWAY_MODE, SHARED, saved);
    await flush();
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    alarm.stopPolling();
  });

  test('restart syncs immediately (stateful) when EZVIZ changed while Homebridge was down, without writing EZVIZ', async () => {
    const saved = { securitySystem: { state: STAY_ARM, lastOffState: STAY_ARM, lastOnState: NIGHT_ARM } };
    const { alarm, current, setDefenceMode } = build(DefenceMode.AWAY_MODE, SHARED, saved);
    await flush();
    expect(current.onGetHandler!()).toBe(NIGHT_ARM);
    expect(setDefenceMode).not.toHaveBeenCalled();
    alarm.stopPolling();
  });

  test('non-stateful accessory ignores the saved state and uses defaultState', async () => {
    const { alarm, current } = build(DefenceMode.HOME_MODE, { accessoryIsStateful: false }, { securitySystem: { state: STAY_ARM } });
    await flush();
    expect(current.onGetHandler!()).toBe(DISARMED);
    alarm.stopPolling();
  });

  test('state changes are persisted and the cache is saved', async () => {
    const { alarm, target, accessory, platform } = build();
    await flush();
    await target.onSetHandler!(NIGHT_ARM);
    await flush();
    expect(accessory.context.securitySystem).toEqual({ state: NIGHT_ARM, lastOffState: DISARMED, lastOnState: NIGHT_ARM });
    expect(platform.api.updatePlatformAccessories).toHaveBeenCalled();
    alarm.stopPolling();
  });

  test('away arming delay defers the EZVIZ write; polls do not override the pending target', async () => {
    const { alarm, target, current, setDefenceMode } = build(DefenceMode.HOME_MODE, { awayArmingDelay: 30 });
    await flush();
    await target.onSetHandler!(AWAY_ARM);
    await flush();
    expect(setDefenceMode).not.toHaveBeenCalled();
    expect(target.onGetHandler!()).toBe(AWAY_ARM);
    expect(current.onGetHandler!()).toBe(DISARMED);
    jest.advanceTimersByTime(30_000);
    await flush();
    expect(setDefenceMode).toHaveBeenCalledWith(DEFAULT_GROUP_ID, DefenceMode.AWAY_MODE);
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    alarm.stopPolling();
  });

  test('disarming during the arming delay cancels it', async () => {
    const { alarm, target, setDefenceMode } = build(DefenceMode.HOME_MODE, { awayArmingDelay: 30 });
    await flush();
    await target.onSetHandler!(AWAY_ARM);
    await flush();
    await target.onSetHandler!(DISARMED);
    await flush();
    jest.advanceTimersByTime(30_000);
    await flush();
    // EZVIZ never left off: no switch is sent at all, and Away is never written.
    expect(setDefenceMode).not.toHaveBeenCalledWith(DEFAULT_GROUP_ID, DefenceMode.AWAY_MODE);
    alarm.stopPolling();
  });

  test('reads throw SERVICE_COMMUNICATION_FAILURE when the last refresh failed', async () => {
    const { alarm, current } = build(new Error('offline'));
    await flush();
    expect(() => current.onGetHandler!()).toThrow('HapStatusError');
    alarm.stopPolling();
  });

  test('Off from Away: HomeKit is answered at once, then Current and Target both end on Disarmed', async () => {
    const { alarm, target, current, service, setDefenceMode } = build(DefenceMode.AWAY_MODE);
    await flush();
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    let release: () => void = () => {};
    setDefenceMode.mockImplementationOnce(() => new Promise<void>((resolve) => {
      release = resolve;
    }));
    await target.onSetHandler!(DISARMED); // returns immediately, EZVIZ call still running
    await flush();
    expect(target.onGetHandler!()).toBe(DISARMED); // "Disarming…"
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    release();
    await flush();
    expect(current.onGetHandler!()).toBe(DISARMED);
    expect(service.updates.slice(-2)).toEqual([['SecuritySystemCurrentState', DISARMED], ['SecuritySystemTargetState', DISARMED]]);
    alarm.stopPolling();
  });

  test('a failed write puts Target back to the real state (no endless "Disarming…") and logs', async () => {
    const { alarm, target, current, service, setDefenceMode, platform } = build(DefenceMode.AWAY_MODE);
    await flush();
    setDefenceMode.mockRejectedValueOnce(new Error('network down'));
    await target.onSetHandler!(DISARMED);
    await flush();
    expect(platform.log.error).toHaveBeenCalledWith('Unable to set alarm mode:', expect.any(Error));
    expect(target.onGetHandler!()).toBe(AWAY_ARM);
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    expect(service.updates.slice(-1)).toEqual([['SecuritySystemTargetState', AWAY_ARM]]);
    alarm.stopPolling();
  });

  test('an EZVIZ call that never answers is abandoned after the write timeout', async () => {
    const { alarm, target, current, setDefenceMode, platform } = build(DefenceMode.AWAY_MODE);
    await flush();
    setDefenceMode.mockImplementationOnce(() => new Promise<void>(() => {}));
    await target.onSetHandler!(DISARMED);
    await flush();
    expect(target.onGetHandler!()).toBe(DISARMED);
    jest.advanceTimersByTime(WRITE_TIMEOUT_MS);
    await flush();
    expect(target.onGetHandler!()).toBe(AWAY_ARM);
    expect(current.onGetHandler!()).toBe(AWAY_ARM);
    expect(platform.log.error).toHaveBeenCalledWith('Unable to set alarm mode:', expect.any(Error));
    alarm.stopPolling();
  });

  test('a newer HomeKit change wins over an older one still running', async () => {
    const { alarm, target, current, setDefenceMode } = build(DefenceMode.HOME_MODE);
    await flush();
    let releaseFirst: () => void = () => {};
    setDefenceMode.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseFirst = resolve;
    }));
    await target.onSetHandler!(AWAY_ARM);
    await target.onSetHandler!(STAY_ARM);
    await flush();
    releaseFirst();
    await flush();
    expect(current.onGetHandler!()).toBe(STAY_ARM);
    expect(target.onGetHandler!()).toBe(STAY_ARM);
    alarm.stopPolling();
  });

  test('disarming right after arming leaves EZVIZ disarmed, even if its reads lag behind', async () => {
    const { alarm, target, current, getDefenceMode, setDefenceMode } = build(DefenceMode.HOME_MODE);
    await flush();
    let ezviz = DefenceMode.HOME_MODE;
    setDefenceMode.mockImplementation((_group: number, mode: DefenceMode) => new Promise<void>((resolve) => {
      setTimeout(() => {
        ezviz = mode;
        resolve();
      }, 2_000);
    }));
    getDefenceMode.mockResolvedValue(DefenceMode.HOME_MODE); // still the mode before both changes

    await target.onSetHandler!(AWAY_ARM);
    await flush();
    await target.onSetHandler!(DISARMED);
    for (let i = 0; i < 5; i++) {
      jest.advanceTimersByTime(1_000);
      await flush();
    }

    expect(setDefenceMode.mock.calls.map(([, mode]) => mode)).toEqual([DefenceMode.AWAY_MODE, DefenceMode.HOME_MODE]);
    expect(ezviz).toBe(DefenceMode.HOME_MODE);
    expect(current.onGetHandler!()).toBe(DISARMED);
    alarm.stopPolling();
  });

  test('pollInterval is honoured and stopPolling stops refreshes', async () => {
    const { alarm, getDefenceMode } = build(DefenceMode.HOME_MODE, { pollInterval: 120 });
    await flush();
    expect(getDefenceMode).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(getDefenceMode).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(getDefenceMode).toHaveBeenCalledTimes(2);
    alarm.stopPolling();
    jest.advanceTimersByTime(240_000);
    await flush();
    expect(getDefenceMode).toHaveBeenCalledTimes(2);
  });
});
