---
name: magpie-provider-integration
description: Add or update a provider in the user's Magpie provider plugin. Use when implementing site login, model APIs, account balance, or daily check-in; do not use for research-only questions or standalone live acceptance.
---

# Magpie Provider Integration

Integrate only the supplier capabilities the user asked for. Keep website accounts, model credentials, account status, and side-effecting actions distinct. A fixture passing proves the local contract, not that a real supplier account works.

## Start from the real project contract

1. Read the repository instructions and current working-tree changes. Inspect `package.json`, the provider registry in `index.mjs`, the closest existing provider, its tests, `README.md`, and the package script. Preserve unrelated work.
2. Inspect the Magpie host contract actually used by this project before relying on hook names, account locking, login prompts, refresh, or model-list behavior. Prefer a nearby provider that implements the same capability; do not copy one merely because its name or site looks similar.
3. Turn the request into a short scope: which of login, model catalog and calls, balance, and check-in are authorized. Do not add adjacent features just because the site appears to support them.
4. Investigate the supplier's documented or explicitly authorized interface. Record what is observed versus assumed: auth format, endpoints, pagination, response fields, units, expiry and rotation behavior, and errors. Never invent an endpoint or claim real compatibility from a mock.

## Keep credentials and capabilities separate

- Use a website session only for its website endpoints. Use a model API key only for model catalog and model calls unless the supplier explicitly documents otherwise. Never silently substitute an access token, refresh cookie, or panel password for a model key.
- Reuse existing project helpers and shared UA options. Before adding headers, inspect `ua.mjs`, the provider's non-chat requests, and any installed UA-switcher hooks. Remove duplicated behavior only on requests those hooks actually cover; preserve required headers on routes the hooks do not see.
- Validate user input at the boundary. Do not discover, create, or rotate supplier keys unless the user explicitly asked and the documented API requires it. Never print or persist credentials in logs, test output, or documentation.
- Keep account updates inside the host's account-lock contract. Re-read the locked account before saving so an old operation cannot overwrite a replacement account. Persist rotated credentials before an unrelated later request can fail.

## Implement only the requested supplier paths

- **Login:** follow the supplier's documented auth method. Use the project's browser helper and cancellation/cleanup lifecycle only when a browser login is needed. Prefer passive CDP Network response capture; do not inject page scripts with `Runtime.evaluate` on Cloudflare-protected or security-sensitive login flows. Confirm the captured credential with a supported, preferably read-only supplier check before saving it; do not assume every supplier has an identity endpoint.
- **Model catalog and calls:** use the supplier's real catalog when available, preserve model IDs, and advertise only supported variants/capabilities. Restrict forwarding to the intended same-origin model endpoints, attach the model credential at request time, strip foreign credential/cookie headers, and preserve streaming responses. Do not trigger a billable or real model call unless the user authorizes it.
- **Balance:** make the balance hook read-only. Validate both the reported amount and its conversion unit before formatting; do not infer USD from an undocumented quota scale. A balance refresh must not submit check-in.
- **Daily check-in:** follow the supplier's documented eligibility, date, and success contract. Use its idempotency mechanism when available; otherwise persist a pending marker before a mutating request and avoid repeating an ambiguous submission for that account/day. Confirm using an explicit success receipt or a follow-up read when the API provides one. Leave captcha or human verification to the user; never claim success without evidence.

## Treat cyber errors as a hard stop

When a provider returns `err_type=cyber_policy`, or the project's recognized cyber refusal, stop that request at the provider/route boundary. Preserve the `cyber_policy` classification so Magpie reports it, and do not retry, fail over, or return advice such as “please try again.” Use the project's shared cyber-policy helper and existing regression pattern; do not weaken or replace that contract with ordinary error handling.

## Verify the smallest complete change

1. Add focused fixture tests for the requested behavior, important failures, credential separation, and any account/side-effect race introduced by the change. Keep live credentials out of fixtures.
2. Run only the affected supplier tests and necessary host-contract tests. Follow explicit user limits: if cyber testing is prohibited, do not run cyber scenarios or a suite that exercises them.
3. When the change affects the distributable plugin, build it and smoke-test the unpacked package's registry, required files, and key hooks with network access disabled. A local fixture or packaged-host test is not real-site acceptance.
4. Check the final diff, package version/files, user-facing documentation, and `git diff --check`. Update README examples and release notes when the feature changes how users sign in or configure the provider.
5. Live-site acceptance is separate from local integration verification; perform it only when explicitly authorized, and stay within its provider and action limits. Commit, push, install, or restart only within the user's current authorization. A previous release instruction does not imply permission to install or restart now.

## Report for the user's next step

State the provider and capability delivered, version and commit when released, what local checks passed, and what remains unverified with a real account. Give the exact manual acceptance action, such as adding a model key and refreshing the catalog. Never describe mock, package-load, or host-fixture success as proof of real login, balance, model response, check-in receipt, or next-day scheduling.
