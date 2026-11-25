# Realtime call development

The developer entry point uses the existing Windows microphone, headphone and WhatsApp cable routes. The OpenAI interpreter runs independently on each route. The optional Fish S2.1 Pro voice consumes the translated text for the outgoing route. The renderer drops stale audio rather than accumulating a phrase backlog.

## Prepare paired fixtures

```powershell
.\.venv\Scripts\python.exe -X utf8 verify_dubbing.py --caller-language pt --write-fixtures output\call-fixtures --fixtures-only
.\.venv\Scripts\python.exe -X utf8 verify_dubbing.py --caller-language pt --paced-output
```

The first command writes synthetic source tracks. The second runs the offline pipeline with a software sink. Its onset estimates exclude the physical playback path and WhatsApp transport. A Windows CTranslate2 allocation failure can be isolated by trying the same command in a process with `CT2_USE_MKL=0`. Treat a CPU-backend change as a separate benchmark candidate.

Put the development OpenAI key under `[openai_live_translate]` as `api_key` in
`voice-providers.ini`, then replay the two source tracks. The INI key takes priority;
`OPENAI_API_KEY` is an optional environment fallback. Replay, direct calls and the local
managed relay all use this lookup.

```powershell
.\.venv\Scripts\python.exe -X utf8 -m scripts.replay_realtime --local output\call-fixtures\local.wav --caller output\call-fixtures\caller.wav --output output\call-replay
```

Add `--fish-reference <approved-reference-id>` for the clone comparison. Fish Audio reads
`api_key` under `[fish_audio]` in the project's `voice-providers.ini` first, with
`FISH_API_KEY` as an optional environment fallback. This applies to replay, direct realtime
calls and the local managed relay. No Windows environment variable is required for Fish Audio
when the INI key is present.

The replay writes the two translated audio tracks and a JSON trace containing synthetic translations and timing metadata. Use it with purpose-made fixtures. For deadline scoring, annotate confirmed clause alignment on a common sample clock and run `python -m scripts.benchmark_dubbing <manifest.json>`. The manifest contains `sample_rate`, a list of `clauses` with `id`, `direction`, `kind`, `context_sample` and `source_end_sample`, and a `rendered` object keyed by clause ID with `sample` and `intelligible`. A missing annotation counts as a missed clause.

## Test Windows audio

```powershell
.\.venv\Scripts\python.exe -X utf8 airpods_call.py --check
.\.venv\Scripts\python.exe -X utf8 airpods_call.py --realtime --caller-language pt
```

The realtime command streams both speakers' audio to OpenAI. Use a test call with participants who agree to the cloud audio path. Configure the two cables as in the README. Keep the OpenAI and Fish keys in `voice-providers.ini` or the environment, and use the same Fish option as in the replay if desired.

## Run the managed relay locally

Configure `PILINGUAL_CONVEX_SITE_URL` for an isolated Convex deployment, `PILINGUAL_REALTIME_RELAY_SECRET` on both the relay and Convex, and the provider keys on the relay. The relay binds to loopback. Put a TLS reverse proxy in front of it for remote test clients.

```powershell
.\.venv\Scripts\python.exe -X utf8 realtime_relay.py --port 8768
```

Use a device token from the same development deployment as `PILINGUAL_DEVICE_TOKEN`, then run:

```powershell
.\.venv\Scripts\python.exe -X utf8 airpods_call.py --realtime --caller-language pt --relay-url ws://127.0.0.1:8768/v1/media
```

The desktop uses the device token. The relay validates the paid period and reserves up to ten seconds at a time before forwarding audio to either provider. It stops forwarding when the lease expires. Both directions share the company's 420-minute balance. On clean shutdown the relay releases the unused time. A relay crash can consume its final reserved block. Set `--voice-id <authorized-clone-record-id>` to select a Fish clone through the relay.

The [hosted relay instructions](../relay_host/README.md) cover the isolated Vercel bundle, server environment variables and deployment checks.

The customer enrollment portal offers the $170 USD monthly plan when Convex has the rollout flag, the monthly Stripe Price ID, the relay credential and a secure relay URL. Its terms checkbox authorizes recurring monthly payments. Use an isolated Stripe sandbox to verify checkout, the signed webhook, PC enrollment and the paid term before enabling the plan in production. The [billing setup](billing-setup.md) lists the required settings and acceptance checks.

## Verification

```powershell
.\.venv\Scripts\python.exe -X utf8 -m unittest discover -q
node --import tsx --test --test-concurrency=1 backend-tests/*.test.ts test_billing.mjs
npm.cmd run typecheck
```

The local protocol tests use loopback WebSockets. Provider latency, sustained hardware overlap, clone quality, charge reconciliation and the two-second deadline on a joined call require live pilot results.
