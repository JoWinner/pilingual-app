# Pilingual engineering and release handoff

Snapshot as of 26 November 2026. This is the starting point for a future maintainer. The linked runbooks cover individual systems in more detail. Their older verification notes and prices describe the release dates noted there.

## Where things stand

| Surface | Source of truth | Last released code |
| --- | --- | --- |
| Windows developer and customer editions, Convex backend, relay | Private [pilingual-app](https://github.com/JoWinner/pilingual-app), `main` | `568a79a` |
| Public site, download and browser portals | Private [pilingual-website](https://github.com/JoWinner/pilingual-website), `main` | `890a6b4` |
| Public prototype | [Pilingual](https://github.com/JoWinner/Pilingual) | `ca31f19`, original bench and control board |

The private app `main` contains both editions. The old `user-build` branch is a historical checkpoint. `a6b7aa4` is useful when comparing against the original developer edition. The app repository also has a `website/` copy for local development, fixtures and installer policy inputs. The standalone website repository controls Vercel publication. Sync shared portal or policy changes deliberately. The two trees have already diverged in release-specific files such as the download page.

The Windows customer demo shipped as **1.0.4**, an unsigned x64 MSI for Windows 10 and later. The public site, installer and demo relay were deployed and checked on 26 November. The five-minute entitlement was granted to the owner test company. It was a total company allowance shared across its PCs, with a fixed expiry of **3 December 2026 at 07:02 UTC**. We restored time spent during release verification once and confirmed 300,000 ms remained at handoff. Treat that as historical evidence rather than a current entitlement reading.

At release, the $170/month realtime Stripe Price existed in live mode. Paid realtime checkout was disabled. The demo used a separate, capped relay on the existing Vercel Hobby team. The earlier annual license and managed voice code remained available. Confirm the current deployment values and dashboard status before resuming sales or demo work.

## How we got here

| Milestone | What changed and why |
| --- | --- |
| Audio bench and local prototype, `ca31f19` → `a6b7aa4` | Started by proving that Windows could capture and play through AirPods. Added one-direction experiments, then two simultaneous paths for WhatsApp Desktop. The browser control board made checks, transcript review, typed spoken replies and JSON timing reports repeatable. Offline phrase translation kept those experiments usable without API credentials. |
| Customer edition, `da39f36` → `475ce2c` | Kept the shared audio engine and added a separate customer board, activation, company seats, managed speech quotas and private clones. Added Clerk browser sign-in, Stripe checkout, the affiliate portal and the owner portal. The backend became the authority for account access and usage. |
| Installer and policies, `0cbb36c` → `a62267a` | Added PyInstaller and WiX packaging, published customer policies and gave Preview its own product identity. Persisted custom install paths so uninstall removes the right directory. Refreshed PortAudio enumeration before idle checks and calls after discovering that a long-running board could retain stale endpoints. Added help and clearer error feedback. |
| Streaming and billing, `e8f72e4` → `fa7ea18` | Added two OpenAI realtime translation streams, Fish streaming synthesis for the outgoing clone and server-side call leases. Added the single $170 monthly offering, with a 420-minute shared company balance and three default PC seats. Kept the old offline path, typed replies, account and voice tools. Replaced bundled Piper speech with Windows Speech for the 1.0.4 customer build. |
| Demo and publication, `500bdca` → `568a79a` | Split the demo and paid relay credentials. Added an audited five-minute owner grant and one-time handoff. The first live tests exposed slow provider startup, an overly short authorization renewal window and audio packet bursts rejected as too fast. Increased startup timeouts, started renewals earlier and paced queued frames by elapsed time per direction. Verified standard speech, a synthetic private clone and two-way translated audio through the deployed relay. Published the installer to Vercel Blob with a checksum and linked it from the site. |

Earlier work is preserved for context in the [November 11 business memo](../PI-LINGUAL-COMMERCIAL-PLAN.md), [owner and affiliate dashboard proposal](admin-dashboard-plan.md), [customer build plan](superpowers/plans/2026-11-16-user-build.md), and [realtime audio design](superpowers/specs/2026-11-18-realtime-call-audio-design.md). These are dated proposals. Their offers and suggested implementations may differ from what shipped. The 1.0.0 and 1.0.1 package records in [user build deployment](user-build-deployment.md) describe those builds specifically, including their limited verification.

## Developer edition

Use a fresh private checkout on Windows x64 with Python 3.14. The original **Open-Pilingual.pyw** launches the developer board, normally on `127.0.0.1:8765`. **Open-Pilingual-Customer.pyw** launches the source customer board, normally on `127.0.0.1:8766`. The local boards run a Python HTTP server, and closing the browser tab leaves the server running. Stop it from the board or the terminal before changing routing or updating.

```powershell
git clone https://github.com/JoWinner/pilingual-app.git
cd pilingual-app
py -3.14 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -X utf8 control_board.py
```

| Area | Entry points |
| --- | --- |
| Hardware and offline calls | `airpods_bench.py`, `airpods_translate.py`, `airpods_call.py`, `call_audio.py`, `languages.py`, `model_downloads.py` |
| Boards and history | `control_board.py`, `board/`, `verify_dubbing.py` |
| Direct streaming experiments | `realtime_call.py`, `realtime_translation.py`, `fish_realtime.py`, `app_realtime.py`, `scripts/replay_realtime.py` |
| Customer service and voice | `realtime_client.py`, `customer_service.py`, `customer_voices.py`, `managed_voice.py`, `windows_voice.py` |
| Managed hosting | `convex/`, `backend-tests/`, `realtime_relay.py`, `relay_host/` |

Developer offline mode uses local recognition, Argos translation and local speech models. Initial model downloads require connectivity. The developer board can optionally send translated text to Fish Audio or ElevenLabs for synthesis. Copy `voice-providers.example.ini` to ignored `voice-providers.ini` and provision the relevant API credentials through the service owner. The INI wins over environment keys. For realtime inject `OPENAI_API_KEY` or use `[openai_live_translate]`; Fish and ElevenLabs also accept `FISH_API_KEY` and `ELEVENLABS_API_KEY`. Use owned or synthetic samples and record consent. A Fish website Plus subscription and API credits were separate. The verified Pilingual flow is API creation and playback under the configured API account. A website-created private clone should be verified under the same provider identity before relying on it.

To exercise the customer experience locally with direct provider credentials, run `control_board.py --customer --local-realtime`. To exercise sign-in and managed speech without touching live accounts, run `control_board.py --customer --service-url https://YOUR-SANDBOX.convex.site --data-dir PATH_TO_A_SEPARATE_TEST_DIRECTORY`. Use the matching Clerk, Stripe and Convex sandbox. The frozen edition uses its packaged service origin and does not expose the direct-provider test flag. See [realtime development](realtime-development.md) for fixture generation, replay and latency comparison.

### Call routing and recovery

| Signal | Route |
| --- | --- |
| Local input | AirPods mic → Pilingual → translated outgoing speech → VB-CABLE Input |
| WhatsApp microphone | **CABLE Output** |
| WhatsApp speaker | **Hi-Fi Cable Input** |
| Local listening | Hi-Fi Cable Output → Pilingual → translated incoming speech → AirPods playback |

Leave normal Windows playback on headphones. Match the input and output sample rates of each cable, keep Windows **Listen to this device** off, and avoid ASIO Bridge routing. Check cables and headset first, then **Check audio**. Stop the session and restart the board after changing drivers. A fresh enumeration can recover devices plugged in after launch. If either side is silent, check the selected WhatsApp devices and whether the two recording endpoints are muted in Windows Sound. Restore WhatsApp's normal headset input/output when leaving translation mode. Offline phrase mode can delay or drop stale speech. Streaming uses a separate 24 kHz mono PCM16 path, with two independent directions and frame pacing in the relay.

## Customer edition and operations

1. Open the MSI and launch **Pilingual** from Start. Read [Customer Setup](../CUSTOMER-SETUP.md). Use an approved company or test account, accept the agreement, complete browser sign-in and approve the PC. The app polls for the activation claim. New company purchases are subject to the deployed offering and rollout settings.
2. Run the Help component check and configure audio. Choose the call languages and mode. Offline mode uses the packaged and downloaded speech models plus an installed Windows Speech voice for the target language. The package includes Whisper Base, Silero VAD and English ↔ Mandarin translation assets. Other language models can be downloaded in the app. A missing Windows voice can be installed via Windows Speech settings.
3. For managed speech, create a private voice with a consented, single-speaker MP3/WAV/M4A up to 8 MB, refresh if needed, then play **Preview voice**. The outgoing realtime route uses the selected clone; the incoming route uses standard translated speech. Installed customers use their device activation, and the backend supplies provider access. The customer's PC does not need a Fish or OpenAI key. On a generic connection error, check app-to-Convex connectivity, account status, the configured Fish key and its API access, then retry with a short suitable WAV after checking for an already created voice. Preview is a separate managed speech request.
4. Accounts display license, device and online usage state. The admin can invite and revoke devices. Customer history is optional and separate from the developer board. On Windows, `%LOCALAPPDATA%\Pi-lingual` holds `activation.bin` protected by Windows DPAPI, `customer-board.sqlite3`, `control-board.sqlite3` and downloaded models. An uninstall normally leaves that data behind. Only source and handoff documentation are needed to rebuild on another PC; use fresh sign-in rather than transferring activation or transcripts.

### Hosted services and access

| System | Release location and responsibility |
| --- | --- |
| Convex production | `zany-gecko-174`. Browser functions at `https://zany-gecko-174.convex.cloud`; desktop HTTP at `https://zany-gecko-174.convex.site`. Owns companies, devices, grants, usage, voice records, checkout reconciliation and affiliate/audit data. `convex/schema.ts` is the map. |
| Vercel site | `jowinners-projects/pilingual-website`, serves [pilingual.jofolio.site](https://pilingual.jofolio.site). Git-linked standalone private repository. |
| Vercel demo relay | `jowinners-projects/pilingual-realtime-demo`, [health](https://pilingual-realtime-demo.vercel.app/health), media at `wss://pilingual-realtime-demo.vercel.app/v1/media`. Deployed from a staged Python bundle. The last verified deployment was `dpl_4kgrSqnZ9qc6RohbC4nvaaKcVDJz`. |
| Vercel Blob | `pilingual-demo-downloads`. Public binary and checksum linked from the download page. Blob write authorization stays with release operators. |
| Clerk | Separate production and sandbox instances. The browser portal uses its matching publishable key. Convex validates the JWT and its authorized party. The owner portal also checks the configured owner and MFA. |
| Stripe | Separate sandbox and live environments. The live $170 monthly Price provisioned for the rollout is `price_1UfntwCVgQ9OwDrln0PeD0zx`. Verify it belongs to the intended live account before enabling the offering. Webhook `/v1/stripe/webhook` reconciles paid periods, renewals, failures, reversals and eligible affiliate accruals. |
| OpenAI and Fish Audio | OpenAI realtime translation handles both directions. Fish handles private clone creation, preview and caller-facing clone synthesis. Give the relay Fish access to the same references created by Convex. Check the provider accounts for access and spend. |

Keep live and sandbox credentials in their respective service dashboards or an approved vault. [Portal setup](portals-setup.md), [billing setup](billing-setup.md) and the [relay runbook](../relay_host/README.md) name the required variables. For the existing demo, the Convex `PILINGUAL_REALTIME_DEMO_RELAY_SECRET` matches relay `PILINGUAL_REALTIME_RELAY_SECRET`. Convex advertises `PILINGUAL_REALTIME_DEMO_RELAY_URL` only to entitled installations. Paid uses a distinct `PILINGUAL_REALTIME_RELAY_URL` and `PILINGUAL_REALTIME_RELAY_SECRET`. Relay provider keys remain server-side. Treat the user profile, environment files, captured auth state and provider responses as local/private data. This handoff contains service identifiers and configuration names, without credential values.

The relay authenticates a device with Convex before opening provider streams. The lease renewal window is six seconds and the backend allocates 10-second blocks, rechecking entitlement, route, clone ownership and shared usage. Release refunds the unused portion. The relay now spaces each route's provider frames at the audio clock to tolerate network batching. It closes each hosted connection before the Vercel function limit and the desktop reconnects. Health confirms runtime configuration. An authenticated audio probe is needed to establish that a provider, voice and entitlement work together.

The owner actions in `convex/ownerTestAccess.ts` are internal. `grant` created the historical 30-day test company. `grantRealtimeDemo` grants the separate five-minute period and is idempotent. `finalizeRealtimeDemo` restored the release team's verification usage once and recorded the handoff. To run another demo after expiration, design and audit a new grant for the intended account. Protect the bounded allowance and avoid changing paid subscription state for a demo.

### Repeat a release

1. Start with the private app `main` and the standalone website `main`. Check which service environment the installed build and browser config point to. Use a sandbox for experiments; tag the source revision used for a new binary. Use Python 3.14 x64, `requirements-customer.txt`, `requirements-build.txt`, and WiX 3.14.1 per the [installer runbook](user-build-deployment.md). Prepare `.models` before including the starter set. Use `--sandbox` and separate scratch output for Preview builds. The production MSI uses the established product identity and an incremented version.
2. Run `npm ci`, `npm test`, `npm run typecheck` and `.\.venv\Scripts\python.exe -X utf8 -m unittest discover -p 'test_*.py'`. Install the relay requirements in its test environment and run `python -m unittest relay_host.tests`. Use `scripts/test_customer_ui.cjs` with Playwright and Chrome for the browser fixtures. Fixture tests cover logic. Check the real MSI and live services independently.
3. Use `scripts/build_installer.py` with the intended HTTPS Convex origin. Pass `--starter-models .models` to include the release starter set. Verify build exit, MSI identity, SHA-256, absence of embedded keys/local state, correct backend origin and dependencies. Verify installation, startup and uninstall on a clean PC or VM, plus a real WhatsApp call. For production distribution, review the exact native libraries and models, driver licensing, signing and applicable terms.
4. Deploy matching Convex functions and website code, then stage the relay using `python -m relay_host.stage <new-directory>`. Deploy the staged bundle. Test authorization, both audio routes, clone preview and playback, quota accounting and reconnection. Upload the exact checked MSI and checksum to Blob before publishing the website link. Large uploads can use SDK multipart upload with saved part receipts. Do not put release binaries in the source repositories.

For example, from the app checkout with WiX and starter models already prepared, a Preview rebuild uses a sandbox HTTP origin and a separate output directory:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements-customer.txt -r requirements-build.txt
.\.venv\Scripts\python.exe -X utf8 scripts\build_installer.py --sandbox `
  --service-url https://YOUR-SANDBOX.convex.site `
  --work-dir C:\PilingualBuild\preview --wix-dir C:\BuildTools\Wix `
  --starter-models .models --version 1.0.4 `
  --output C:\PilingualBuild\Pilingual-Setup-Preview.msi
```

Start the resulting bundle executable with `--self-test C:\PilingualBuild\native-test.json` and inspect its exit code and report. For a real test installation use Windows Installer in a fresh Windows VM or an isolated per-user install location. The private repository is sufficient to reconstruct the release toolchain, but the environment, Python dependencies, Windows voices and model assets must be provisioned afresh.

### Release evidence and remaining work

- The last release ran 104 Python tests, six FastAPI hosting tests, 27 backend tests and TypeScript typechecking. Browser review checked download page layout at 1440, 768 and 390 pixels. The live page matched the committed HTML. The Blob response had the expected 407,007,081-byte size and MSI signature. The companion SHA-256 was `ef4243170968888b3f00848e81fcbc1c25b1d55d24e699d18be7e85f0fb7348b`.
- A 1.0.4 demo MSI passed Windows Installer administrative extraction. The final rebuilt frozen executable passed its native smoke test, including the interface, realtime imports, audio enumeration and Windows offline voice. A clean-machine interactive install/upgrade/uninstall and an end-to-end WhatsApp call with the exact published MSI remain follow-up checks. The automated live test sent synthetic speech over the actual relay, with Portuguese caller-facing cloned audio, English incoming audio and captions from both routes. It did not use WhatsApp's physical capture and playback devices.
- Sign the executable and MSI before broader customer rollout. Reconcile redistribution terms and notices for the exact bundled libraries, models and codecs. The 1.0.4 installer stopped bundling Piper. Earlier packages in the history did bundle it. VB-Audio drivers have separate installers and licensing. Confirm driver availability, speech packs and offline languages on a fresh PC.
- Before opening $170 sales, configure the paid relay separately on hosting suitable for commercial use, run an end-to-end sandbox checkout and renewal/refund/cancellation test, verify the actual price, customer disclosures, tax handling, quotas and cost monitoring. Then deliberately enable `PILINGUAL_REALTIME_CHECKOUT` for the intended rollout. Preserve existing annual subscribers and invoice attribution. Review host limits and terms when resuming because they can change.
- For continued product work, start by measuring headset/device compatibility and live quality on real calls. Verify network interruption, lease expiry and reconnect, full five-minute exhaustion, second-PC usage, push-to-talk and typed replies, local history behavior, and speech quality with permissioned recordings. Draft commercial price experiments and older dashboard proposals are historical planning, regardless of their suggested priorities.

The [website operations handoff](https://github.com/JoWinner/pilingual-website/blob/main/docs/handoff.md) covers production site deployment and the download. The installed artifact and its public link belong to hosted distribution. Local cleanup removes this PC's copies and state while the private repositories and deployed services retain the handoff.
