# Alarm Mode

The plugin adds a security system named "Alarm Mode" to HomeKit, linked to your EZVIZ account's defence mode. Arm it from the Home app, Siri or an automation. To leave it out, set `securitySystem.enabled` to `false`.

## Modes

EZVIZ has one usable off state and two armed ones; HomeKit has four states.

| HomeKit state | EZVIZ | Written defence mode (default) |
|---|---|---|
| Home (0) | off | `1` HOME_MODE |
| Disarmed (3) | off | `1` HOME_MODE |
| Away (1) | on | `2` AWAY_MODE |
| Night (2) | on | `3` SLEEP_MODE |

## How both sides stay in sync

- **Change in HomeKit**: written to EZVIZ immediately; HomeKit keeps the exact state chosen (Home stays Home, Night stays Night).
- **No change**: polls never modify either side. The plugin never writes to EZVIZ on its own.
- **Change in the EZVIZ app** (or an EZVIZ schedule): copied to HomeKit once two consecutive readings agree.
  - Armed from EZVIZ: Away mode → Away, Sleep mode → Night. If `ezvizNightMode` is `2`, EZVIZ can't tell them apart and `stateful` returns to whichever you last used.
  - `stateful` (default): disarmed from EZVIZ → Home or Disarmed, whichever you last used.
  - `stateless`: AWAY_MODE → Away, SLEEP_MODE → Night, off → `externalOffState` (Disarmed by default).
- Readings taken less than 30 s after a HomeKit change, and readings EZVIZ returns as UNSET (also returned when the response has no mode), are ignored.

## Options

They go under `securitySystem` in the platform's configuration. These are the defaults:

```json
"securitySystem": {
  "enabled": true,
  "name": "Alarm Mode",
  "hasHomeMode": true,
  "hasNightMode": true,
  "defaultState": "disarmed",
  "accessoryIsStateful": true,
  "awayArmingDelay": 0,
  "pollInterval": 60,
  "externalChangeMode": "stateful",
  "externalOffState": "disarmed",
  "ezvizOffMode": 1,
  "ezvizNightMode": 3
}
```

| Option | Default | Description |
|---|---|---|
| `enabled` | `true` | Expose the Security System accessory |
| `name` | `Alarm Mode` | Accessory name (applies to newly created accessories) |
| `hasHomeMode` | `true` | Offer Home in HomeKit. When `false`, Home is replaced by Disarmed (saved state, default state, changes from EZVIZ) |
| `hasNightMode` | `true` | Offer Night in HomeKit |
| `defaultState` | `disarmed` | `armedstay`, `armedaway`, `armednight` or `disarmed`. HomeKit state used when nothing is saved; never sent to EZVIZ |
| `accessoryIsStateful` | `true` | Keep the HomeKit state across Homebridge restarts |
| `awayArmingDelay` | `0` | Seconds before Away is armed (0–60) |
| `pollInterval` | `60` | Seconds between EZVIZ readings (15–300) |
| `externalChangeMode` | `stateful` | `stateful`: restore the last HomeKit state used on that side. `stateless`: EZVIZ-native state |
| `externalOffState` | `disarmed` | Stateless only: HomeKit state when switched off from EZVIZ (`disarmed` or `armedstay`) |
| `ezvizOffMode` | `1` | Raw EZVIZ mode written for off (`1` HOME_MODE, or `0` UNSET_MODE) |
| `ezvizNightMode` | `3` | Raw EZVIZ mode written for Night (`3` SLEEP_MODE, or `2` AWAY_MODE) |

[← Back to the README](../README.md)
