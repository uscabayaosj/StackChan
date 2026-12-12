# Saoirse’s original plush animation · 1.6.35

This patch keeps the original portrait, body shape, headset, tilts, giggle and standby snore. It reuses the existing 29 tiles. The robot does no additional 3D rendering, runs no new timers, and has no new motion commands. The shoulder motion uses two 64 × 20 windows on the same image. Each 44 × 40 eye window includes the elevated thinking gaze.

The source poses have slightly different fabric shading. During decoding, the renderer blends the eyelids into the matching head pose inside the existing sprite buffer. A two-pixel feather surrounds each eye. The tilted thinking eyes stay covered during speech. Side glances use the same artwork on two heads, so the renderer reuses blank rows for a transparency mask. Both heads keep their own fabric when the eyes move.

The attention cue reads an accepted tracking request without waiting on the tracking lock. Only an active, allowed search with a reliable off-centre bearing younger than 330 ms can direct the eyes. Manual overrides and reply changes invalidate the job. A missed lock leaves the gaze centred. A software cue does not guarantee a visible lead over physical movement.

Mouth opening uses the original thresholds of 12 and 52 on a scale of 0 to 100. Lower release thresholds of 8 and 42 reduce flicker. A full mouth closes over two silent display samples. The mic follows the same three states. The audio and motor paths are unchanged.

## Verification on 12 December 2026

The verification build used ESP-IDF 5.5.4 for ESP32-S3 and a non-routable test OTA address. Do not flash the test image. The [firmware procedure](../../README.md#prepare-saoirse) covers the device-specific build and rollback.

| Measurement | 1.6.34 | 1.6.35 |
| --- | ---: | ---: |
| App image in a 5,177,344-byte slot | 5,028,512 | 5,030,896 |
| Slot space remaining, bytes | 148,832 | 146,448 |
| Compressed artwork, bytes | 194,113 | 194,113 |
| Decoded artwork, bytes | 571,488 | 571,488 |
| All pixels submitted in 379 frames | 665,098 | 627,658 |
| Display transfers in the same run | 192 | 229 |
| Pixels during 227 standby frames before snoring | 58,880 | 83,520 |
| Pixels during 40 speaking frames | 115,664 | 52,128 |
| Mouth changes after the first speaking pose | 26 | 10 |

These figures describe one scripted sequence in the host LVGL renderer. The speech sample deliberately crosses the old thresholds repeatedly. The updated face sends fewer pixels in this sequence and uses more small transfers, particularly in standby. A robot that spends most of its time waiting can do more display work overall. The simulation does not measure physical frame rate, bus time, energy, free heap or speech quality. The extra image objects and state use some memory beyond the shared artwork.

Both versions produced repeatable frames. Partial and forced full redraws matched outside the floating heart. The small differences inside the moving heart were identical across versions. The harness checks snore recurrence and interruption, gaze, blinks, thinking, mouth and mic timing, captions, petting, the shutter, shutdown and cleanup. Camera, audio and speaker-direction inputs are simulated. The waveform and eye-direction tests are separate from the display test.

The first 1.6.35 preview changed 2,762 pixels in the eye area during the first blink. The corrected preview changes 770. The regression test compares both eyes against the open pose across 18 frames, excluding independent mouth and cheek overlays. It fails on the previous preview and finds zero changed pixels outside the eye regions after the correction. Display traffic and sprite memory stayed the same across the two 1.6.35 builds.

## Reproduce on macOS

The [patch](../saoirse-plush-motion.patch) follows the 1.6.34 polling patch. Prepare two copies using the companion instructions and stop the first one just before applying the motion patch. Both need the same original artwork. Build a copy with IDF first so the LVGL and toolkit dependencies are present. Use an ordinary development environment with CMake, Ninja, a C++17 compiler, zlib, Python 3 and Node.js.

From this folder, set BASE and NEW to the two prepared firmware directories.

```sh
c++ -std=c++17 -Wall -Wextra -I"$NEW/main" ../plush-motion-test.cpp -o "$TMPDIR/plush-motion-test"
"$TMPDIR/plush-motion-test"
bash reproduce.sh "$BASE" "$NEW" "$NEW"
```

The script uses a private temporary folder, compiles the real plush renderer, runs simulated time at 33 ms per refresh with a 320 × 20 draw buffer, and captures one 320 × 240 RGB565 frame every 66 ms. A second partial run checks determinism. A full repaint checks missed invalidations. Set CAPTURE to the folder printed at the end of the successful run.

```sh
node preview.mjs "$CAPTURE"
ffmpeg -f rawvideo -pixel_format rgb565le -video_size 320x240 -framerate 500/33 \
  -i "$CAPTURE/candidate/frames.rgb565" -c:v libx264 -crf 13 -preset slow \
  -pix_fmt yuv420p -movflags +faststart -an preview/Saoirse.mp4
```

Open the generated preview/Saoirse.html for the two recordings. The standalone file embeds lossless frame changes, supports seeking and slow playback, and starts paused with Reduce Motion. Use Listen, Think and Speak to compare interactions at normal speed. The optional MP4 is a silent, compressed copy of the updated view.

To compare two 1.6.35 captures, run `node preview.mjs "$CAPTURE" "$EARLIER_CAPTURE"`. This also creates preview/Blink.html with the earlier candidate on the left and the correction on the right. The double blink loops at quarter speed. Scrub or choose another gesture to exit the loop.

Before installing on the CoreS3, the remaining checks are device identity, rollback backup and a build with the correct private relay setting. After installation, confirm left and right tracking, audio continuity, standby behaviour, wake, touch and camera on the actual robot.
