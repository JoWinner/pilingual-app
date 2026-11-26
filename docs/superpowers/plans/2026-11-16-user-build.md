# Pilingual user build

The buyer activates Pilingual for a company. An operator opens it, chooses the two call languages and the voice the other person will hear, and starts translation. Account details and troubleshooting have their own places. The existing developer build remains the tool for provider and recognition testing.

## Activate this PC

| State | User-facing controls and copy |
| --- | --- |
| First launch | **Activate this PC**. One input labeled **License code** and one primary button labeled **Activate**. Offer **View pricing** for buyers and **Get help** for operators. |
| Activated | Show the company name in **Account** and open the call screen. Remember the activation on this PC. |
| Limit reached | **Your company has used all its PC activations. Ask your administrator to free a spot.** |
| Expired or revoked | Explain the state and show **Manage license** or **Activate with another code**. Reserve renewal and billing actions for the company administrator. |
| Connection failure | **Couldn’t reach Pilingual. Try again.** Keep an entered code available for the retry without logging or exporting it. |

The company administrator activates approved PCs with an activation code. The server exchanges it for a revocable credential bound to that installation. Avoid collecting the buyer’s email again on each PC. Keep the partner discount code in checkout, where the buyer sees the total change before paying.

## Call screen and voice choice

Keep the language selectors, **Check audio**, **Start translation**, **Stop translation**, and translated text in the main call flow. Keep typed replies within the call. Show the selected voice and a compact usage line near the start control, with the reset date and plan details in **Account**.

| Voice option | What the operator hears and does |
| --- | --- |
| **Standard voice** | Use the default managed voice for the selected language. |
| **My voice** | The caller hears outgoing translated replies in the operator’s saved clone. Incoming translated speech uses the configured standard voice. Once a clone is ready, display its chosen name in the picker. |
| **Offline voice** | Use on-device speech with no managed voice usage. Offer it when the allowance runs out, a managed voice is unavailable, or the operator prefers it. The call service still needs internet. |

Use **Voice the caller hears** as the field label. Offer **Preview voice** with a fixed sample sentence and a stop control. Preview must not speak into the call. Explain quota use if preview generation is metered. **Add my voice** explains that a recording is sent to the voice service and requires confirmation of permission before upload. Show plain-language progress and failure states and provide a way to remove the saved voice. Verify provider-side deletion behavior before making claims about deletion.

Move recognition settings, provider selection and identifiers, tuning, timing and raw errors out of the ordinary call flow. Put device troubleshooting and a diagnostics export under **Help**. In the user build, settings responses, errors and exports also omit provider and model internals. The service selects the model. The November 30 switch needs no new voice choice, activation, payment, or balance reset.

## Pricing and account

Use one pricing table. Treat the included month and ongoing voice as billing phases of the same offer. Show these amounts before the customer confirms purchase, and repeat the actual dates and total in **Account**.

| Item | Customer-facing copy |
| --- | --- |
| Today | **$450 USD** for the annual company license and your first month of managed voice. |
| After the first month | **$39 USD/month** for managed voice, starting one month after signup. |
| License renewal | **$450 USD/year**, billed separately from the voice subscription. |
| Windows PCs | One company license covers multiple registered Windows PCs. Show the agreed number of activations in the order and in **Account**. |
| Monthly voice time | **About 432 minutes of generated English speech**, shared across the company’s PCs and both sides of calls. Actual speech time varies by language. |
| Partner code, when applied | **$405 USD today**. The order summary shows $39 USD/month from month two and the $450 USD annual renewal. |

For usage, show **About 300 voice minutes left** and **Resets [date]**, using the backend balance. The display converts the remaining share of the allowance to an English-equivalent minute estimate. Generated voice time can differ from the duration of a WhatsApp call. Do not show a countdown clock during speech or promise a fixed number of minutes in every language. At the limit, offer **Switch to offline voice**. Keep commission terms in the affiliate material.

## Privacy notice and user agreement

Give the buyer visible links to **Privacy notice** and **User agreement** beside checkout. Show the user agreement during first activation when operator acceptance is required. Store the accepted version and timestamp. Keep both links available under **Account**, and give operators a short explanation of cloud voice when they first enable it.

- **Privacy notice.** Describe which data stays on the PC, which translated text goes to the cloud speech provider, what is sent when creating a clone, and what the account and usage service stores. Identify the actual processors, retention and deletion practices, and a way to make privacy requests. Finish this text against the deployed data flow, contracts and service settings before publishing it.
- **User agreement.** Cover company access and device allowance, the initial and recurring charges, the voice allowance, cancellation and renewal, authorized calling and voice-cloning use, and customer support. Define the rules for the customer’s call participants separately from the operator click-through.
- **Session history.** Proposed default for the user build is a live transcript with saving off. Offer an explicit **Save transcripts on this PC** setting and **Delete saved transcripts**. The current developer build saves local text history, so update persistence and test it before claiming history is off. Keep transcript content out of the default diagnostics export.

Plain-language disclosure for the managed voice flow, to verify against the implementation before publication:

> Pilingual recognizes and translates speech on this PC. With an online voice, translated text is sent to our speech provider to generate the audio. If you create a voice, your recording is sent to the provider to create it. See the Privacy notice for how your information is handled.

## Implementation order and release checks

1. Define the server responses for activation, available voices, and remaining usage. Keep the company, active PC, voice choice, authorized billing cycle, and allowance server-owned. Use mocked states to build the user screens before checkout is connected.
2. Update the control board and customer launcher for activation, the simplified call screen, and **Account**. Verify normal start and stop, voice preview, clone processing, lost internet, exhausted usage and expired license. Review in a real browser at the usual Windows desktop width and at a narrow width. Keyboard users can reach every control and hear status changes through accessible feedback.
3. Connect the managed voice flow and month-to-month usage meter. Verify a two-way call, a second PC drawing on the same balance, and the model switch. Check that a customer with old local history can still manage that history.
4. Connect checkout, annual renewal and monthly renewal. Verify $450 today with the first month of voice included, $405 with a valid code, and the first $39 voice payment a month later. Test activation limits and credential revocation before offering the installer. Publish the policy links with the checkout and installer.

Use the existing Pilingual visual identity. Keep the call controls in view and keep Account forms and text lightweight. No new motion is needed for this flow. The voice preview is the interaction users need to judge their choice.
