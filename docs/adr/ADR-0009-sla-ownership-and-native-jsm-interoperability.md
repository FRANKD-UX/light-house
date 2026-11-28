# ADR-0009: SLA ownership and native JSM interoperability

Date: 2026-11-24

Status: Proposed — 24/7 assumption explicitly requires owner review

## Context

ISPs need configurable P1/P2/P3 deadlines while JSM owns calendars and native metrics.

## Decision

App uses UTC 24/7 elapsed time from validated problem occurrence, versioned effective policies, warning offsets and historical snapshots. Native JSM SLA metrics are configured separately and reconciled, never assumed created by app fields.

## Rationale

Deterministic NOC deadlines and transparent divergence are preferable to hidden calendar assumptions.

## Consequences

Owner must approve clock model, unknown-impact policy, strictest impacted tier and reopen cycle behaviour. Warning sweeps are eventual and native notification behaviour needs configuration.

## Alternatives considered

Business-hours-only clocks deferred; silently treating app deadline as native SLA rejected.

## Verification requirements

Test UTC/effective-time boundaries, policy immutability, unknown impact and resolution/reopen cycles; compare real JSM metric and app snapshot.

## Official references

[Official documentation](https://support.atlassian.com/jira-service-management-cloud/docs/set-up-sla-goals/), reviewed 2026-11-24. Capability verification and limitations are consolidated in [assessment](../project/forge-capability-assessment.md); decisions above are Light House architecture choices, not claims of platform guarantees.

## Sprint 0.5 owner requirement — 2026-11-25

Overall incident SLA must continue across team changes, pending/rejected/accepted handoffs and NOC return/validation; preserve policy snapshots. Additional acknowledgement/department/acceptance/validation timers are optional designs outside the mandatory hackathon MVP. This accepted constraint does not approve the proposed 24/7/start/reopen defaults above. See ADR-0015 and sla-engine.md.

## Owner severity terminology amendment — 2026-11-28

Accepted owner constraints: operator severity uses six Zabbix-aligned descriptions, source severity is preserved separately from effective severity/native Jira priority/contractual SLA, and historical policy versions/times/receipts/classifications remain unchanged. P1/P2/P3 persist only as legacy compatibility keys, not operator severity. This does not approve previously proposed clock/reopen defaults or an escalation algorithm.

Proposed implementation decisions, not yet accepted: source-identity effective severity for new incidents, additive versioned classification/DTO documents, formatVersion2 native mapping and explicit legacy-intent cutover. No reverse mapping from three policy targets is valid globally. See the [compatibility audit](../project/severity-compatibility-audit.md) for evidence and review gates; no migration or runtime change is executed by this ADR update.

## Approval and local implementation — 2026-11-28

Owner explicitly approved both pending severity design decisions after d00cf232: source-identity effective severity for new incidents, plus additive classification/read contracts and versioned JSM configuration/cutover. These approvals supersede the preceding paragraph's pending status. Implemented without physical DDL, backfill, historical reclassification or modifications to contractual SLA calculations. Legacy intent requests/markers/configuration are preserved through bounded continuation; new intents use recorded nonzero effective severity and explicit v2 native mapping. See [implementation](../project/severity-implementation.md). This decision does not approve a hosted write, new admission threshold, native closure, escalation, clock/reopen default or release.
