# Managed Voice Implementation Plan

The first implementation authorizes voice usage against a company’s paid billing cycle. SQLite gives the first single-server gateway a persistent, transactional usage store. The Windows clients will send authorized requests to that gateway, which holds the Fish credential.

## Agreed offer

- USD 450 on signup for a yearly company license and the first month of voice. The annual license renews at USD 450. Voice charges of USD 39 begin one month after signup.
- Registered Windows PCs share 600,000 UTF-8 bytes per voice billing cycle across both call directions.
- New calls starting November 30, 2026 at 00:00 UTC use S2.1 Pro. Calls started earlier use Drama 3. The model switch has no effect on the allowance or either billing schedule.
- The affiliate code discounts the initial payment by 10%. The attributed affiliate earns 10% of eligible collected payments, including annual and monthly renewals.

## Implementation order

1. **Company usage**. In `managed_voice.py`, implement clock-based model selection and an atomic `VoiceUsage.reserve(company_id, cycle_id, request_id, text)` operation. Store usage by company and billing cycle. Replayed requests are never forwarded twice. `release_unbilled(company_id, request_id)` returns allowance only after a confirmed unbilled attempt. Run `python -m unittest test_managed_voice -v` for shared use, concurrent requests, UTF-8 counting, retries, and the switch boundary.
2. **One real call through the gateway**. Add company and workstation credentials, a server-owned billing cycle, and streaming through the existing Fish integration. Authenticate each request before reserving usage. Resolve the clone and model on the server. Exercise both directions on a Windows WhatsApp call, including a second PC, a quota rejection, and a provider error. Keep the existing desktop Fish path available for manual comparison.
3. **Activation and checkout**. Connect verified payment events to company license and voice-cycle entitlements. Verify in test mode that signup charges USD 450 once, the monthly charge starts after the included month, annual renewal stays independent, and the 10% code and recurring commissions produce the agreed amounts. Deduplicate payment events and account for refunds. Record the approved workstation count when onboarding the first company.

Test managed voice with real credentials after Fish confirms the proposed operation on its paid API. Use the existing direct Fish integration for the live comparison in the meantime.
