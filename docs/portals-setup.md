# Pilingual portals setup

The public affiliate site is `/affiliates`, the owner dashboard is `/admin/`, and the Windows sign-in handoff is `/desktop/`. All three use one Clerk application per environment. Serve `website/` as a static site.

## Development and production

Use the existing Pilingual development Convex deployment and the Stripe sandbox from [billing-setup.md](billing-setup.md). To preview locally, run `python -m http.server 8142 --bind 127.0.0.1 --directory website`. Use a separate preview hostname for shared testing. The production target is [pilingual.jofolio.site](https://pilingual.jofolio.site).

- Populate `website/portal-config.js` with `convexUrl` for `.convex.cloud`, `convexSiteUrl` for `.convex.site`, the Clerk publishable key from the matching instance, and `environment` set to `Sandbox` or `Production`.
- The Vercel project builds from the standalone `JoWinner/pilingual-website` repository. Keep its source aligned with `website/` here. Set the public build variables `PILINGUAL_CONVEX_URL`, `PILINGUAL_CONVEX_SITE_URL`, and `PILINGUAL_CLERK_PUBLISHABLE_KEY` separately for Preview and Production. The Vercel build writes those values to the generated browser config. Verify all three routes and their redirects on the intended deployment.
- Set Convex `PORTAL_ORIGIN` to the exact website origin, with a port for local testing and no trailing slash. Convex checks this value against the Clerk token's authorized party.
- Deploy the Convex functions. If the settlement ledger has not been migrated on that deployment, repeat `npx convex run settlement:backfill '{}'` until it reports `ready: true`. The operation preserves historic invoice attribution.

## Clerk configuration

1. Create a Clerk application with verified email sign-up. Configure its development and production instances separately.
2. In **Sessions**, customize the **session token** claims using the JSON below. Retain any other claims the application needs. Convex verifies the Clerk signature, issuer and audience, and checks the authorized website origin and session. Every owner function also requires the configured owner user ID, role and verified second factor.
3. Set `pilingual_role` to `owner` in the owner's **public metadata** under **Users**. Clerk permits only its backend and dashboard to change this metadata. Pilingual's owner role is separate from roles within customer companies.
4. Set the following environment variables on the intended Convex deployment. Publish only the matching publishable key in the website config.

```json
{
  "aud": "pilingual",
  "pilingual_role": "{{user.public_metadata.pilingual_role}}"
}
```

| Convex variable | Value |
| --- | --- |
| `CLERK_JWT_ISSUER_DOMAIN` | The Clerk instance Frontend API URL, such as `https://<instance>.clerk.accounts.dev` in development. |
| `CLERK_SECRET_KEY` | The server key for that Clerk instance. Convex uses it to confirm verified addresses before checkout or affiliate registration and linking. |
| `ADMIN_OWNER_SUBJECT` | The owner’s Clerk user ID, beginning with `user_`. |
| `ADMIN_TOTP_SECRET` | Server-only owner authenticator seed. Generate 20 random bytes and encode them as 32 uppercase Base32 characters. Use a different seed for each environment. |
| `PORTAL_ORIGIN` | The exact website origin as above. |
| `RESEND_API_KEY` | A server-only Resend sending key. Required to send invitations to legacy affiliates. |
| `AFFILIATE_EMAIL_FROM` | A sender on your verified Resend domain, such as `Pilingual <affiliates@jofolio.site>`. |

[Clerk session token setup](https://clerk.com/docs/guides/sessions/customize-session-tokens), [Clerk roles with metadata](https://clerk.com/docs/guides/secure/basic-rbac), [Clerk session claims](https://clerk.com/docs/guides/sessions/session-tokens), [Convex custom JWT verification](https://docs.convex.dev/auth/advanced/custom-jwt).

## Owner authenticator

With `ADMIN_TOTP_SECRET` set, owner access requires Clerk sign-in followed by the six-digit code from an authenticator app. Provision the seed through the Convex deployment settings and add it privately to the owner's authenticator as a time-based entry with six digits, SHA-1 and a 30-second period. The seed stays in Convex and the owner's authenticator. Keep enrollment material outside the repository and out of build settings.

Verification grants access for 30 minutes to the current Clerk session. The server rejects reused codes and applies a five-attempt limit across the owner's sessions. Signing out removes that session's verification. Rotate the seed in Convex and enroll again for recovery or transfer of ownership. Rotation invalidates previous verification. When no seed is configured, a verified Clerk second factor is required instead.

[TOTP specification](https://www.rfc-editor.org/info/rfc6238).

## Windows registration

In the Windows app, accept the agreement and choose **Sign in with Clerk**. The browser connects the PC to a company the account already belongs to, or offers Stripe Checkout for a new company. Once Stripe confirms payment, the buyer becomes the company administrator. The app claims registration automatically with a temporary secret kept in its Windows vault. Convex applies the license and PC limits when claiming the slot and reuses the slot for the same registered installation.

Company administrators create one-time teammate invitation links from the Windows account view. The teammate signs in to accept the invitation and opens the Windows app to connect their PC. For a lost PC, revoke the old installation before signing in on its replacement if the company is at its limit. Recovery codes remain available for legacy code-based records. The public legacy purchase endpoint is disabled by default. Existing devices with valid credentials continue to use their device credentials.

## Affiliate sign-in

Clerk handles account verification and recovery. New affiliates sign in, accept agreement version `pilingual-affiliate-clerk-2026-11-16`, and register a public code. Existing verified affiliates can link their code with a matching verified Clerk email. The owner can invite a legacy affiliate through Resend. Invitation links expire after 24 hours, and the recipient’s verified Clerk email must match. Disable click tracking for the invitation messages so the URL fragment reaches the portal intact.

## Reconcile and record a payout

Compare the partner's invoice positions and Stripe records in **Affiliates**. Review the amount, prepare the payout, and make the transfer through the existing manual payment process. Record the completed transfer using its unique reference. If the balance changes before the transfer, cancel the draft and review a new one. If it changes after the transfer, record the completed draft with its original amount and reference. The difference is reflected in the current balance. The CSV payout breakdown contains invoice references and allocated amounts. For codes paid outside this application before rollout, reconcile those transfers before making another disbursement.

The Overview totals show a bounded summary when a source contains more than 250 records or matches. Its links open filtered lists with pagination. Voice usage uses the enforced shared UTF-8 byte allowance. The failure count covers the last seven UTC calendar dates and starts from deployment of the counters. Historical source data has no measured audio duration or per-company provider cost.

## Sandbox acceptance

1. Sign in as a new affiliate through Clerk, verify the email, create a code, and check for an empty earnings view. Sign in to Admin as the owner with MFA. Confirm denial with an ordinary user and an owner session without MFA.
2. Open the Windows app with a different Clerk account. Enter the affiliate code during Stripe sandbox checkout. Verify the PC connects after the $405 payment, the owner and affiliate balances show $40.50, and one $39 voice renewal adds $3.90. Check that an invited teammate can sign in and connect their own PC. Try again on an already registered PC and verify the slot is reused.
3. Verify that refunds, webhook replay and duplicate payout references keep the balances and payout records consistent. Check expired requests, revoked PCs and a company at its PC limit before promoting to production.

## Clerk implementation verification

Backend integration tests use Clerk identity and user API fixtures with Stripe's signed webhook fixtures. They exercise the customer checkout, affiliate attribution, verified-email linking, owner MFA authorization, seat reuse, simultaneous claims at the device limit, and revocation. Chrome also exercised the browser flows with provider fixtures at desktop, tablet, and phone widths. Real Clerk verification and a hosted Stripe run through the new Windows handoff require the Clerk development instance settings above.

## Earlier Stripe sandbox evidence

The Pilingual Convex development deployment accepted the schema and functions. The settlement backfill reached `ready: true` after processing its one historical invoice. The existing production website is still serving its prior release.

| Check | Observed result |
| --- | --- |
| New code and private access | Seeded a verification link for a synthetic address in Convex development, then used the normal verification and PIN sign-in endpoints. The new code started with $0.00 in earnings. No provider email was sent. |
| Hosted Stripe sandbox | A browser paid $405.00 with the newly verified code. The signed webhook posted a $40.50 commission. Stripe showed the included voice term ending December 16. |
| First voice payment | Ended the sandbox trial early and confirmed a paid $39.00 invoice. The earnings total increased to $44.40. |
| Refund and duplicate webhook | Stripe settled an $11.00 partial refund on the voice payment. Earnings fell to $43.30 and stayed there after Stripe replayed the same paid invoice event. The refund left $2.80 of voice commission plus $40.50 from the initial payment. |
| Owner data check | A temporary Convex CLI test identity with the required owner and MFA claims returned the same $43.30, including $40.50 and $2.80 commission entries. The temporary subject was removed afterward. |
| Duplicate payout reference | Recorded a synthetic $43.30 payout in Convex development. Repeating the transfer reference returned the original record, and the partner history contained one $43.30 payout. No funds were transferred. |
| Automated tests | `npm test` passed 18 tests and `npm run typecheck` passed. Coverage includes signed webhook fixtures, partner privacy, owner authorization, one-time PC recovery, duplicate payout references, refund and dispute adjustments, and unchanged historical payouts. |
| Browser review | Chrome fixtures exercised the affiliate availability interaction and all six owner views at 1440, 768 and 390 pixels. The review found cramped mobile owner navigation. The links now wrap onto two rows, and the same viewport checks passed again. |

The affiliate direction was **The quiet instrument**, seed `15003513`, with no redraws. The shared referral code is the public face of the account, with earnings behind the private PIN. The blue and cream Pilingual palette and Segoe UI carry through to a split layout with the existing campaign still and a working code availability check. At phone widths, the form follows the introduction in one column. Interface feedback appears directly after each interaction. Page motion stays off in keeping with the dashboard plan. The design inspector flagged the marketing defaults for additional pictures and motion. This short task page uses the existing campaign still, with the form as the main focus.
