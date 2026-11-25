# Deploy the Pilingual user build

The Windows app connects to a Convex HTTP deployment. The app recognizes and translates speech locally. Convex activates workstations and authorizes voice requests. Fish Audio generates the selected voice, and Stripe handles payments. Only the Convex HTTP origin is included in the Windows package.

## Prepare a staging deployment

1. Run `npm ci` and `npx convex dev` from the repository root. Use a hosted Convex development deployment to receive Stripe test webhooks.
2. Set `FISH_API_KEY` and `PILINGUAL_STANDARD_VOICES` in the Convex deployment environment. `PILINGUAL_STANDARD_VOICES` is a JSON object mapping supported language codes to approved Fish voice IDs. Configure `en`, `zh`, `ar`, `de`, `ja`, `pt` and `ru` for the current list of languages. Austrian and Swiss German can have separate `de-at` and `de-ch` voices. Use voice references with appropriate usage rights. Confirm the proposed managed use and provider data handling with Fish before processing customer calls.
3. Configure checkout, the billing portal, the partner coupon and test webhooks using [Stripe billing setup](billing-setup.md). The company gets three PC activations by default. Set `PILINGUAL_DEFAULT_DEVICE_LIMIT` before the first purchase to use a different starting limit. Save deployment secrets only in the operator's environment or the Convex dashboard.
4. With the Fish voice references and Stripe test configuration ready, run the Windows user edition against the development HTTP origin:

   ```powershell
   .\.venv\Scripts\python.exe -X utf8 control_board.py --customer --service-url https://YOUR-DEV-DEPLOYMENT.convex.site
   ```

## Verify the purchase and first call

- Confirm the plan shows $450 initially and $39 after the first month. Apply a configured partner code and confirm the initial charge changes to $405. Complete test checkout, return to Pilingual, and claim the admin activation. Confirm the affiliate ledger records 10% of the collected eligible payment.
- Create a PC activation code in Account on the admin PC. Activate another PC with that code, then verify that the admin can revoke it and that its next request is rejected.
- Create a private voice using your own sample. Preview it, then run a WhatsApp test call in the target language pair. Test both directions and confirm that both PCs share one balance. Check the captured text-to-first-audio timing with and without the gateway.
- Exercise the scheduled voice switch with test timestamps. Confirm the clone remains usable, the allowance is unchanged and there is no billing event. At exhaustion, choose Offline voice and check that it consumes no managed allowance. Compare transcript history with saving disabled and enabled.
- The customer edition stores opted-in history separately from developer history. Deleting customer history does not delete developer sessions on a PC that runs both editions.
- Use Stripe test facilities to verify the included month, the first $39 payment, annual renewal, duplicate webhook handling, and a partial refund. Reconcile collections against the affiliate ledger. Affiliate payment disbursement is handled separately by the operator.

## Replace a lost administrator PC

Verify the requesting administrator against the company billing records before taking action. In the Convex operator console, run `accounts:recoverAdmin` with the company and lost device IDs. It revokes the lost activation and previous activation codes. Give the returned one-time code to the verified administrator through a private channel, then have them activate the replacement PC within 24 hours. Existing operator PCs stay activated. The new administrator can generate a replacement code for future operator activations.

## Create the Windows installer

Publish the reviewed privacy notice and user agreement with the customer build and checkout. Confirm processor identities, support contact, data retention and deletion procedures from the deployed service. Check licensing for the exact dependencies, speech assets and Windows audio drivers distributed with or acquired for the build.

The owner confirmed Jofolio, Canada as the seller and `hello@jofolio.site` as the public support email. Policies use Pilingual as the product name. There is no voluntary change-of-mind refund window. Verified billing errors and material service failures are reviewed for an appropriate remedy, with mandatory legal rights preserved. Use the same published agreement versions for the website, the Convex deployment and the Windows build. Coordinate the rollout before offering that build. Existing accepted versions on company, device and affiliate records remain historical records.

Install the development build tools from `requirements-build.txt`. Obtain the WiX 3.14.1 portable compiler from its official release. Build in an isolated output directory outside the repository. `--sandbox` creates a separate Pilingual Preview product so verification does not overwrite a customer's installation.

```powershell
.\.venv\Scripts\python.exe -X utf8 scripts\build_installer.py --sandbox --service-url https://YOUR-DEV-DEPLOYMENT.convex.site --work-dir E:\PilingualBuild\preview --wix-dir E:\BuildTools\Wix --output E:\PilingualBuild\Pilingual-Setup-Preview.msi
```

The MSI bundles the Python runtime, application dependencies, interface and policy text. Customers use the setup wizard, Start menu or desktop shortcut. No Python installation or command prompt is required on their PC. The installer is per user, supports upgrades and uninstall, and preserves account credentials, local history and downloaded models on uninstall. Local records can be deleted in the app before uninstalling. Models download into the user's application data directory.

Run the generated executable with `--self-test <report.json>` to verify native imports, audio enumeration and packaged assets. Install the MSI to a temporary per-user directory, launch the installed app without a browser, check its local UI and API, stop it, and uninstall. Inspect the artifact for secrets and confirm the HTTPS backend origin. Omit `--sandbox` and use the production origin for a public build. Signing the executable and MSI requires an appropriate code-signing identity. An unsigned installer shows an unverified publisher in Windows.

The audio drivers have their own setup wizards and business-use licenses. The app's Help screen checks the required endpoints and links to the vendor. Do not redistribute driver installers without the vendor's permission. Include notices and satisfy the source and redistribution obligations for the exact speech libraries and downloaded models before a public release. Piper 1.8 is distributed under GPLv3, so its distribution terms require a separate review before distributing this bundled build.

The portable ZIP builder in `scripts/build_customer.py` remains available for development use.

To ship the English ↔ Mandarin starter models, pass `--starter-models .models` to `scripts/build_installer.py` with a prepared model cache. This bundles Whisper Base, Silero VAD, both Argos translation directions, and their notices. The app uses these files directly from the installation. Additional languages and offline voices use the per-user download cache.

## Complimentary owner testing

Deployment operators can run the internal `ownerTestAccess:grant` action when the owner requests a free test pass. It verifies the configured owner's primary Clerk email, creates one dedicated Pilingual Owner Test company, and grants 30 days of license and managed voice access with three PC slots and the standard allowance. It records an audit entry and creates no Stripe subscription, invoice or affiliate commission. Retries return the same grant without extending it. The grant is restricted to `ADMIN_OWNER_SUBJECT`; it has no public endpoint.

An existing unpaid Stripe Checkout can be expired through Stripe. After the webhook records that expiry, `ownerTestAccess:expirePendingSignIn` can expire the owner's associated pending sign-in request so the installed app starts a fresh sign-in. It rejects another person's request, an unexpired checkout, or an already provisioned company or PC. The owner then selects the complimentary company through normal browser sign-in and approves their PC.

### Installer verification on 17 November 2026

- Built a Pilingual Preview 1.0.0 MSI with a separate product identity and the development backend.
- Verified the frozen executable and the installed executable load the native speech and audio libraries, enumerate audio devices, and locate the packaged interface. Verified that Python is bundled and private configuration, activation credentials and local session databases are absent from the package.
- Installed to a custom per-user folder with Windows Installer exit code 0. Uninstalled with exit code 0 and confirmed the executable was removed. The first custom-path removal test revealed a missing persisted install location. Added the location search and registry value, rebuilt, and repeated the test successfully.
- Windows Installer validation completed with expected ICE91 warnings for a product intentionally restricted to per-user installation. The artifact is unsigned.
- The full application launch check was rejected by automatic approval review with a generic policy rejection. Interactive startup and a call from the installed build remain unverified. The engine check and install/uninstall checks completed separately.
- The 47 Python tests and 20 backend tests pass. Browser checks cover policy links at four widths, the Windows agreement dialog, and required acceptance of annual and monthly renewals before checkout. The published policy routes and support links respond successfully on the public domain.

### Production installer build on 17 November 2026

The owner requested an unsigned Production installer and deferred publisher signing and the Piper license review. The resulting `Pilingual-Setup.msi` is version 1.0.0, points to `https://zany-gecko-174.convex.site`, and retains Piper for offline speech. It contains 267,918,894 bytes. Its SHA-256 is `eebd9688d4000134a3cd26a7b9e69889527f88cd677471d006cfe7a7a9d0bc2e`.

Verified the native setup wizard, product identity, minimum Windows condition, live service configuration, bundled policies, private runtime file exclusions, and checksum. Windows Installer validation completed with expected per-user ICE91 warnings. Production binary execution and the Production install/uninstall test were rejected by automatic approval review with generic policy rejections and remain unverified. This does not change the completed Preview runtime and install/uninstall test evidence above. No public download was published as part of this build.

### Audio device refresh in version 1.0.1

The installed 1.0.0 process reported the AirPods as missing although a fresh process could select both WASAPI endpoints and open all four audio streams together. PortAudio caches device enumeration at initialization. Closing the browser tab alone leaves the local application process running with that cache.

Version 1.0.1 refreshes PortAudio before each session or audio check, before selecting device IDs or opening streams. The Help component check also refreshes while idle. It holds the board lock and skips reinitialization while a session is starting, checking, listening or stopping, so it cannot reset an active call. Startup failures display the latest server-sanitized error using text content, with the existing fallback when no error is available. Raw provider errors remain sanitized on the server.

Validation on 17 November 2026:

- The device regression failed before the refresh helper was added, then passed with a microphone appearing only after reinitialization. HTTP coverage verifies refresh while idle and no refresh during an active session. All 48 Python tests pass.
- A fresh silent four-path check passed with the connected AirPods, VB-CABLE and Hi-Fi Cable. The customer board's threaded `check` task also passed using those real devices. These checks open streams with silence; they do not test speech recognition, translated speech or an actual WhatsApp call.
- `node scripts/test_customer_ui.cjs` runs with Playwright available through Node's module search path and installed Chrome (or `PLAYWRIGHT_CHANNEL`). Every request is intercepted by fixtures; it does not contact the installed app, billing or voice services. The specific-error assertion failed against the old UI and passes after the change. It also verifies the fallback, microphone/keyboard switching, draft focus, Ctrl+Enter submission, and narrow-screen overflow at 390px and 1280px.
- The customer UI offers **Type a reply** during a live session. This pauses the local microphone and reveals the reply field. **Resume microphone** returns to microphone input. The developer build's idle **Add entry** composer is separate.

To update, use **Close Pilingual** in the app before running the 1.0.1 MSI, then reopen from Start and run **Check audio**. Account activation, opted-in history and downloaded models are stored outside the installation and preserved during upgrades. Installation and an interactive translated call with this new binary require separate verification.

The unsigned Production 1.0.1 installer finished building on 17 November. Artifact inspection on 18 November confirmed the MSI product name and version, the production service origin, exact packaged interface contents, the refresh helper and its session call site in the frozen Python archive, and exclusion of private runtime configuration and session databases. The build completed with the expected per-user ICE91 warnings. `Pilingual-Setup-1.0.1.msi` contains 267,918,894 bytes; SHA-256: `35ac47812debe45680833502ebf019b9b46f64542558a279cf1b4f841d175f01`. The checksum matches its companion file. This inspection does not execute or install the new binary. Automatic approval review previously rejected restarting/replacing the running Production app with a generic policy rejection, so the installed-build call remains a manual verification step.
