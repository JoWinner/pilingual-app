# Pi-lingual real-time call audio implementation plan

> Execute the replay and device experiments against the milestones below before selecting a customer-facing engine. Proposed caps and timing thresholds are starting values for those experiments.

**Goal** — Deliver useful translated speech within two seconds at p95 on qualified WhatsApp routes, including during continuous speech, and preserve capture through overlap.

**Architecture** — A persistent Windows audio engine drives two isolated, independently paced translation routes. The first comparison covers the existing phrase engine, direct streaming speech-to-speech, and a selected-voice streaming path. Both curated and cloned voices use the shared media engine.

**Runtime** — Python customer worker, sounddevice and WASAPI, a stateful resampler, WebRTC AEC3, an OpenAI translation WebSocket adapter and the existing Convex account and billing service. Provider adapters stay out of the real-time audio callbacks.

**Design** — [Pi-lingual real-time call audio](../specs/2026-11-18-realtime-call-audio-design.md).

## 1. Capture a baseline that measures what people hear

**Files** — Extend the device-free wiring in `verify_dubbing.py`. Add `scripts/benchmark_dubbing.py` for paced fixtures and results, plus `tests/fixtures/dubbing/` for a small bilingual corpus and alignment manifest. Add metadata-only diagnostics in `airpods_call.py` and pass them through the existing worker event path in `control_board.py`.

- [ ] Make the replay accept two PCM sources with fixed sample clocks and explicit start, last intelligible input sample, clause-ready sample, and expected meaning. Start with EN↔PT and EN↔ZH, then add DE↔JA as a word-order stress test and EN↔AR as a routing regression. Include 2–5 s responses, 8–20 s continuous speech, mid-thought pauses, overlaps, named entities and corrections.
- [ ] Record source sample position, capture callback, VAD last voiced and release, queue entry/dequeue, ASR and MT boundaries, TTS start and first PCM, first meaningful render sample and render underruns. For cloud, also record last frame send and first playable receive. Join clocks with sample counters, `perf_counter_ns()` and test alignment markers. Capture process RSS and Windows commit headroom during startup and both legs under load.
- [ ] Write per-fixture results and aggregate p50/p95, timeout or drop count, percentage of all eligible items delivered within 2 s, and sample count. Require at least 95% delivered by the deadline including missing and unintelligible segments in the denominator. Report p95 for successful renders with its coverage. Measure short-turn and long-speech metrics independently. Label corpus performance by language, mode, direction and device.
- [ ] Run the original engine first. Repeat on this i5 host with the default backend when memory permits, then compare one CPU setting at a time to the same corpus. Use physical or remote digital loopback and a separate synthetic alignment marker to verify the Windows/WhatsApp/Bluetooth tail. A benchmark using a patched sink is valid for pipeline comparison only.

**Pass** — The same script can rank candidates on the same input. A deliberately delayed renderer and a missing clause both cause an audible-deadline failure. The test can distinguish provider first PCM from the first meaningful speech on the listener side.

## 2. Prove or disprove continuous interpretation

**Files** — Add `realtime_translation.py` for provider events, session lifecycle and 24 kHz framing. Use the replay runner first, so it can compare models without opening audio devices. Add a loopback test in `test_realtime_translation.py` with scripted provider events.

- [ ] Build a narrow session adapter accepting ordered 200 ms PCM blocks and returning PCM and transcript events. Open one independent session per target language, wait for configuration and send source audio at real-time cadence including silence. Send `session.close` and wait for the acknowledgement with a bounded deadline after render has been invalidated on Stop. Implement socket timeouts and discard all old-generation events after reconnect.
- [ ] Replay the pilot corpus through direct OpenAI WebSockets with a development credential from the environment and purpose-made fixtures. Score the models' output before investing in device integration. Compare both directions simultaneously to single-direction performance and measure the effect of optional source transcription. Verify what a complete billing interval includes against provider usage.
- [ ] In the same replay, measure when OpenAI's target transcript is available and send stable clauses into a warmed Fish Audio TTS WebSocket using an approved clone and a curated voice. Compare end-to-audible delay, voice consistency and usage with direct OpenAI playback and the staged path in Task 4. Give particular attention to one- and two-word replies. Play only the chosen voice on the tested route.
- [ ] Run the same first-audible and continuous tests on Azure Live Interpreter if the initial comparison exposes weak output languages, stability or prosody. Confirm each direction and clone availability on the account. Keep the provider adapter interchangeable through the same sample-based interface and event mapping.

**Pass** — Meaningful speech appears before the end of at least 90% of eligible continuous pilot clips in both directions. A candidate that cannot leave enough headroom for the measured device tail does not advance based on provider first-byte numbers. The replay proves that packets received from an old session cannot leak into the new one.

## 3. Remove the playback bottleneck and enable duplex

**Files** — Add `call_audio.py` for persistent streams, resampling and render ownership. Adapt `airpods_call.py` to preserve route selection and current session ownership and start the engine once. Keep the existing device/route tests in `test_airpods_call.py`, and add those for duplex and clock behavior in `test_call_audio.py`.

- [ ] Persist the two inputs and two outputs for the life of a call. Move playback out of the recognition/translation/synthesis worker and remove per-phrase lead and tail pads after verifying the warmed routes. Start processing the next item before the previous one finishes rendering. Feed local TTS chunks incrementally wherever the selected model supports it. Keep whole phrases bounded by time rather than count.
- [ ] Write testable input/render rings with monotonic frame indexes, bounded lag and explicit overflow/underrun counters. Measure CPU load and underruns at 40, 60 and 80 ms playout buffers. Set the smallest passing buffer per supported profile.
- [ ] Add AEC3 with the played headset PCM as a timestamped reverse reference. Measure clean and far-end-only capture, delayed echo, simultaneous speech and extended drift. Keep the threshold for ducking above residual echo. Retain an explicit safe mode for a failed AEC profile.
- [ ] Wire the dedicated session adapter to the same engine behind a developer switch. Verify that each source is sent only to its intended session and that only translated output is heard at the intended destination. Publish caption and timing events outside the media threads.
- [ ] Exercise Stop, Keyboard, Mic, device loss and typed outgoing TTS. Mute immediately invalidates the outgoing generation, and a typed reply owns outgoing playout until it finishes or is explicitly interrupted. Incoming routing stays live. On disconnect or overload discard stale audio as a unit and resume on current input. Reset within 250 ms if a safe boundary is unavailable after overload. A late chunk from a previous generation never reaches the cable or headset.

**Pass** — On a real WhatsApp call, score both listeners on the device-aware gates in the design. Include AirPods and a wired or USB reference headset on the same host. In an A/B replay, report how much lag came from the transport changes and how much came from the model change. Confirm a 30-minute two-leg soak does not develop increasing queue depth.

## 4. Improve offline and selected-voice paths

**Files** — Keep `airpods_translate.py` as the current model gateway. Add `streaming_cascade.py` for source-segment commit state. Extend `voice_providers.py` and `customer_service.py` only where the chosen adapter supports different PCM or incremental text behavior. Update `test_languages.py` and voice tests to cover pair and voice decisions.

- [ ] Compare the faster cached Mandarin TTS option with the existing VITS path, then compare Whisper beam 1 and 3 on the same utterances. Compare current endpointing with the adaptive clause decision. Benchmark stateful sherpa-onnx EN/Chinese ASR and one rolling Whisper candidate for broader coverage, with two streams active.
- [ ] For the selected-voice online route, compare Deepgram Nova-3 with fixed-source Azure intermediate translation where it can replace two stages. Commit stable source spans in order, carry context, preserve immutable speech already committed to the render queue, and submit only new target text. Score that policy against stable-prefix revision, late negation and numbers split across updates.
- [ ] Compare Fish HTTP streaming with incremental Fish WebSocket synthesis using the same reference ID. Test ElevenLabs Flash over its single-voice TTS WebSocket and Eleven v4 over its dialogue WebSocket and the existing HTTP adapter. Include a clone and a curated voice in each test. Compare first audible speech for short replies, long-clause prosody, accented pronunciation, and usage for canceled work before choosing the product voice path.

**Pass** — No duplicate speech or regression in critical meaning. Users keep their selected voice and offline behavior. Publish separate pair/profile performance, and qualify a route for the real-time beta only when it meets the same deadline and overlap gates.

## 5. Gate customer rollout

**Files** — `control_board.py`, `customer_service.py`, relevant Convex account/voice modules and `docs/user-build-deployment.md`. Add session endpoint and quota coverage alongside current account/voice tests when the commercial transport is selected.

- [ ] Reserve one idempotent call lease with two authorized direction claims. Keep current character-based clone usage distinct from streaming-time usage. Validate device entitlement, target routes, concurrency, expiry and hard stop. Verify metering across restart and reconnect and confirm whether silence is billed. Keep provider keys out of the packaged app.
- [ ] Add one $170 USD monthly subscription for the new offer. A paid monthly period grants one 420-minute company balance shared by OpenAI direct voice and the outgoing Fish S2.1 Pro clone. Meter each translated call once per elapsed second. Keep separate provider-duration and synthesis-usage records for cost reconciliation. Test concurrent PCs, monthly reset with no rollover, reconnects, duplicate billing events and balance exhaustion. Update checkout, entitlement rules and customer-facing terms together when launching the offer, and preserve existing paid entitlements during migration.
- [ ] Choose secured direct media or a regional media relay after measuring the two paths against the same deadline. Document consent and data flow for both source speakers, regional behavior, clear per-route fallback and disablement. Do not enable streaming source upload for offline sessions.
- [ ] Package and test on the existing Windows customer build, including AirPods route change, account revocation, exceeded quota, bad network, optional captions and the current text-only path. Enable a limited cohort of passing pairs and device profiles, with a kill switch at call start and no automatic cloud downgrade that changes a user's voice or privacy setting.

**Pass** — Repeat the joined-call test on the packaged build and show per-direction latency, deadline misses, bilingual quality, capture-retention and recovery outcomes. Advance based on measured release gates and per-call cost. Label the performance of each production route independently.
