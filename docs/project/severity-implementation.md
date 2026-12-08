# Descriptive severity implementation and cutover

2026-11-28. Approved local amendment to the existing POC, starting from d00cf232314c823c1f2dee7a3a6aca1d3485620c. No Sprint6, remote publication or hosted mutation. Local checkpoint is the commit containing this record (`git rev-parse HEAD`); no credentials or private target IDs are included.

## Implemented contracts

- `Incident.classification` is additive and written only when a new incident wins normal creation. Envelope: `formatVersion:1`, `rule:source-identity-v1`, `sourceSeverity` and equal `effectiveSeverity`, each canonical strings0–5. No automatic escalation/de-escalation; no source event/fingerprint transformation.
- Legacy snapshots are read without backfill. Selected SLA snapshots provide original source, while effective severity is marked not separately recorded. Legacy manual-triage source uses one page-bounded original-problem evidence query and matching installation/tenant/source/problem/time/site/uplink; absent/ambiguous evidence is unavailable, not0. Public severity projection has formatVersion1, source/effective nullable, and recorded/legacy-source/unavailable provenance; strict clients reject inconsistent/spoofed formats. Both main incident and embedded tenant-authorised context projections retain their existing access guards.
- SLA policy target keys P1/P2/P3, selection/tie-breaks, versions, clocks, timestamps and operation/receipt snapshots remain unchanged. UI presents them as Contract target A/B/C with contractual durations, never severity. Existing policies are not republished or automatically expanded for low severities.
- JSM config `formatVersion:2` has exactly five `priorityIds` slots keyed1–5, with explicit opaque native IDs. CAS `version` remains independent. Known target labels are Disaster→Highest, High→High, Average→Medium, Warning→Low, Information→Lowest; exact owner-verified IDs must be configured privately. Code0 has no mapping/default. No native priority or field identity is hardcoded into production source.
- New JSM intents require a selected SLA (existing trusted repository contract), recorded nonzero classification and v2 configuration. Classification/configuration-required states have null intentId/issue; no intent write or native POST occurs. Missing legacy effective classification is not inferred from a P key. Existing historical incidents without an intent therefore require classification review; no retroactive classifier/admin override workflow is added by this amendment.
- Legacy configuration format omitted/1 and original request snapshots remain decoded. Current v2 configuration downgrade is rejected by the authorised application configure service. No conversion of three old IDs into five and no destructive schema changes.

## Intent continuation and historical preservation

Existing intent lookup precedes incident/configuration reads and request construction. Its saved request/configuration/marker is authoritative even when current configuration is missing or changed. Linked and manual-review outcomes remain; prepared and known-rejection retry-wait continue original bounded create contract. Ambiguous/sending/reconciling continue original marker reconciliation only, respecting lease/due time and existing attempt limits. Empty searches never justify a new POST. Concurrent ensure winner remains authoritative. New v2 request descriptions add source/effective descriptive severity; old stored requests and native issues are not patched.

No policy migration, snapshot rewrite, deadline adjustment, receipt replay identity change, queue submit, SQL/KVS mutation, native incident or notification was performed against hosted systems. Native closure remains disabled. Low-severity mappings do not create an eligibility rule: existing explicit policy/admission gates remain, and unmapped Information/Warning remain manual triage.

## Operator presentation and themes

Both existing frontend resources share safe-to-bundle classification metadata and Severity components/styles; existing view.theme.enable bootstrap retained. Badges include visible text and Zabbix default fills0#97AAB3,1#7499FF,2#FFC859,3#FFA059,4#E97659,5#E45959. Fixed black severity text contrasts5.87–13.66:1; host surface/borders/focus remain token-based. This is an approved semantic palette exception to the earlier all-colours-token rule, covered by tests of actual computed foreground/fill in simulated light/dark modes and numeric contrast for every fill. Installed Jira theme acceptance remains unverified.

Incident/NOC/context views distinguish source/effective, contractual SLA and lifecycle. The NOC severity filter/sort is loaded-page-only; legacy uses original source with explicit labelling. Canonical numeric severity sorting has stable ID tie-break; server cursors and SLA tie-break remain unchanged. Generic Inventory field previews hide legacy target identifiers behind friendly labels. Native JSM notifications are still JSM-owned; no external delivery or unsupported notification colour control added.

## Validation and risk

Final canonical validation:605 tests/53 files,13 POC orchestration cases; statements94.72%, branches93.21%, functions96.83%, lines95.86%; all lint/format/strict TS/build/local-manifest gates pass.20 local harness checks and the synthetic browser fixture pass. See dated audit entry for commands, failures corrected and dependency-cache discrepancy. Tests use adapted SQLite, mocked SDK/Jira/Bridge and jsdom; they are not native acceptance. Thresholds retained. Runtime dependencies/lockfile/manifest/physical migration files and frozen diagnostic implementation/tests are unchanged. LH-014 remains OPEN; isolated synthetic DEVELOPMENT risk acceptance is not staging/production approval.

## Next exact-artifact gates

1. Owner-approved normal publication of the new exact local head after incremental privacy review, required CI; PR3 stays draft/unmerged.
2. Recalculate bounded resource ledger for extra tenant-scoped reads; fresh current Console evidence may replace frozen automation. Usage/pending jobs/intents/receipts and reservations remain separate; unknown stays UNKNOWN and approved SQL reservation remains NONE.
3. Verify stock request-type compatibility with gateway-required priority/marker/warning/deadline/policy metadata and effective Forge app permissions. Connector metadata alone does not establish app authority. Use private verified target IDs; no new project/scopes/defaults invented.
4. Exact artifact authenticated Forge validation, separately scoped major-version acknowledgement, deployment and installation consent; applicable schema readiness without destructive migration.
5. Execute separately approved20-operation hosted plan/staged ledger: bounded synthetic monitoring→native incident, source/effective/native priority, durable receipt/duplicate/idempotency, NOC, tenant-authorised embedded context/revocation, installed themes and post-run usage evidence. No hosted action authorised by the local code approval.

Official palette and theme sources reverified2026-11-28: [Zabbix settings/default colours](https://www.zabbix.com/documentation/current/en/manual/api/reference/settings/object), [Forge theme bootstrap/custom colours](https://developer.atlassian.com/platform/forge/design-tokens-and-theming/). No new Forge syntax/API/scopes/storage engine or dependency introduced.
