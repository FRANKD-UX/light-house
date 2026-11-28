# Severity terminology compatibility audit and implementation proposal

Audit date: 2026-11-28. Source checkpoint: d813ec427abfd99763a99bba1f5dc8169cdc7b91. Scope: bounded local audit of the existing POC; no runtime, test, schema, API, dependency or manifest implementation changed. No Sprint 6, hosted mutation, source submission or publication. Owner-approved terminology is distinguished from the proposed implementation below.

## Owner-approved classification and proposed Jira mapping

| Code | Canonical severity | Zabbix default colour | Proposed native Jira priority                |
| ---- | ------------------ | --------------------- | -------------------------------------------- |
| 0    | Not classified     | Gray, #97AAB3         | Requires classification; no default priority |
| 1    | Information        | Light blue, #7499FF   | Lowest                                       |
| 2    | Warning            | Yellow, #FFC859       | Low                                          |
| 3    | Average            | Orange, #FFA059       | Medium                                       |
| 4    | High               | Light red, #E97659    | High                                         |
| 5    | Disaster           | Red, #E45959          | Highest                                      |

The owner's proposed native IDs stay in verified private target configuration, not shared severity constants. Jira IDs are opaque integration identifiers; their numeric-looking values must never be interpreted as severity. This table does not grant admission to create an incident. Source labels/colours can be customised in Zabbix; the application proposal adopts its documented defaults, not an unverified site customisation.

Official sources reviewed 2026-11-28: [current severity guide](https://www.zabbix.com/documentation/current/en/manual/config/triggers/best_practices/severity), [numeric macro values](https://www.zabbix.com/documentation/current/en/manual/appendix/macros/supported_by_location), [default colours](https://www.zabbix.com/documentation/current/en/manual/api/reference/settings/object). The supplied older severity URL returned404 on direct fetch; current8.0 best-practices route and settings reference were available. No undocumented colour values inferred.

## Compatibility findings

| Area                          | Actual dependency / semantics                                                                                                                                                                                                                                              | Required treatment                                                                                                                                                                                                                                                    |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Incident domain               | `Priority = P1/P2/P3` in model.ts; policy severityMap/unknownImpact selects one of three duration targets. SlaSnapshot persists priority, input severity, policy/version, confidence and immutable times.                                                                  | Retain legacy policy-target codes internally; do not present them as six-level severity.                                                                                                                                                                              |
| Meaning is configurable       | Core fixture maps5→P1,4→P2,3→P3; POC fixture maps4→P1. Unknown-impact policy can override the target independently of input severity.                                                                                                                                      | No universal P1→Disaster or other reverse mapping exists. That rename would misclassify High in the POC.                                                                                                                                                              |
| Impact and effective severity | determineImpact returns affected/protected/uncertain services/customers, confidence and tiers. It does not output a six-level effective severity. selectSla consumes the original severity and impact to choose contractual timing.                                        | A new effective-severity rule must be explicit; no customer-count escalation or tier-to-severity inference.                                                                                                                                                           |
| Monitoring ingress            | ZabbixAdapter validates severity as a one-character string0–5. Monitoring stores it in event_json and hashes the normalised event; incident evidence retains it.                                                                                                           | Keep the existing wire/raw value and fingerprint bytes. Derive display metadata separately; do not transform the source event before dedupe.                                                                                                                          |
| Original versus later events  | Initial problem selects the immutable incident/SLA. Updates/recoveries are separate evidence, and tests preserve the original selection after a later severity0 update.                                                                                                    | Do not classify an incident from its latest recovery/update severity or recalculate historical SLA.                                                                                                                                                                   |
| Foundation persistence        | v001 sla_policy_versions has p1/p2/p3 duration/warning columns; definitions and fixtures retain demonstration-only priority_map.                                                                                                                                           | Physical column names and immutable v001 DDL are compatibility identifiers; no renaming/migration. These demonstration policies are separate from operational v003 policies.                                                                                          |
| Operational persistence       | v003 incidents.snapshot_json and incident_policies.policies_json retain legacy target keys; v004 configuration_json/request_json snapshot those keys and actual request values. v005 operational aggregates also carry SLA snapshots.                                      | Preserve stored JSON, CAS revisions, policy versions, deadlines, receipts, markers, leases and unique keys. JSON format changes count as persistence changes even without SQL DDL.                                                                                    |
| JSM contract                  | JsmPriority and priorityIds expose three legacy keys; request() chooses a Jira ID from the SLA priority.                                                                                                                                                                   | Three slots cannot express the requested five native priorities plus unclassified state. Version the integration contract; never reuse a Jira ID as severity.                                                                                                         |
| JSM text/notifications        | Current generated summary/description contains synthetic identity/impact/time/policy but no descriptive severity. JSM owns native notifications.                                                                                                                           | Add descriptive source/effective severity only to new approved request bodies; do not rewrite stored intents or existing issues, create custom email, or assume notification templates/colours are controlled by Forge.                                               |
| Native admission              | Orchestration checks ready receipt/schema, selected SLA, JSM readiness/configuration, then create. There is no fixed Information/Warning ban. Manual createJsm also invokes JsmCreationService directly.                                                                   | Mapping availability must not become admission. Preserve the existing eligibility checks; a common service boundary must enforce classification for all create paths, not only UI/worker. An unconditional low-severity ban would be a separate business-rule change. |
| Read APIs                     | Incident/operation frontend parsers and embedded backend projection validate the three legacy values. A selected SLA exposes its source severity; manual-triage incidents lack severity in the incident snapshot/public DTO.                                               | Add a reviewed classification projection/format; obtain original problem evidence where necessary, or show unavailable. Do not invent a value for missing legacy data.                                                                                                |
| Operator interfaces           | NOC, incident detail and embedded context render snapshot.priority; incident policy/JSM forms and policy summaries expose P labels. Generic Inventory renders persisted field names and raw field JSON, including p1_* fields. Operations decoder retains legacy priority. | Replace labels/previews through explicit presentation helpers. Use descriptive severity, separate SLA target durations/contract labels, lifecycle and Jira priority. Keep compatibility keys out of default operator text, not out of persisted records.              |
| Filters and sorting           | NOC filters are stage/SLA/text on the loaded page; backend pages by ID. SLA selection tie-breaks by legacy priority after earliest deadline. There is no existing global severity filter.                                                                                  | Keep contractual tie-break/cursors unchanged. Any new severity filter/sort is explicitly current-page-only, uses numeric severity and stable identity, and never sorts by Jira IDs. Global filtering is not added implicitly.                                         |
| Themes                        | Both static/app/src/main.tsx and static/issue-context/src/main.tsx already enable Forge themes; both share styles.css.                                                                                                                                                     | No missing-bootstrap fix is needed. Add one safe severity metadata/style layer and test both resource builds/themes; installed-theme acceptance remains outstanding.                                                                                                  |
| Tests/fixtures                | Legacy tier fixtures intentionally have different mappings. Existing tenant/receipt/persistence/UI/context/creation tests assume the v1 contracts.                                                                                                                         | Retain v1 compatibility coverage and add v2 cases later. Do not make every fixture5→P1 or change source4 to5 to retain a Jira Highest expectation.                                                                                                                    |
| Documentation                 | Requirements, SLA architecture/ADR, integration contracts, demonstration and hosted proposal use P terminology. Prior P1→Highest/P2→High/P3→Medium proposal is rejected/superseded.                                                                                        | Record the amendment and compatibility boundaries; preserve dated history. Runtime remains unchanged until implementation review/validation.                                                                                                                          |

## Smallest compatible implementation proposal — not executed

### A. Presentation and compatibility layer

Introduce one pure, safe-to-bundle dictionary for codes0–5, labels and colour roles, with no Forge imports or native Jira IDs. Keep existing source strings, legacy policy target keys and database names. Replace incident/NOC/context/operational labels and forms through that helper; show legacy SLA targets by contractual duration/warning or neutral target labels, never falsely as Disaster/High/Average. Handle raw Inventory field previews as well as explicit JSX labels.

Show source severity, effective severity, SLA status and lifecycle in separate labelled regions. Severity Warning and SLA warning are different facts. Missing/unrecognised source severity is unavailable, not code0. A legacy record without separately recorded effective classification must not be presented as historically recalculated. Native Jira priority is actual native state only when retrieved; a newly configured mapping is not proof of an existing issue's priority.

Manual-triage DTOs need original problem severity from the same installation/tenant/source/problem evidence. Prefer a bounded batch for the loaded page, not per-row N+1 queries or latest evidence. If evidence is absent/ambiguous, return an explicit unavailable reason. This read projection is an API/query-budget change requiring review, even though it performs no writes.

### B. Explicit effective classification and integration boundary

Recommended rule for review: **new incident effective severity initially equals its validated original source severity**, with an explicit source-identity rule/provenance; impact continues to select SLA timing as today. No automatic escalation/de-escalation is added. Owner confirmation is needed because no six-level effective-classification algorithm currently exists. A different impact-based rule needs a complete reviewed decision table rather than a conversion from three legacy tiers.

For new incidents only, propose an additive versioned classification envelope in snapshot JSON carrying source provenance/raw canonical code, effective code and rule version. Legacy snapshots remain untouched and readable, with source-backed display and effective classification marked not separately recorded. This is a document-format change, not physical DDL. Do not overload Incident.version (a record/CAS revision) as the format discriminator. If the owner prefers a derived-only compatibility view, it must be explicitly labelled derived rather than a stored historical decision; that alternative does not authorise retroactive recalculation.

Propose JsmConfiguration formatVersion2 with a five-entry severity-to-Jira-priority map, separate from optimistic configuration.version and from SLA targets. Code0 has no Jira priority mapping and returns classification-required without erasing any selected SLA/deadline. Preserve v1 decoding for old configurations/intents; do not manufacture five IDs from the existing three slots or silently downgrade a v2 configuration. Add original/effective severity to the trusted JsmIncident projection and resolve native priority only at the integration boundary.

The mapping must not populate SLA policy/admission maps automatically. With no eligible selected policy, Information/Warning still creates no native request. Existing explicit policy/unknown-impact eligibility is preserved, not replaced with an unreviewed universal threshold. If the owner's intent is to prohibit every automatic Information/Warning create even when an existing policy explicitly admits it, that is an additional admission decision to confirm before coding.

Enforce the classification check in the common JSM creation boundary so manual create, worker processing and bounded recovery cannot bypass it. Review a versioned classification-required/readiness result for clients; do not rewrite the incident's SLA/state just to reuse an error label. No new manual classification workflow is silently introduced by this audit.

### C. Historical intent cutover

New mapping/text applies only to new v2 creation intents under an explicitly reviewed configuration cutover. Linked issues remain linked with their original stored request/priority; do not patch Jira priorities or send update notifications. Ambiguous/sending legacy intents reconcile only their original marker/target; no new POST because the map changed. Legacy prepared/retry-wait intents require an explicit continuation disposition, not in-place request/config edits or regeneration.

Current create() constructs a request before ensure() retrieves an existing intent. Changing that builder alone could block old-intent reconciliation or produce incompatible candidates. Plan a tenant-bound read of an existing intent before constructing a v2 candidate, while retaining atomic ensure/unique constraints for races and treating the returned winner as authoritative. This is an internal port/adapter change with no new SQL index required. Older intent snapshots remain understood; no duplicate intent is created to escape the old mapping.

### D. API/schema change declaration before implementation

| Surface                              | Proposed change                                                                                            | Historical migration                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Monitoring webhook v1                | None; string0–5 and duplicate fingerprint unchanged                                                        | None                                                                                     |
| Physical SQL v001–v005               | None expected; existing JSON/text columns suffice, subject to size/validator checks                        | No DDL, destructive update or backfill proposed                                          |
| Incident snapshot JSON               | New format/classification only for newly created incidents; dual-read legacy                               | No rewriting existing snapshots/deadlines                                                |
| Incident/operation/context read DTOs | Add/version classification metadata, unavailable/provenance states; update strict consumers                | Old clients/records remain explicitly supported or version-gated                         |
| JSM configuration JSON/API           | formatVersion2 plus five severity mappings; retain CAS revision separately                                 | New explicit admin configuration; no automatic conversion                                |
| JSM incident port/create results     | Carry trusted source/effective severity; reviewed classification-required state and existing-intent lookup | Preserve old request/marker/config/receipt snapshots                                     |
| Source code/dependencies/scopes      | No added dependency, manifest scope or external service is planned                                         | Any changed runtime gets fresh exact-artifact validation/publication/deployment approval |

## Colour and accessibility plan

Use the six default colour families consistently in Light House-owned global and embedded interfaces, with visible severity text and accessible names; never colour alone. Keep SLA/lifecycle styles and legends separate. Use existing Forge theme support and neutral surface/text/border tokens around severity styling, with contrast-tested foregrounds on filled badges. Do not assume dark-theme text tokens are readable on a fixed bright severity fill.

Calculated WCAG relative-luminance contrast on the exact defaults: black text ranges5.87–13.66:1; white ranges1.54–3.58:1. Therefore white normal-sized text fails4.5:1 on all six default fills. These calculations are not installed-theme/browser acceptance. Validate normal text, focus/meaningful borders, forced colours, light/dark theme, and separate accessible labels in both frontend resources. Native Jira priority icon/notification styling is outside the module's styling authority.

Forge MCP and [official theming guidance](https://developer.atlassian.com/platform/forge/design-tokens-and-theming/) checked; ADS token lookup did not complete and was stopped, so no new ADS token/component metadata is claimed verified. Existing token names/theme enablement were inspected locally. [W3C text contrast](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) and [non-colour information](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html) reviewed2026-11-28.

## Validation evidence and future regression gates

Existing targeted tests executed with Vitest: **205 passed across16 files**. Included incident core/evidence binding, orchestration, JSM creation/gateway/context, incident/NOC/context UI, monitoring boundary/intake and incident/JSM/context/operation storage plus11-case POC orchestration. These are current SQLite/mocked-SDK/UI regressions, not a new implementation result or hosted Jira evidence. Full576/52 baseline at ebbac9b is accepted historical evidence; no full canonical rerun or new diagnostic tests in this audit.

Future implementation gates: all six labels/unknown values; raw severity/fingerprint preservation; High mapping to either P1 or P2 SLA targets while new native priority remains High; unknown-impact target without invented severity escalation; no mapping-only Information/Warning admission; classification0 with preserved SLA but no native POST; unchanged historical snapshot/policy/receipt bytes; v1/v2 decoding and strict format/CAS separation; legacy linked/prepared/ambiguous/race cutover; tenant/readgrant/manual-create denial paths; batched reads/page-local sorting; new request descriptions without old-intent rewrites; contrast and separate semantics in both UIs. Run canonical validate/builds/coverage and new exact-head CI after actual runtime work; do not weaken existing fixture assertions.

## Decisions needed before complete implementation

1. Confirm the proposed new-incident source-identity effective-severity rule (no impact escalation) or supply the intended reviewed business rule. Vocabulary and source preservation are already owner-directed.
2. Review the additive incident/DTO/JSM format-version changes and legacy intent cutover. Recommended default is no historical rewrite, reconciliation-only for uncertain old writes, and explicit review of unlinked legacy intents.
3. Keep current explicit policy-based low-severity admission unless the owner explicitly wants a stricter categorical ban. Jira mapping alone must never grant admission. No new threshold is assumed here.

All hosted mutation/resource/major-version/consent/release restrictions remain, LH-014 OPEN, PR #3 draft/unmerged, native closure disabled, resource diagnostic frozen. No publication or deployment authority inferred.

## Direct-match inventory at the audited checkpoint

The bounded case-insensitive scan found49 tracked files:9 src,3 static,20 tests and17 docs. This includes lowercase physical columns and priorityIds, not just uppercase labels. Indirect consumers such as NocBoard, IssueContext, Inventory, Operations, incident/orchestration services, trusted runtime projections and both entrypoints were traced separately in the matrix above. No matches occurred in scripts or README in this scan.

### Source

- `src/application/inventory/fixtures.ts`
- `src/application/jsm-context/service.ts`
- `src/application/jsm/contracts.ts`
- `src/application/jsm/validation.ts`
- `src/domain/incidents/model.ts`
- `src/domain/incidents/sla.ts`
- `src/domain/inventory/model.ts`
- `src/infrastructure/sql/jsm-repository.ts`
- `src/infrastructure/sql/migrations.v001.json`

### Frontend contracts/forms

- `static/app/src/Incidents.tsx`
- `static/app/src/incident-contract.ts`
- `static/app/src/operations-contract.ts`

### Tests and fixtures

- `tests/integration/incident-storage.test.ts`
- `tests/integration/inventory-service.test.ts`
- `tests/integration/jsm-context-storage.test.ts`
- `tests/integration/jsm-storage.test.ts`
- `tests/integration/operations-storage.test.ts`
- `tests/integration/poc-orchestration.test.ts`
- `tests/unit/incidents-core.test.ts`
- `tests/unit/incidents-runtime.test.ts`
- `tests/unit/incidents-ui.test.tsx`
- `tests/unit/inventory-domain.test.ts`
- `tests/unit/issue-context-ui.test.tsx`
- `tests/unit/jsm-context.test.ts`
- `tests/unit/jsm-creation.test.ts`
- `tests/unit/jsm-gateway.test.ts`
- `tests/unit/noc-board.test.tsx`
- `tests/unit/operations-authority.test.ts`
- `tests/unit/operations-runtime.test.ts`
- `tests/unit/operations-service.test.ts`
- `tests/unit/operations-ui.test.tsx`
- `tests/unit/orchestration.test.ts`

### Documentation and prior proposals

- `docs/adr/ADR-0009-sla-ownership-and-native-jsm-interoperability.md`
- `docs/architecture/data-model.md`
- `docs/architecture/event-lifecycle.md`
- `docs/architecture/sla-engine.md`
- `docs/hackathon/demonstration-scenario.md`
- `docs/integrations/jsm-programme-contract.md`
- `docs/operations/sprint-1-live-acceptance.md`
- `docs/operations/sprint-5-hosted-authorisation-bundle.md`
- `docs/operations/synthetic-jsm-project-proposal.md`
- `docs/project/architecture-gap-analysis.md`
- `docs/project/audit.md`
- `docs/project/autonomous-execution-state.md`
- `docs/project/dependency-security-assessment.md`
- `docs/project/requirements.md`
- `docs/project/roadmap.md`
- `docs/project/sprint-1-execution-report.md`
- `docs/project/tracking.md`

## Approved implementation follow-through — 2026-11-28

The owner subsequently approved both design decisions and local implementation from d00cf232. The proposal/not-executed language above remains the original audit record; current implementation and limitations are recorded in [severity-implementation.md](severity-implementation.md). No runtime implementation was retroactively attributed to the original audit checkpoint.
