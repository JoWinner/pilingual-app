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

## Create the Windows package

Publish the reviewed privacy notice and user agreement with the customer build and checkout. Confirm processor identities, support contact, data retention and deletion procedures from the deployed service. Check licensing for the exact dependencies, speech assets and Windows audio drivers distributed with or acquired for the build.

```powershell
.\.venv\Scripts\python.exe -X utf8 scripts\build_customer.py --service-url https://YOUR-DEPLOYMENT.convex.site --output .\dist\Pilingual-Windows.zip
```

The portable ZIP installs Python dependencies on the destination PC and requires the Windows audio prerequisites listed in [Customer setup](../CUSTOMER-SETUP.md). The package contains the app source and launcher. Signing and a standalone Windows installer can be added to the release process if needed.
