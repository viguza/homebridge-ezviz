# Homebridge EZVIZ Plugin

[![verified-by-homebridge](https://badgen.net/badge/homebridge/verified/purple)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins) ![NPM Version](https://img.shields.io/npm/v/%40viguza%2Fhomebridge-ezviz) ![NPM Downloads](https://img.shields.io/npm/d18m/%40viguza%2Fhomebridge-ezviz) ![License](https://img.shields.io/npm/l/%40viguza%2Fhomebridge-ezviz) ![Node.js Version](https://img.shields.io/node/v/%40viguza%2Fhomebridge-ezviz)

A Homebridge plugin for integrating EZVIZ devices into Apple HomeKit. This plugin provides seamless integration with your EZVIZ devices, allowing you to control them through the Home app and Siri.

## Features

- 🏠 **HomeKit Integration**: Integration with Apple HomeKit ecosystem
- 📹 **Camera Support**: Live streaming for EZVIZ cameras (WiFi and wired)
- 🚨 **Motion Sensor**: Every camera gets a linked Motion Sensor for HomeKit automations and notifications
- 🎥 **HomeKit Secure Video**: Optional (`enableHksv`) recording to iCloud+ on motion, triggered off the same linked Motion Sensor
- 🔌 **Smart Plug Control**: Remote control of EZVIZ smart plugs
- 🌍 **Multi-Region Support**: Support for all EZVIZ regions worldwide
- 🔒 **Secure Authentication**: Secure login with your EZVIZ credentials
- 🎯 **Easy Configuration**: Simple setup through Homebridge UI
- 🔄 **Auto-Discovery**: Automatic device discovery and configuration

## Supported Devices

### Cameras
- EZVIZ IP Cameras with RTSP support
- Indoor and outdoor security cameras
- PTZ (Pan-Tilt-Zoom) cameras
- Doorbell cameras

### Smart Plugs
- EZVIZ Smart Plugs
- Smart switches and outlets

## Prerequisites

- [Homebridge](https://homebridge.io/) v1.8.0 or higher
- Node.js v22 or v24
- EZVIZ account with registered devices
- Network access to your EZVIZ devices

## Installation

### Method 1: Homebridge UI (Recommended)
1. Open Homebridge UI
2. Go to the "Plugins" tab
3. Search for "EZVIZ"
4. Click "Install" on the `@viguza/homebridge-ezviz` plugin

### Method 2: Command Line
```bash
npm install -g @viguza/homebridge-ezviz
```

## Device Setup

Before using the plugin, you need to configure your EZVIZ devices:

### 1. Enable Video & Picture Encryption
1. Open the EZVIZ app
2. Go to your device settings
3. Navigate to Privacy settings
4. Enable "Video & Picture Encryption"

### 2. Enable RTSP (For Cameras)
RTSP (Real Time Streaming Protocol) is required for camera live streaming:

1. Open the EZVIZ app
2. Go to Settings
3. Select "LAN Live View"
4. Start scanning and select your device from the list
5. Once connected, tap the settings icon in the top right corner
6. Select "Local Service settings"
7. Enable RTSP

> **Note**: These settings are required for the plugin to access your device's livestream. Without them, you won't be able to view the camera feed in HomeKit.

## Configuration

### Basic Configuration

Add the following to your Homebridge `config.json` file:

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

### Configuration Options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `platform` | string | Yes | Must be "EZVIZ" |
| `name` | string | No | Platform name (default: "EZVIZ") |
| `region` | number | Yes | Your EZVIZ region code (see region list below) |
| `email` | string | Yes | Your EZVIZ account email |
| `password` | string | Yes | Your EZVIZ account password |
| `cameras` | array | No | Array of camera configurations |
| `plugs` | array | No | Array of smart plug configurations |
| `enableHksv` | boolean | No | Enables HomeKit Secure Video recording for every camera (default: false). Requires a HomeKit Hub (Apple TV/HomePod) and iCloud+ storage; runs a continuous background ffmpeg prebuffer process per camera |
| `motionPollInterval` | number | No | Seconds between checks of each camera's alarm history, the fallback for motion alerts that MQTT push doesn't deliver (default: 30, range 5–300). Lower values catch those alerts sooner but make one more request to EZVIZ's cloud per camera each time |
| `securitySystem` | object | No | Security System (alarm mode) settings, see below |
| `rtspCheck` | object | No | Regular check that RTSP is still on, see below (default: off) |

### Camera Configuration

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `serial` | string | Yes | Camera serial number |
| `username` | string | Yes | Camera username (usually "admin") |
| `code` | string | Yes | Camera verification code |
| `dualCamera` | boolean | No | Enable for devices with two physical lenses (e.g. H9c). Each lens gets its own camera accessory; the "Camera Off" (privacy) control applies to the whole device, not a single lens |
| `motionPollInterval` | number | No | Seconds between alarm history checks for this camera only (range 5–300, default: the general `motionPollInterval`). Useful for a doorbell or a camera whose motion triggers automations |

### Smart Plug Configuration

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `serial` | string | Yes | Smart plug serial number |
| `code` | string | Yes | Smart plug verification code |

### RTSP Check

EZVIZ firmware can disable RTSP (for example after a power cut or an update), which breaks live view and snapshots. With `rtspCheck` enabled, the plugin checks every camera's RTSP port at a regular interval (an RTSP `OPTIONS` request: no stream is opened) and logs a warning with the steps to turn it back on in the EZVIZ app. Cameras that do not answer at all (offline, other network) are ignored.

```json
"rtspCheck": {
  "enabled": true,
  "interval": 300
}
```

`interval` is in seconds, from 60 to 3600.

### Security System Configuration

EZVIZ has one usable off state and two armed ones; HomeKit has four states.

| HomeKit state | EZVIZ | Written defence mode (default) |
|---|---|---|
| Home (0) | off | `1` HOME_MODE |
| Disarmed (3) | off | `1` HOME_MODE |
| Away (1) | on | `2` AWAY_MODE |
| Night (2) | on | `3` SLEEP_MODE |

Synchronisation rules:

- **Change in HomeKit**: written to EZVIZ immediately; HomeKit keeps the exact state chosen (Home stays Home, Night stays Night).
- **No change**: polls never modify either side. The plugin never writes to EZVIZ on its own.
- **Change in the EZVIZ app** (or an EZVIZ schedule): copied to HomeKit once two consecutive readings agree.
  - Armed from EZVIZ: Away mode → Away, Sleep mode → Night. If `ezvizNightMode` is `2`, EZVIZ can't tell them apart and `stateful` returns to whichever you last used.
  - `stateful` (default): disarmed from EZVIZ → Home or Disarmed, whichever you last used.
  - `stateless`: AWAY_MODE → Away, SLEEP_MODE → Night, off → `externalOffState` (Disarmed by default).
- Readings taken less than 30 s after a HomeKit change, and readings EZVIZ returns as UNSET (also returned when the response has no mode), are ignored.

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

### Region Codes

The EZVIZ API uses numeric region codes (also called `areaId`) to determine which regional API endpoint to use.

For a complete list of all supported region codes, see [config.schema.json](config.schema.json) in the plugin repository. The schema includes all available regions and their corresponding codes.

> **Note**: You can also check the plugin configuration in Homebridge UI, which will show the available region codes.

## Usage

### In HomeKit
1. Open the Home app on your iOS device
2. Your EZVIZ devices will appear as accessories
3. Tap on cameras to view live streams
4. Use smart plugs to control connected devices
5. Set up automations and scenes as needed

### Voice Control
- "Hey Siri, turn on the living room camera"
- "Hey Siri, turn off the bedroom plug"
- "Hey Siri, show me the front door camera"

## Troubleshooting

### Common Issues

#### Camera Not Showing Video
- Ensure RTSP is enabled on your camera
- Check that Video & Picture Encryption is enabled
- Verify camera credentials are correct
- Check network connectivity
- If the log warns that EZVIZ reported no local IP address for the camera, it was offline when Homebridge started. Bring it back online and restart Homebridge

#### "streams HEVC video, which HomeKit can't play"
HomeKit live view only plays H.264. Some cameras (for example the C6N) stream H.265/HEVC, so the plugin converts their live view to H.264 with ffmpeg. This works, but uses noticeably more CPU than passing H.264 through, which can matter on a Raspberry Pi or with several cameras. If the EZVIZ app lets you set the camera's video encoding to H.264, doing so avoids the conversion

#### "The bundled ffmpeg from ffmpeg-for-homebridge is missing"
The plugin ships ffmpeg through the `ffmpeg-for-homebridge` package, which downloads it in an npm install script. Newer npm versions can skip install scripts unless they're approved, leaving the plugin without its ffmpeg. If this warning appears:
- The plugin falls back to a system-installed `ffmpeg` if there is one (a warning). With no ffmpeg at all (an error), live view, snapshots and recording won't work
- To restore the bundled ffmpeg, run this from your Homebridge storage folder (usually `/var/lib/homebridge`, or `~/.homebridge`), then restart Homebridge:
  ```bash
  npm install @viguza/homebridge-ezviz --allow-scripts=ffmpeg-for-homebridge
  ```
- Or install ffmpeg on the system (for example `sudo apt install ffmpeg` or `brew install ffmpeg`)

#### Live View or Snapshots Are Slow to Appear
The plugin keeps a stream open to each regular IP camera so live view and snapshots can start right away. For the first few seconds after a restart or a camera reconnecting, they have to wait for the camera instead.

If the connection drops, an open live view closes and has to be reopened, and the plugin reconnects on its own. If the camera also streams to an NVR or another app over RTSP and one of them stops working, the camera may have reached its connection limit. Please report the model if that happens.

Battery cameras, doorbells and peepholes don't get this, since a permanent connection would drain them (`enableHksv` does open one while recording is on). For those, each view waits for the camera to connect and send its next full picture. If the camera lets you change the I-frame interval, a shorter one (1 second) helps

#### Motion Is Detected Late
Motion normally arrives in real time over EZVIZ's MQTT push service, with a poll every 30 seconds as a fallback (adjustable with `motionPollInterval`, down to 5 seconds, for all cameras or a single one; cameras are checked independently, so their order in the config doesn't matter). Look for `MQTT push connected — real-time alerts active` in the log at startup. If it's missing, or the motion log lines show `(poll)` instead of `(MQTT)`, only the fallback is working; enable Debug mode and check the `MQTT` log lines to see why.

HomeKit notifications normally arrive a little after the EZVIZ app's own, since the alert also has to go through Homebridge and your home hub

#### No Snapshot When the Alarm Is Armed
When the alarm is armed, motion alarms carry a picture that the plugin serves as the camera snapshot. With "Video & Picture Encryption" on, these pictures are encrypted; the plugin decrypts them with the camera's verification code (`code` in the camera settings). If the log shows `Cannot decrypt alarm picture`, the verification code in the plugin settings is wrong. Any picture that cannot be decrypted falls back to a live RTSP grab.

#### Smart Plug Not Responding
- Verify the verification code is correct
- Check that the plug is online in the EZVIZ app
- Ensure the plug is connected to your network

#### Authentication Errors
- Double-check your email and password
- Verify your region code is correct
- Try logging into the EZVIZ app to confirm credentials

### Debug Mode

Enable debug mode for detailed logging:

1. Open Homebridge UI
2. Go to the plugin settings
3. Enable "Debug" mode
4. Check the logs for detailed information

### Getting Help

1. Check the [Issues](https://github.com/viguza/homebridge-ezviz/issues) page
2. Search for existing solutions
3. Create a new issue with:
   - Device information
   - Configuration (without credentials)
   - Error logs (camera usernames and verification codes in RTSP URLs are masked as `***:***` in the plugin's logs, but still review logs before sharing them)
   - Steps to reproduce

## API Documentation

For developers who want to understand or work with the EZVIZ API directly, we provide detailed API documentation using curl commands that can be easily imported into Postman or similar tools.

📖 **[View API Documentation](EZVIZ_API.md)**

The documentation includes:
- Step-by-step authentication process
- How to retrieve device information
- Regional API domains and endpoints
- Common error codes and troubleshooting
- Complete curl examples

## Development

### Building from Source

```bash
git clone https://github.com/viguza/homebridge-ezviz.git
cd homebridge-ezviz
npm install
npm run build
```

### Running Tests

```bash
npm test
```

### Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup and pull request process, and [SECURITY.md](SECURITY.md) to report a vulnerability privately. This project follows a [Code of Conduct](CODE_OF_CONDUCT.md).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for version history and updates.

## Disclaimer

⚠️ **Important Warnings**:

- There is no official documentation for the EZVIZ API, so the endpoints used are based on other similar projects. If EZVIZ changes something, this plugin might break.
- This plugin is tested with a limited number of devices. It may not cover every single EZVIZ device.
- Use this plugin at your own risk.
- This plugin is not officially affiliated with EZVIZ.

## Credits

This project is based on the original work by [Brandawg93](https://github.com/Brandawg93/homebridge-ezviz). The idea for this project is to improve and expand upon the original plugin, especially now that it is archived.

## License

This project is licensed under the Apache License 2.0 - see the [LICENSE](LICENSE) file for details.

## Support

If you find this plugin helpful, please consider:

- ⭐ Starring the repository
- 🐛 Reporting bugs and issues
- 💡 Suggesting new features
- 💰 [Supporting the project](https://paypal.me/viguza)

---

**Made with ❤️ for the Homebridge community**