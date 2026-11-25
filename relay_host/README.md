# Deploy the realtime media relay

Deploy this as a dedicated Vercel FastAPI project named `pilingual-realtime-relay`. Check the team's plan in Vercel Billing before shipping a commercial deployment. Vercel requires Pro or Enterprise for commercial use. [Vercel fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines)

From the repository root, stage an upload directory using Python 3.14.

```powershell
$relayBundle = Join-Path $env:TEMP ("pilingual-realtime-relay-" + [guid]::NewGuid())
python -m relay_host.stage $relayBundle
```

The bundle contains the FastAPI service, its server dependencies and the shared relay runtime. `vercel.json` enables Fluid compute in `iad1` (Northern Virginia) near Convex `aws-us-east-1`. Confirm the target Convex region before deployment and adjust `regions` when targeting another location. [Convex regions](https://docs.convex.dev/production/regions) · [Vercel Function regions](https://vercel.com/docs/functions/configuring-functions/region)

## Set project environment variables

In the Vercel relay project's **Settings → Environment Variables**, configure each environment against its matching Convex deployment. Use sensitive variables for provider keys and the shared secret.

| Variable | Value |
| --- | --- |
| `PILINGUAL_CONVEX_SITE_URL` | HTTPS origin of Convex's HTTP actions, such as `https://<deployment>.convex.site`. |
| `PILINGUAL_REALTIME_RELAY_SECRET` | A 32–128 character printable ASCII credential without spaces, shared with the same Convex deployment. Set the matching value in Convex's environment settings. |
| `OPENAI_API_KEY` | A server key with access to OpenAI's realtime translation endpoint. |
| `FISH_API_KEY` | Required for custom voices. Use a key that can access the voice references created through Convex. |
| `PILINGUAL_REALTIME_SOURCE_TRANSCRIPT` | Set to `1` to request source-language transcripts from OpenAI on both call legs. Translated captions are always sent. |

Provider keys and the shared secret belong in the server environments. The desktop sends only its enrolled device bearer token to the relay. Lease authorization happens before opening translation and voice streams.

## Link, deploy and verify

In the Vercel dashboard, select the commercial team and create the dedicated FastAPI project without a Git source. Run these commands with the authenticated Vercel CLI. The team that currently owns `pilingual-website` is `jowinners-projects`.

```powershell
vercel link --yes --cwd $relayBundle --scope jowinners-projects --project pilingual-realtime-relay
vercel deploy --cwd $relayBundle --scope jowinners-projects
```

Use the Preview environment pointed at a Convex test deployment. Use a stable HTTPS hostname with native WebSocket access for the desktop test. Vercel Deployment Protection has to permit device clients to reach the endpoint because their authorization is handled by the application. [Vercel WebSockets](https://vercel.com/docs/functions/websockets)

1. Check `GET https://<relay-host>/health` for HTTP 200 and `{"status":"ok"}`. This tests the HTTP runtime and required environment configuration. It returns 503 if configuration is missing. Verify the keys and provider access in a real call.
2. Verify a WebSocket upgrade to `wss://<relay-host>/v1/media` without a device token is rejected. For the test Convex deployment, set `PILINGUAL_REALTIME_RELAY_URL` to that `wss://` URL and deploy the existing `/v1/realtime/lease` action. Enable the test plan after completing [billing setup](../docs/billing-setup.md).
3. Enroll a test device under the paid test plan. Verify bidirectional translated audio with the standard voice and a ready Fish custom voice. Check captions on both routes if source transcripts are enabled. Keep a call open past 280 seconds to verify the desktop reconnects and the relay resumes both routes. Check that Convex releases the unused lease time when each connection closes.
4. With matching Production settings in Vercel and Convex, run `vercel deploy --prod --skip-domain --cwd $relayBundle --scope jowinners-projects`. Test the staged deployment, then run `vercel promote <deployment-url> --cwd $relayBundle --scope jowinners-projects`. Point Production Convex at the stable `wss://<relay-host>/v1/media` URL and verify the end-to-end call before enabling customer checkout.

Vercel caps the configured function at 300 seconds. The relay deliberately closes the connection at 280 seconds with WebSocket code `1012` after provider cleanup and an attempt to release the Convex lease. The desktop reconnects and opens a fresh lease against the same company's balance. The app stores media and captions only for the lifetime of the stream. [Vercel FastAPI duration configuration](https://vercel.com/docs/frameworks/backend/fastapi#vercel-functions)

## Verify locally

Run these commands from the repository root in an isolated Python environment.

```powershell
python -m pip install -r relay_host/requirements.txt
python -m unittest relay_host.tests -v
```

To start the staged app locally, set the server environment variables for a test deployment and run the command below in the bundle directory.

```powershell
python -m uvicorn app:app --host 127.0.0.1 --port 8768 --ws websockets-sansio --ws-max-size 9601
```
