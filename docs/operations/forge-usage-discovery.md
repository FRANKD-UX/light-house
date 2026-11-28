# Read-only Forge resource preflight

Verified against official references on 2026-11-28. This is owner-operated external Node.js engineering tooling, not Light House runtime functionality or Sprint 6. The owner's explicit authorisation permits GraphQL only in this diagnostic. The application's GraphQL prohibition remains unchanged. No runtime, dependency, manifest, schema or hosted configuration change is required.

## Supported interface and evidence gaps

Forge MCP and the [official export guide](https://developer.atlassian.com/platform/forge/developer-space/export-app-resource-usage/) confirm `ecosystem.devConsole.appResourceUsage`, `DevConsoleAppResourceUsageFiltersInput`, flat/grouped responses, `ENVIRONMENT_ID`, context ARIs, pagination and one resource per request, limited to five requests per minute. The documented example establishes `FUNCTION_COMPUTE` with `GB-seconds`. These are API capabilities, not observed account usage.

The export guide does **not** enumerate SQL/KVS/log resource keys, provide the required experimental program name, define a metering data-through field, or specify pagination exhaustion semantics. Its prose says usageKey, while the actual example uses `filters.resource`; this utility follows the example. It discovers the resource enum through authenticated schema introspection and validates configured keys against that enum. If the resource field is not an introspectable enum, the schema differs, or introspection is denied, it stops with an explicit unsupported-schema result. It does not guess alternative keys or weaken validation. The appId variable is passed unchanged; a genuine Forge app ARI or an explicitly verified UUID is accepted. Prefer the exact manifest app.id: the related [metrics export reference](https://developer.atlassian.com/platform/forge/export-app-metrics/) documents that ARI format, while the usage example does not specify its representation. Verify usage-specific acceptance before treating collection as operational.

The [official GraphQL reference](https://developer.atlassian.com/platform/atlassian-graphql-api/graphql/) documents API-token authentication through `https://{site}.atlassian.net/gateway/api/graphql`; the `api.atlassian.com/graphql` route is described for OAuth clients. It also specifies `X-ExperimentalAPI: <betaName>`: obtain the exact program name from the authenticated Explorer's field documentation. The export guide requires that header but supplies no value. **Its exact value remains UNVERIFIED here.** Never use the synthetic test header from the mocked fixtures against Atlassian. Unsupported header values are not tried automatically.

The enabled integrations expose no arbitrary authenticated usage-query transport. Existing ChatGPT Jira/JSM authentication and Forge CLI authentication do not establish this API's owner-account Basic authentication. No cookies, browser sessions, CLI credentials or account stores were inspected. No live usage request or authentication attempt was made during preparation.

## One secure owner-local setup

1. Confirm the Atlassian account **owns** the existing Forge app; contributor or Jira administrator status alone does not satisfy the documented requirement. Use that account's suitable existing API token, if available. If none exists, the owner can create one locally through the account API-token page linked by the export guide, subject to the existing credential-provisioning authority. No credential provisioning is performed by this tool. Do not send any token through chat.
2. In the persistent recovery checkout, create an owner-only, Git-ignored directory, for example `umask 077` followed by `mkdir -p e2e/.local`. Keep configuration and reports there. Never commit them, even if they appear sanitised. The configuration contains **no email or token**.
3. Create `e2e/.local/forge-usage.config.json` containing only the confirmed `site` hostname (no scheme/path) and the genuine manifest `app.id` as `appId` (preserve its ARI). Run schema discovery below. Email and token are entered without echo directly in a real local terminal; the JSON goes to the private report file. No credential is accepted in arguments, environment variables or files. Run without shell tracing, terminal recording or command wrappers that capture input. Credentials live in process memory for that invocation only; JavaScript cannot guarantee memory erasure.
4. In the authenticated GraphQL Explorer, verify the usage field's exact experimental program name and the intended resource identifiers/units from the live schema. Extend the same **non-secret** configuration with `experimentalApi`, `developmentEnvironmentId`, `developmentEnvironmentVerified: true`, and optional `siteCloudId`. Obtain the DEVELOPMENT ID from supported environment metadata; UUID syntax alone is not proof of its label. The boolean records an owner verification, not an API-discovered environment label. This collector does not establish the account's identity or app ownership independently.
5. Add `resources` mappings for the remaining desired metrics using discovered enum members and the units below. Each mapping is `{ "resource": "<verified enum member>", "unit": "<required unit>" }`. Placeholder values are explanatory, never working IDs. No SQL/KVS/log resource identifiers are supplied as defaults. Verify that the site/context ARI is a Jira site context as documented before selecting it. The tool additionally resolves the configured hostname via `tenantContexts` and requires an exact cloud-ID match before sending any site-filtered usage request. These queries share the same request budget.
6. Run collection locally. Inspect the sanitised report and share only approved evidence. Reuse this configuration for subsequent collections; owner credentials must be entered each time. Exit status 1 means collection is incomplete/unavailable, not necessarily an authentication failure. Do not suppress it in admission automation.

```sh
node scripts/forge-usage-discovery.mjs --help
node scripts/forge-usage-discovery.mjs --config e2e/.local/forge-usage.config.json --discover > e2e/.local/forge-usage.schema.json
node scripts/forge-usage-discovery.mjs --config e2e/.local/forge-usage.config.json > e2e/.local/forge-usage.report.json
```

A non-interactive terminal fails closed (`INTERACTIVE_OWNER_CREDENTIALS_REQUIRED`). No credentials are requested through chat, extracted or persisted. Ctrl-C cancels the hidden prompt and restores terminal mode. Only the fixed, validated Atlassian site gateway can receive credentials; redirects are rejected. Queries are fixed read-only templates, never caller-supplied GraphQL.

## Metric contract

| Report key       | Required returned unit | Current identifier evidence          |
| ---------------- | ---------------------- | ------------------------------------ |
| sqlRequests      | requests               | UNKNOWN; verify enum and unit        |
| sqlCompute       | hours                  | UNKNOWN; verify enum and unit        |
| sqlStorage       | GB-hours               | UNKNOWN; verify enum and unit        |
| functionsCompute | GB-seconds             | FUNCTION_COMPUTE, documented example |
| kvsRead          | GB                     | UNKNOWN; verify enum and unit        |
| kvsWrite         | GB                     | UNKNOWN; verify enum and unit        |
| logsWritten      | GB                     | UNKNOWN; verify enum and unit        |

Units are the requested output contract, not a claim that all platform responses use those spellings. Unsupported spellings, scaling, resolution or resource types produce UNKNOWN; no implicit conversion or guessed unit is allowed. Any necessary verified unit adapter requires a separate reviewed local change. These limitations may prevent complete collection until genuine schema/response evidence is available.

Each configured metric gets an unfiltered flat all-environment/all-site query and an `ENVIRONMENT_ID` grouped query selecting the owner-verified DEVELOPMENT ID. With a verified site, a separate grouped/context-filtered series supplies `siteAllEnvironments` and `siteDevelopment`. All-site totals are retained independently. Only single-resource calls are made. No raw identity, hostname, cloud/environment ID, raw exception, response body or authorisation header is projected in reports. The validated resource enum catalog is included for setup; credential-reflecting identifiers are rejected.

`value` is an exact decimal-string sum of returned daily observations, explicitly labelled `SUM_OF_RETURNED_OBSERVATIONS`. It is neither an estimate nor proof of fully current monthly billing. Missing data, an absent DEVELOPMENT group, invalid units, duplicated periods/groups or incomplete pagination yield UNKNOWN. Explicitly observed zero is preserved. No empty series is interpreted as zero. The query interval is UTC month start through the initial capture timestamp; capture/completion timestamps do not establish metering freshness. Current-day observations may still be partial.

`meteringDataThrough`, `currentCharges` and `forecastedCharges` remain UNKNOWN: the verified usage response provides no established fields for them. The export guide points to separate Commerce APIs for cost insights; none are invoked and no costs are calculated here. All returned pagination can be exhausted while metering freshness remains unknown. `pendingJobs`, `pendingIntents`, `durableReceipts` and `outstandingReservations` remain independent UNKNOWN evidence. `approvedSqlReservation: NONE` records the present owner disposition, never a computed authorisation.

## Bounds and failure handling

At most **48 HTTP requests**, four pages per resource/scope, 15 seconds per request/body and a 15-minute collection deadline (checked before each call). Initial silence is 60.1 seconds and subsequent requests are at least 12.1 seconds apart; no parallel requests or automatic retries. Run only one collector for the owning account at a time and do not run another exporter concurrently. These client bounds cannot police other account traffic. Rate-limit, authentication/access and server failures halt collection; HTTP 429 stops without retry. Resume later only after the documented rate window/retry advice, using a fresh bounded run. This does not reserve Forge SQL, Functions or KVS budget.

Pages must match requested page numbers and valid page sizes. Because the documentation omits a terminal flag, a short page is not enough: an explicit empty next page is required within the four-page cap. Unexpected pagination or a service that does not return an empty terminal page produces UNKNOWN, not a guessed total. Seven resources × two scopes × two pages plus two schema calls = 30 requests; optional site verification and seven additional two-page grouped series = 45. Larger histories may exhaust 48 and must remain incomplete. No automatic cap increase is provided. A one-MiB response limit bounds parsing; GraphQL errors, including partial-data errors, discard that series. Reports omit remote error text. See the mocked test suite for the supported parser contract; hosted schema/units and pagination behaviour remain unverified.

## Latest supplied Console evidence and admission hold

Owner-supplied partial Console capture: approximately **2026-11-28 14:12 UTC**, reporting November 1–28. Functions compute **34.5344 GB-seconds**, KVS reads **0 GB**, KVS writes **0 GB**, extra usage charges **USD 0**, forecast **USD 0**. Environment and site filters UNKNOWN. SQL requests/compute/storage, logs and data-through UNKNOWN. These are supplied Console observations with uncertain attribution, **not** results of this utility and not a fresh DEVELOPMENT baseline. Older SQL figures must not fill the gaps.

The actual Jira interface now establishes that the interactive account cannot create a space through the attempted workflow because organisation permission controls creation. It does not establish project absence. The owner is investigating organisation/Jira/JSM access; repeat bounded project discovery only after a material change. Do not provision a project/site, grant permissions or upgrade subscriptions.

Pending jobs/intents/receipts remain UNKNOWN; approved SQL reservation NONE; proposed 600 requests remains unapproved. Continue using the [existing authorisation bundle](sprint-5-hosted-authorisation-bundle.md) and its referenced 20-operation plan. No hosted mutation, major acknowledgement, deployment, installation, schema write, event submission, native incident or closure is admitted. PR #3 stays draft. LH-014 remains OPEN (five high/seven moderate affected packages); isolated synthetic DEVELOPMENT disposition does not transfer to staging/production.

The handover audit reproduced the historical cache-sensitive attribution difference: default-cache full/production18 affected packages (11 high/seven moderate), fresh-cache full12 (five high/seven moderate), with the same three advisory roots. No dependency change or remediation. See the [dependency assessment](../project/dependency-security-assessment.md); retain the conservative evidence alongside the acknowledged12-package baseline.
