# saoirse-server

For the iPhone companion and its persistent relay, follow the [companion setup](../README.md). Vercel uses Neon when `COMPANION_DATABASE_URL` is set. The standalone Node relay can use `COMPANION_DB` for SQLite. Run `npm run build` before `npm start`.


The AI server behind the Saoirse StackChan. It speaks the xiaozhi v1 WebSocket protocol to the robot and answers as Saoirse: ElevenLabs Scribe for speech-to-text, an OpenAI-compatible LLM (OpenRouter → `openai/gpt-oss-20b` on Groq by default), ElevenLabs Flash v2.5 for the voice, streamed back as 60 ms Opus frames at 24 kHz (the robot's speaker rate, so it plays without resampling; the microphone side stays 16 kHz). Design: `docs/superpowers/specs/2026-10-27-saoirse-design.md` (in the repository root, not under `saoirse-server/`).

## Endpoints

- `POST /api/vision` — the robot's photo upload (multipart `question` + `file`, sent by its `self.camera.take_photo` tool). Same bearer token as the WebSocket. Answers `{"success":true,"text":…}` from the vision model.
- `POST /api/ota?k=<OTA_SECRET>` — the robot's boot check (`OTA_SECRET` is required when set; the reply hands out the WebSocket token, so set it in production). Returns the WebSocket URL, the device token, server time and the robot's own firmware version (so no upgrade is offered).
- `WS /api/ws` — one conversation session per connection. Requires `Authorization: Bearer <SAOIRSE_DEVICE_TOKEN>`. Locally the token is enforced only when `SAOIRSE_DEVICE_TOKEN` is set (leave it empty and the endpoint is open; the server logs a warning at startup). On Vercel (`VERCEL` set) an empty token is a startup error.

## Run locally

```bash
cp companion.env.example .env.local   # fill in LLM_API_KEY, ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, SAOIRSE_DEVICE_TOKEN
npm install
npm run dev                  # http://0.0.0.0:8765 — OTA at /api/ota, WS at /api/ws
```

Point the robot at `http://<this-mac-ip>:8765/api/ota` (firmware `CONFIG_OTA_URL`) to test on the LAN.

## Test

```bash
npm test             # unit + protocol tests (no keys needed)
npm run typecheck
npm run fake-robot -- --wav test/fixtures/question.wav --token "$SAOIRSE_DEVICE_TOKEN" [--url wss://…/api/ws] [--out reply.wav]
```

The fake robot plays a 16 kHz mono WAV through the whole pipeline like the real device and writes the spoken reply to a WAV at the rate the server's hello announces (24 kHz). Make a fixture with `say -o q.aiff "what time is it" && afconvert -f WAVE -d LEI16@16000 -c 1 q.aiff test/fixtures/question.wav`.

## Deploy (Vercel)

```bash
vercel link --yes --project saoirse-server
vercel env add <NAME> production      # one per variable in .env.example (never commit keys)
vercel deploy --prod --yes
```

Then set `PUBLIC_WS_URL=wss://<your-host>/api/ws` and redeploy. To point the robot at the deployment, copy `firmware/sdkconfig.defaults.saoirse.example` to `firmware/sdkconfig.defaults.local` (repository root; the file is created by the firmware plan and is the intended mechanism) and set `CONFIG_OTA_URL="https://<deployment-host>/api/ota"`. `vercel.json` disables framework detection (so `api/` builds as functions), serves no static files, bundles the `opusscript` WASM into the WebSocket function, and sets `maxDuration` 300 s (Hobby's cap; sessions close themselves after 60 s of silence).

## Configuration notes

- `OPUS_CODEC`: `wasm` (default) or `native`. The native `@discordjs/opus` crashed the process on quiet audio on macOS arm64, so WASM is the default everywhere.
- `LLM_REASONING_EFFORT` (default `low`) and `LLM_MAX_TOKENS` (default 400): `gpt-oss-20b` is a reasoning model; without these it spends its whole budget thinking and says nothing. Set effort to `none` for non-OpenRouter backends.
- `LLM_FALLBACK_*`: a second OpenAI-compatible model used only when the primary fails before producing any text. `LLM_FALLBACK_REASONING_EFFORT` defaults to `none` (no `reasoning` field is sent) because DeepSeek-style APIs can reject it with a non-retryable 400.
- VAD: `VAD_RMS_THRESHOLD` (0.015), `VAD_SILENCE_MS` (1200: a thinking pause mid-sentence must not end the utterance), `VAD_MIN_SPEECH_MS` (180), `VAD_PREROLL_MS` (300).
- `ECHO_GUARD_MS` (250): microphone audio ignored after `tts stop`. The robot only opens its microphone once it has switched back to listening, which happens after the stop that already trails playback by 500 ms, so this only needs to cover that switch. `WAKE_GUARD_MS` (800): audio ignored after the `listen start` that follows a wake word, while the robot plays its popup chime into the open microphone.
- Every utterance is logged with its length and peak level (`utterance 1860 ms, peak rms 0.071: "..."`), including those the STT returned empty for.
- Deadlines: `STT_TIMEOUT_MS` (10000, one transcription request), `LLM_TIMEOUT_MS` (15000, the whole reply stream including any fallback attempt), `TTS_TIMEOUT_MS` (10000, each sentence). Each bounds receiving the upstream response, not the time spent playing it out. A timeout ends the turn with a logged `process error` and, if speech had started, a `tts stop`. A barge-in (`abort`) or socket close cancels the turn's in-flight requests.
- Robot tools: on each session the server sends MCP `initialize` (with the vision upload URL and token) and `tools/list`, and offers the tools in `DEVICE_TOOLS` (default: camera, head angles, light colour, reminders, device status, volume, screen brightness and theme; never reboot or firmware upgrade) to the LLM as function tools. A turn may take up to 4 LLM rounds (a relative change such as "louder" reads the device status first); each photo call is preceded by the fixed line "Let me look." `VISION_MODEL` (default `google/gemini-3.5-flash-lite`), `VISION_BASE_URL` / `VISION_API_KEY` (default: the LLM's), `VISION_TIMEOUT_MS` (15000), `VISION_MAX_BYTES` (3 MiB), `PUBLIC_VISION_URL` (default derived from `PUBLIC_WS_URL`), `TOOL_TIMEOUT_CAMERA_MS` (25000), `TOOL_TIMEOUT_MS` (8000).
- Server tools (`SERVER_TOOLS`, default `get_weather,web_search,calculate,convert_units`): weather from Open-Meteo (free, no key; home `WEATHER_PLACE` London at `WEATHER_LATITUDE`/`WEATHER_LONGITUDE`, other places geocoded), web search through `SEARCH_MODEL` (default `perplexity/sonar` on the LLM key, about half a cent per search; `SEARCH_TIMEOUT_MS` 15000), and an exact calculator and unit converter so she never does arithmetic herself.
- `DEVICE_TZ` (default `UTC`): the robot's IANA time zone, e.g. `Europe/London`. It sets the OTA `timezone_offset` (the robot's clock; Vercel itself runs in UTC) and the `Current local time:` line appended to the system prompt.
- `@discordjs/opus` is an optional dependency (native codec, opt-in via `OPUS_CODEC=native`); `npm install --omit=optional` skips it.

### Live cards and privacy

Firmware 1.6.2 accepts weather and transport cards over the existing voice connection.
Ask for the weather, the next Tube at a named station, or a bus at a named stop.
Specify a route, direction, stop letter, or stop code to narrow the predictions.
TfL returns live arrivals and can report an empty board. These cards cover upcoming
services rather than complete future-date timetables.

“When is the next northbound bus arriving?” uses Elms Road / Windmill on the
Common Stop C. Ask for the next southbound bus to use Stop J.

National Rail uses the public Darwin station board. Subscribe to the Rail Data
Marketplace's **Live Departure Board** and save its Consumer Key as the
`RAIL_DATA_API_KEY` production secret. Existing direct Darwin connections can
use `DARWIN_AUTHORIZATION` with the complete Basic Authorization header.
Use a station's three-letter CRS code to disambiguate. If `SERVER_TOOLS` is
overridden, include `get_london_departures` to enable the transport tool.

`LOG_CONVERSATION=true` opts into logging transcripts and tool details. By
default the server logs timings and tool outcomes. `SPEECH_GAIN` sets the
speech signal gain (1.25 by default, 1 disables amplification). The robot's
speaker volume remains separately adjustable by voice or in its settings.

## iCloud Calendar

In the `saoirse-server` project, add the following to the Production environment and deploy the updated server:

| Name | Value |
| --- | --- |
| `ICLOUD_CALENDAR_NAME` | The exact name of one existing iCloud calendar |
| `ICLOUD_CALENDAR_ACCOUNT` | Your Apple Account email address, stored as a Secret |
| `ICLOUD_CALENDAR_APP_PASSWORD` | An [Apple app-specific password](https://support.apple.com/en-us/102654), stored as a Secret |

For a local run, use `.env.local`. `SAOIRSE_DEVICE_TOKEN` protects the voice connection and `OTA_SECRET` protects the endpoint that hands out that token. Both are required when the calendar is enabled. Use `DEVICE_TZ` for local dates and times. Remove `ICLOUD_CALENDAR_NAME` and redeploy to disable the feature.

Try “What’s on my calendar tomorrow?” or “Add piano practice to my calendar tomorrow from three to four in the afternoon.” To edit a one-off event without guests, give its current title and date, then say what should change. After hearing the preview, say “confirm calendar change” within 45 seconds to save it. Say “cancel calendar change” to discard it. A different request discards the pending change.

The Apple credential stays on the server. Calendar results go to the robot display and the existing speech synthesis service. The language model interprets calendar requests from speech transcripts. Event results are kept out of the language model’s input and normal conversation history.

### Voice response caching and timing

Each WebSocket connection keeps up to five fixed confirmations as post-gain PCM for the selected voice. Only complete clips up to 30 frames qualify, for a total of at most 432000 bytes of PCM. Reconnects start cold. Each replay uses the current Opus encoder. Free-form responses and personal results are excluded.

Assistant mode and departure planning start work while the introductory phrase is prepared. A cached introduction may be skipped if the task finishes within the shorter of 100 ms and the observed initial synthesis time. Direct device actions retain their original order. Set `SAOIRSE_VOICE_CACHE=0` and restart or redeploy to disable both caching and parallel feedback.

The `voice timing` log records milliseconds from transcription request to estimated answer playback including queued audio. It also reports synthesis cache hits, introductory audio duration and packet timing. Device output and microphone endpointing need separate measurements.
