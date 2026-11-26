# Pilingual admin dashboard and affiliate portal

## What to build

Build two views backed by the existing Pilingual Convex project. The private **Admin** dashboard gives the owner access to company accounts, PCs, voice usage, billing, and affiliate payouts. The public Pilingual website gains an **Affiliates** page with self-service signup and an earnings sign-in. Use `pilingual.jofolio.site/affiliates` for the public flow. Start with an authenticated `/admin` route or a separately deployed private frontend if the website host cannot serve both routes.

## Affiliate journey

1. Open **Affiliates** and choose **Create my code**. Enter a name, email, and preferred code. Show availability and offer a memorable generated alternative. Normalize codes case-insensitively and prevent collisions with an indexed, transactional write. Present the affiliate agreement and record its accepted version.
2. Verify the email via a short-lived single-use link. Create the code automatically after verification. Show the shareable code and issue a private eight-digit PIN once. The confirmation page says **Share your code. Keep your PIN private.** No owner intervention for ordinary signups.
3. Return to **Check my earnings** and enter the public code and private PIN. Establish a short-lived session. Show money in USD and include **Available**, **Held**, **Paid**, and recent activity. List the date, payment type, and commission for each entry. Exclude customer names, emails, invoices, and payment details from affiliate responses.
4. **Reset PIN** sends a short-lived single-use link to the verified email. Return a neutral response for known and unknown codes. Rotate the PIN and invalidate old sessions after reset. Use server-side rate limits for sign-in, code availability, signup and reset. Hash PINs with a server-side secret and a production-suitable password hashing method. Never store or log the raw PIN.

Keep existing partner codes from `affiliatePartners` and existing associations in `billingInvoices`. New registrations cannot claim an existing code. For legacy partners, the owner can attach a verified email via an invitation and allow that affiliate to set their PIN without changing their referral history. Disabling a code prevents new referrals. Prior eligible renewals stay attributed unless the owner applies a documented correction.

## Owner dashboard

| Page | See | Control |
| --- | --- | --- |
| Overview | Collected payments, active company licenses, upcoming expirations, failed payments, pending checkouts, companies near their voice limit, and affiliate amounts due | Open the exact company, invoice, or partner from every count. |
| Companies | Company and billing contact, license expiry, annual and monthly coverage, PC limit, registered PCs, and the current shared voice balance | Adjust PC limits, revoke an installation, and issue a one-time replacement code for a lost administrator PC. Show effects before confirming. |
| Billing | Checkout state, paid invoices, refunds, disputes, payment failures, and Stripe IDs | Open the corresponding Stripe record for payment, cancellation, and refund actions. Webhooks reconcile the resulting changes in Convex. |
| Voice usage | Used and estimated remaining minutes per company, cycle reset date, and aggregate voice errors | Inspect affected companies and make support decisions using counts and timestamps. Keep translated text, transcripts, samples, and keys out of dashboard responses. Show provider cost only when supported by measured usage and the applicable rate. |
| Affiliates | Code, verified contact, signup and status, referred invoices, earned commission, holds, payout history, and outstanding adjustments | Enable or disable a code, invite a legacy partner, export a payout breakdown, and record a completed manual payout with its transfer reference. |
| Activity | Who changed which account or code, when, and why | Filter by actor, action, company, or partner. Keep account changes and payout records auditable. |

Use Jofolio’s owner identity with MFA and a server-side owner allowlist or role from the identity provider. Check the role on every admin query, export, and mutation. Customer PC activation and affiliate sessions cannot grant administrator access. Give development and production separate URLs or builds and label the environment prominently. Require confirmation for device revocation and payout recording. Display the selected company or affiliate and the actual effect in the confirmation.

Use Pilingual’s existing visual identity, a left navigation on desktop, compact tables, and a search field where it saves time. Make the company and affiliate detail views usable at narrow widths. Use the headline **What needs attention** for the short list of operational issues. Use ordinary form feedback and focus states. No new motion is needed for these workflows.

## Billing and payouts

- Preserve the **$450 annual license with the first voice month included**, **$39/month from month two**, **10% off the first payment with a code**, and **10% recurring commission on eligible collected payments**. Keep the shared company allowance and existing webhook behavior.
- Use Stripe as the authority for payments and refunds. Reuse the invoice ledger and its reversal calculations. Add payout batches and per-invoice allocations, using integer cents. Record a payout after the owner transfers the funds. Prevent duplicates through a unique transfer reference and checks inside the same transaction as the allocations.
- A dispute can hold unpaid earnings. A refund or dispute after payout can create a negative adjustment against future earnings. Show past payouts as historical records and show subsequent changes separately. Keep **earned**, **available**, **held**, and **paid** distinct. Use the current ledger rules to avoid counting the same reversal twice.

## Delivery order

1. **Access and data.** Establish admin and affiliate session boundaries. Add backwards-compatible fields and indexes for verified partners, pending signups, PIN reset, sessions, audit records, and payouts. Connect a transactional email service for verification and recovery.
2. **Self-service affiliates.** Ship the `/affiliates` sign-up and earnings flow on a staging site. Use the existing checkout code path to validate a real code from that flow.
3. **Owner dashboard.** Add the overview, company detail and PC controls, billing and usage, affiliate management, payout records, and activity. Use pagination and indexed filters. Reuse existing authorized operations for recovery and code status.
4. **End-to-end sandbox review.** A new affiliate registers, verifies their email, gets a code and PIN, and checks their empty earnings. A checkout with that code charges $405 in the sandbox. After the webhook, the affiliate sees $40.50 and the owner sees the same entry. Verify one $39 payment adds $3.90, a refund changes the balance, a repeated webhook cannot double-credit it, and a repeated transfer reference cannot double-pay it. Test test-to-production separation, access across affiliates, PIN guessing limits, expired links, reset revoking old sessions, and browser behavior at desktop and narrow widths.
