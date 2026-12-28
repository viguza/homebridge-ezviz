# Configuration

The easiest way to configure the plugin is its settings page in the Homebridge UI. Everything there can also be written by hand in `config.json`:

```json
{
  "platforms": [
    {
      "platform": "EZVIZ",
      "name": "EZVIZ",
      "region": 314,
      "email": "your-email@example.com",
      "password": "your-password",
      "cameras": [
        {
          "serial": "C1A1234567890",
          "username": "admin",
          "code": "ABCD1234"
        }
      ],
      "plugs": [
        {
          "serial": "P1A1234567890",
          "code": "ABCD1234"
        }
      ]
    }
  ]
}
```

Cameras need to be listed to appear in HomeKit. The serial number and verification code are on the device's label, and in the EZVIZ app.

## General options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `platform` | string | Yes | Must be "EZVIZ" |
| `name` | string | No | Platform name (default: "EZVIZ") |
| `region` | number | Yes | Your EZVIZ region code (see [Region codes](#region-codes)) |
| `email` | string | Yes | Your EZVIZ account email |
| `password` | string | Yes | Your EZVIZ account password |
| `cameras` | array | No | Array of camera configurations |
| `plugs` | array | No | Array of smart plug configurations |
| `enableHksv` | boolean | No | Enables HomeKit Secure Video recording for every camera (default: false). Requires a home hub (HomePod or Apple TV) and an iCloud+ plan. It keeps a permanent connection to every camera, battery ones included |
| `motionPollInterval` | number | No | Seconds between checks of each camera's alarm history, the fallback for motion alerts that MQTT push doesn't deliver (default: 30, range 5–300). Lower values catch those alerts sooner but make one more request to EZVIZ's cloud per camera each time |
| `securitySystem` | object | No | Alarm Mode settings, see [Alarm Mode](alarm-mode.md) |
| `rtspCheck` | object | No | Regular check that RTSP is still on, see [RTSP check](#rtsp-check) (default: off) |

## Camera Configuration

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `serial` | string | Yes | Camera serial number |
| `username` | string | Yes | Camera username (usually "admin") |
| `code` | string | Yes | Camera verification code |
| `dualCamera` | boolean | No | Enable for devices with two physical lenses (e.g. H9c). Each lens gets its own camera accessory; the "Camera Off" (privacy) control applies to the whole device, not a single lens |
| `motionPollInterval` | number | No | Seconds between alarm history checks for this camera only (range 5–300, default: the general `motionPollInterval`). Useful for a doorbell or a camera whose motion triggers automations |

## Smart Plug Configuration

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `serial` | string | Yes | Smart plug serial number |
| `code` | string | Yes | Smart plug verification code |

## RTSP Check

EZVIZ firmware can disable RTSP (for example after a power cut or an update), which breaks live view and snapshots. With `rtspCheck` enabled, the plugin checks every camera's RTSP port at a regular interval (an RTSP `OPTIONS` request: no stream is opened) and logs a warning with the steps to turn it back on in the EZVIZ app. Cameras that do not answer at all (offline, other network) are ignored.

```json
"rtspCheck": {
  "enabled": true,
  "interval": 300
}
```

`interval` is in seconds, from 60 to 3600.

## Region codes

`region` is EZVIZ's numeric code for the country of your account. The Homebridge UI shows them as a list of countries. If you edit `config.json` by hand, look yours up in [config.schema.json](../config.schema.json).

[← Back to the README](../README.md)
