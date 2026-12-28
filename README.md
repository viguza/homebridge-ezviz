<p align="center">
  <img src="assets/banner.png" alt="homebridge-ezviz: your EZVIZ cameras in the Apple Home app" width="100%">
</p>

<p align="center">
  <a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img src="https://badgen.net/badge/homebridge/verified/purple" alt="Verified by Homebridge"></a>
  <a href="https://www.npmjs.com/package/@viguza/homebridge-ezviz"><img src="https://img.shields.io/npm/v/%40viguza%2Fhomebridge-ezviz" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@viguza/homebridge-ezviz"><img src="https://img.shields.io/npm/d18m/%40viguza%2Fhomebridge-ezviz" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/%40viguza%2Fhomebridge-ezviz" alt="License"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/configuration.md">Configuration</a> ·
  <a href="docs/troubleshooting.md">Troubleshooting</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

Most EZVIZ devices don't support Apple Home. This [Homebridge](https://homebridge.io/) plugin adds your cameras to it, along with your EZVIZ smart plugs and alarm modes, so you can use them from the Home app, Siri and automations.

## What you get

- 📹 **Live view and snapshots that open right away.** The plugin keeps a stream ready for each regular IP camera, so there's no wait for it to connect.
- 🚨 **Motion alerts in real time.** EZVIZ pushes them as they happen. They arrive with a picture and can trigger any automation.
- 🎥 **HomeKit Secure Video.** Record to iCloud when something moves, including the seconds before it did.
- 🛡️ **Alarm modes.** Arm and disarm EZVIZ from the Home app, and see changes made in the EZVIZ app.
- 🔌 **Smart plugs.** Turn them on and off, by hand, by voice or on a schedule.
- 🙈 **Privacy mode.** Turn a camera off from the Home app, on models that support it.

## Quick start

**You need** Homebridge 1.8 or newer (2.x included), Node.js 22, 24 or 26, and an EZVIZ account. Homebridge has to be on the same network as your cameras.

**1. Prepare each camera in the EZVIZ app**

- Turn on **Video & Picture Encryption** in the camera's privacy settings.
- Turn on **RTSP**: go to Settings → LAN Live View, scan, select the camera, tap the settings icon and open Local Service Settings.

**2. Install the plugin**

In the Homebridge UI, open **Plugins**, search for `ezviz` and install `@viguza/homebridge-ezviz`. Or from a terminal:

```bash
npm install -g @viguza/homebridge-ezviz
```

**3. Add your account and cameras**

In the plugin's settings, enter your EZVIZ email, password and region. Then add each camera with its serial number and verification code, both on its label. Restart Homebridge, and your devices will show up in the Home app.

To record video, turn on **Enable HomeKit Secure Video** too. It needs a home hub (HomePod or Apple TV) and an iCloud+ plan.

Every setting is explained in [Configuration](docs/configuration.md) and [Alarm Mode](docs/alarm-mode.md).

## Supported devices

| | Live view and snapshots | Motion | Secure Video | Opens right away |
|---|:---:|:---:|:---:|:---:|
| Indoor and outdoor cameras | ✅ | ✅ | ✅ | ✅ |
| Dual-lens cameras, such as the H9c | ✅ | ✅ | ✅ | ✅ |
| Battery cameras | ✅ | ✅ | ⚠️ | — |
| Doorbells and peepholes | ✅ | ✅ | ⚠️ | — |

Smart plugs work as switches.

- For dual-lens cameras, turn on **Dual Camera** in the camera's settings. Each lens appears as its own camera.
- Cameras must support **RTSP**. Without it there's no video, and some battery models don't have it.
- ⚠️ Secure Video keeps a permanent connection to the camera, which drains batteries.
- Cameras that only stream H.265, like some C6N, work too, but converting their video uses more CPU.
- Two-way audio, moving the camera and doorbell button presses aren't supported yet.

There are many EZVIZ models, and only a few can be tested directly. If yours works, or doesn't, [let us know](https://github.com/viguza/homebridge-ezviz/issues/new/choose).

## Something not working?

<details>
<summary><b>There's no video</b></summary>

Check that RTSP and Video & Picture Encryption are both on, and that the verification code is right. Some cameras turn RTSP off after a power cut. The [RTSP check](docs/configuration.md#rtsp-check) can warn you when that happens.
</details>

<details>
<summary><b>I get notifications but no recordings</b></summary>

They're separate settings. In the Home app, open the camera's Recording Options and select "Stream & Allow Recording". Then see the [full checklist](docs/troubleshooting.md#recordings-dont-appear-in-the-home-app).
</details>

<details>
<summary><b>Motion alerts are late</b></summary>

Look for `MQTT push connected` in the log. Without it, the plugin only checks for motion every 30 seconds. [More about this](docs/troubleshooting.md#motion-is-detected-late).
</details>

See [Troubleshooting](docs/troubleshooting.md) for everything else.

## Contributing

Bug reports, fixes and new device support are all welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to get started, and [EZVIZ_API.md](EZVIZ_API.md) documents what we know about the EZVIZ API. To report a vulnerability, follow [SECURITY.md](SECURITY.md).

If the plugin is useful to you, a ⭐ helps others find it. You can also [sponsor it on GitHub](https://github.com/sponsors/viguza) or [through PayPal](https://paypal.me/viguza).

## Credits

This plugin continues the original [homebridge-ezviz](https://github.com/Brandawg93/homebridge-ezviz) by [Brandawg93](https://github.com/Brandawg93), now archived. Thanks to [everyone who has contributed](https://github.com/viguza/homebridge-ezviz/graphs/contributors), and to all who report issues and test fixes.

## Disclaimer

This is an independent project, not affiliated with or endorsed by EZVIZ, Apple or Homebridge. EZVIZ has no public API, so a change on their side can break the plugin.

Licensed under the [Apache License 2.0](LICENSE).
