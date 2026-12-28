# Troubleshooting

## Camera Not Showing Video
- Ensure RTSP is enabled on your camera
- Check that Video & Picture Encryption is enabled
- Verify camera credentials are correct
- Check network connectivity
- If the log warns that EZVIZ reported no local IP address for the camera, it's offline. The plugin picks it up within about a minute of it coming back, without a restart

## "streams HEVC video, which HomeKit can't play"
HomeKit live view only plays H.264. Some cameras (for example the C6N) stream H.265/HEVC, so the plugin converts their live view to H.264 with ffmpeg. This works, but uses noticeably more CPU than passing H.264 through, which can matter on a Raspberry Pi or with several cameras. If the EZVIZ app lets you set the camera's video encoding to H.264, doing so avoids the conversion

## "The bundled ffmpeg from ffmpeg-for-homebridge is missing"
The plugin ships ffmpeg through the `ffmpeg-for-homebridge` package, which downloads it in an npm install script. Newer npm versions can skip install scripts unless they're approved, leaving the plugin without its ffmpeg. If this warning appears:
- The plugin falls back to a system-installed `ffmpeg` if there is one (a warning). With no ffmpeg at all (an error), live view, snapshots and recording won't work
- To restore the bundled ffmpeg, run this from your Homebridge storage folder (usually `/var/lib/homebridge`, or `~/.homebridge`), then restart Homebridge:
  ```bash
  npm install @viguza/homebridge-ezviz --allow-scripts=ffmpeg-for-homebridge
  ```
- Or install ffmpeg on the system (for example `sudo apt install ffmpeg` or `brew install ffmpeg`)

## Live View or Snapshots Are Slow to Appear
The plugin keeps a stream open to each regular IP camera so live view and snapshots can start right away. For the first few seconds after a restart or a camera reconnecting, they have to wait for the camera instead.

If the connection drops, an open live view closes and has to be reopened, and the plugin reconnects on its own. If the camera also streams to an NVR or another app over RTSP and one of them stops working, the camera may have reached its connection limit. Please report the model if that happens.

Battery cameras, doorbells and peepholes don't get this, since a permanent connection would drain them (`enableHksv` does open one while recording is on). For those, each view waits for the camera to connect and send its next full picture. If the camera lets you change the I-frame interval, a shorter one (1 second) helps

## Motion Is Detected Late
Motion normally arrives in real time over EZVIZ's MQTT push service, with a poll every 30 seconds as a fallback (adjustable with `motionPollInterval`, down to 5 seconds, for all cameras or a single one; cameras are checked independently, so their order in the config doesn't matter). Look for `MQTT push connected — real-time alerts active` in the log at startup. If it's missing, or the motion log lines show `(poll)` instead of `(MQTT)`, only the fallback is working; enable Debug mode and check the `MQTT` log lines to see why.

HomeKit notifications normally arrive a little after the EZVIZ app's own, since the alert also has to go through Homebridge and your home hub

## No Snapshot When the Alarm Is Armed
When the alarm is armed, motion alarms carry a picture that the plugin serves as the camera snapshot. With "Video & Picture Encryption" on, these pictures are encrypted; the plugin decrypts them with the camera's verification code (`code` in the camera settings). If the log shows `Cannot decrypt alarm picture`, the verification code in the plugin settings is wrong. Any picture that cannot be decrypted falls back to a live RTSP grab.

## Recordings Don't Appear in the Home App
Recording needs all of these:
- `enableHksv` turned on in the plugin settings
- A home hub (HomePod or Apple TV) and an iCloud+ plan that covers the number of cameras you have
- "Stream & Allow Recording" selected in each camera's Recording Options in the Home app, for when you're home and away. This is separate from its notification settings

Use version 2.4.2 or newer: before it, recordings could stop after restarting Homebridge. If they stopped with an older version, restart your home hubs once after updating.

## Smart Plug Not Responding
- Verify the verification code is correct
- Check that the plug is online in the EZVIZ app
- Ensure the plug is connected to your network

## Authentication Errors
- Double-check your email and password
- Verify your region code is correct
- Try logging into the EZVIZ app to confirm credentials

## Debug mode

Enable debug mode for detailed logging:

1. In the Homebridge UI, turn on Debug Mode for the plugin's child bridge, or for all of Homebridge
2. Restart it and reproduce the problem
3. Turn it off afterwards, since it makes the log grow quickly

For recording problems, also put this in the `DEBUG` field next to it, to see what the home hub asks for:

```
HAP-NodeJS:Camera:RecordingManagement,HAP-NodeJS:DataStream:*,HAP-NodeJS:HKSV
```

## Still stuck?

Search the [existing issues](https://github.com/viguza/homebridge-ezviz/issues?q=is%3Aissue), and [open a new one](https://github.com/viguza/homebridge-ezviz/issues/new/choose) if yours isn't there. Include the device model, your configuration without credentials, and the log. The plugin masks camera credentials in RTSP URLs, but review the log before sharing it anyway.

[← Back to the README](../README.md)
