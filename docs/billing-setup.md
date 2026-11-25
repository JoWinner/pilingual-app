# Pilingual Stripe setup

## Configure a Stripe sandbox

Use a separate Stripe sandbox and a development Convex deployment. Create these active, flat-rate recurring USD prices in the sandbox Dashboard:

| Product | Price | Recurrence |
| --- | --- | --- |
| Pilingual company license | $450.00 | Every year |
| Pilingual managed voice | $39.00 | Every month |
| Pilingual live translation company plan | $170.00 | Every month |

Create a 10% coupon with duration **Once**. It can be restricted to the company license product. Pilingual validates affiliate codes itself and applies the coupon to the Checkout Session. Stripe should not enable a separate promotion-code field for this flow.

Configure the Stripe customer portal to show invoices, update payment methods, and cancel subscriptions at the end of their current term. The live translation plan has one monthly subscription. Customers with the annual plan manage its license and monthly voice as separate subscriptions. Leave portal price and quantity changes disabled because the desktop entitlements are based on the configured products.

Set these values on the Convex deployment. Convex supplies `CONVEX_SITE_URL` automatically.

| Variable | Value |
| --- | --- |
| `STRIPE_SECRET_KEY` | Server-only sandbox restricted API key. Give it write access to Checkout Sessions, Customers, Subscriptions, and Customer Portal sessions. Give it read access to Prices, Coupons, Invoices, Invoice Payments, Payment Intents, Charges, Refunds, and Disputes. |
| `STRIPE_ANNUAL_PRICE_ID` | Company license Price ID |
| `STRIPE_VOICE_MONTHLY_PRICE_ID` | Managed voice Price ID |
| `STRIPE_REALTIME_PRICE_ID` | Active licensed recurring USD Price ID for $170 every month. Use the Price ID from the matching Stripe environment. |
| `STRIPE_PARTNER_INITIAL_COUPON_ID` | One-time partner Coupon ID. Required for partner checkout. |
| `STRIPE_PORTAL_CONFIGURATION_ID` | Optional portal configuration ID. Omit to use the Stripe account's default configuration. |
| `PILINGUAL_DEFAULT_DEVICE_LIMIT` | Number of registered Windows PCs included in each new company order. Defaults to 3. |
| `STRIPE_WEBHOOK_SECRET` | Signing secret for the endpoint below |
| `PILINGUAL_REALTIME_RELAY_URL` | Deployed relay URL in the form `wss://<relay-host>/v1/media`. |
| `PILINGUAL_REALTIME_RELAY_SECRET` | Shared server-only relay credential, 32–128 characters. Use the same value on the relay and Convex. |
| `PILINGUAL_REALTIME_CHECKOUT` | Set to `enabled` after verifying the monthly plan and relay in the intended environment. |

Add a **snapshot** webhook endpoint in Stripe Workbench for the same sandbox. Use `https://<deployment>.convex.site/v1/stripe/webhook` and API version `2026-10-28.endive`.

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `checkout.session.expired`
- `invoice.paid`
- `invoice.payment_failed`
- `invoice.payment_action_required`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `customer.subscription.paused`
- `customer.subscription.resumed`
- `customer.updated`
- `charge.refunded`
- `refund.created`
- `refund.updated`
- `charge.dispute.created`
- `charge.dispute.updated`
- `charge.dispute.closed`
- `radar.early_fraud_warning.created`

The legacy hosted Checkout collects the first annual payment and shows the terms for both recurring charges. The paid webhook starts the voice subscription with a trial ending one UTC calendar month after payment. It uses the customer's saved payment method. Stripe starts the first monthly invoice when the trial ends. Paid invoice service dates drive the license and online voice access independently. An unsuccessful renewal leaves any prior paid term available through its expiration.

Eligible new company buyers using a compatible Windows build see the live translation subscription when the rollout flag and relay settings are ready. Older builds can connect to an existing active company and must update to start a new purchase. The billing order records the buyer's acceptance of the billing terms. Stripe creates one subscription. Its paid invoice service dates set the license period and the reset for the shared 420 live call minutes. Existing orders renew under their agreed terms. Plan changes for an existing company require a separate agreement with support. Keep its existing Stripe subscriptions and Convex records in place while evaluating a transition.

## Partner codes and payouts

Create a partner code from the terminal connected to the intended Convex deployment:

```powershell
npx convex run billingState:setPartner '{"code":"EXAMPLE","enabled":true}'
```

Run the same command with `"enabled":false` to stop new checkouts from applying the code. Existing company referrals retain their original partner attribution.

Partner codes and commissions apply to eligible annual plan purchases and renewals. Live translation checkout uses the full monthly price.

The Convex `billingInvoices` table records one row per paid Stripe invoice. Filter by `partnerCode` using its index to reconcile each partner. Amounts are in USD cents. For a code referral, the first $405 invoice earns $40.50. Each eligible $450 annual renewal earns $45.00, and each eligible $39 managed voice payment earns $3.90. Settled refunds reduce the entry proportionally. Disputes hold the affected amount until Stripe resolves them. The invoice, charge, and dispute IDs support reconciliation against Stripe.

Pilingual records accruals. The billing operator should reconcile current `commissionAmount` against prior payments by invoice ID, disburse the balance through the approved partner payout process, and record payment references in the payout records. Carry adjustments to previously paid invoices into the next settlement. Stripe Connect is only needed if Pilingual later automates partner disbursements.

## Verify before launch

1. Run `npm test` for the signed webhook fixture, duplicate delivery, partner pricing, annual and voice renewal, and partial and full refund cases.
2. In the real Stripe sandbox, start one checkout at $450 and another with a registered partner code at $405. Use Stripe test payment details. Return to the desktop and verify that it registers one administrator PC, shows the included voice term, and shows the annual expiry and the included number of PCs.
3. Inspect both Stripe subscriptions. The voice trial should end on the displayed reset date. Exercise the first $39 payment and a failed payment before release. In the sandbox only, ending the voice trial early lets you exercise payment without waiting a month. Verify the scheduled date before ending it.
4. Open **Manage billing** as the admin, update the sandbox payment method, and verify both subscriptions use the customer default. Exercise a paid invoice and refund on the test customer. Verify the matching Convex records and the remaining access dates.
5. On the isolated monthly plan deployment, connect the relay to the matching Convex deployment, set the monthly sandbox Price ID and enable realtime checkout. Start a new company from the Windows app, verify the $170 prepayment disclosure and unchecked recurring-payment consent, and complete a hosted Stripe test payment. Confirm one subscription, one administrator PC and a 420-minute company balance. Exercise a renewal, full refund and end-of-period cancellation in the sandbox. Verify that a paid renewal resets the balance and a full refund ends the associated entitlement.
6. Use separate live keys, prices, coupon, portal configuration, and signing secret when provisioning production. Deploy the compatible backend, website and relay before enabling live checkout. Keep the monthly Price ID and webhook enabled while there are paid or renewable live translation subscriptions, including when sales are paused. Confirm applicable tax registrations and collection before selling. The current checkout validates the stated USD totals and does not enable automatic tax. Review collection and total handling against local tax requirements before adding Stripe Tax. [Stripe recurring tax collection](https://docs.stripe.com/billing/taxes/collect-taxes)
