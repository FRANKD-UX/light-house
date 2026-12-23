# Light House

> Documentation proposal — 23 December 2026. Prepared after the Codegeist submission deadline. This file is not part of the submitted entry and must not replace judge-facing materials without the organisers' permission. Dates and environment distinctions below are intentional.

**Network incident orchestration for internet service providers, built on Atlassian Forge and Jira Cloud.**

Light House connects authenticated monitoring events to operational incidents, network and customer impact, and SLA deadlines. It helps network operations teams understand what an alert means, rather than requiring operators to reconstruct context across disconnected systems.

[Codegeist project](https://devpost.com/software/light-house-92w7se) · [Submitted demonstration video](https://youtu.be/9fOAIkmt0M8) · [Privacy notice](https://gist.github.com/FRANKD-UX/c0bf315a1369d21a26308a8feba2629b)

## Release status and evidence

| Environment | Version | Status |
| --- | --- | --- |
| Development evaluation | 7.0.0 | Hosted synthetic end-to-end workflow verified on 22 December 2026 |
| Previous production | 2.1.0 | Existing installation retained; no forced upgrade |
| Production evaluation runtime | 3.0.0 | Deployed on 23 December 2026; official installer unchanged and opens with the expected two permissions |

**Qualification boundary:** a fresh production installation and production event smoke test remain outstanding. The demonstrated end-to-end event outcomes below are from DEVELOPMENT 7.0.0, not from production 3.0.0. The public default branch was independently observed to contain the older foundation documentation; it has not been established that the default branch reproduces the deployed evaluation bundle. Do not treat this document as evidence of source parity.

## Core workflow

1. Authenticate and validate a synthetic monitoring event at intake.
2. Deduplicate repeated deliveries while retaining a receipt and processing status.
3. Correlate the alert to mapped network resources and create an incident with confirmed customer and service impact.
4. Calculate and pin the SLA warning and deadline to the original event occurrence; duplicates do not restart the clock.
5. Display the incident and supporting operational context in Jira, using live Jira project permissions for evaluation access.

The synthetic Lantern Fibre scenario is intended for evaluation without real subscriber or incident data. The following diagram describes the hosted evaluation flow, not all planned integrations.

```mermaid
flowchart LR
    A[Monitoring sender] --> B[Authenticated event intake]
    B --> C[Validation and deduplication]
    C --> D[Durable receipt / asynchronous processing]
    D --> E[Resource correlation and impact]
    E --> F[Incident and pinned SLA]
    F --> G[Jira-hosted React workspace]
    H[(Forge SQL / app storage)] --- D
    H --- F
    I[Live Jira project permissions] --> G
```

## Hosted evaluation results

The controlled DEVELOPMENT 7.0.0 synthetic batch reported:

| Check | Observed result |
| --- | --- |
| Accepted requests | 4 HTTP 202 responses |
| Invalid requests | 3 HTTP 400 responses |
| Unauthenticated requests | 2 HTTP 401 responses |
| Conflict handling | 1 HTTP 409 response |
| Receipt | Exactly 1 Ready receipt, 3 duplicates |
| Incident | Exactly 1 matching incident |
| Impact | 1 confirmed customer, 1 affected service |
| SLA | Warning at original occurrence +60 minutes; deadline at +120 minutes |

Inspection of the evaluation schema confirmed the evaluation binding, monitoring and incident tables and reported the absence of legacy membership, assignee and operations tables. The evaluation flow avoids persisting Jira account IDs or copied membership lists. Live authorization-denial qualification and legacy privacy lifecycle remediation remain separate outstanding work.

## Technology and architecture

- Atlassian Forge: Jira-hosted app, resolvers, web triggers and asynchronous queues.
- React and TypeScript: custom Jira workspace user interface.
- Forge SQL and app storage: durable receipt, incident and evaluation configuration data.
- Jira Cloud: live project permission authority.
- Synthetic Zabbix-style monitoring events: controlled demonstration inputs.

Production 3.0.0 uses the Forge scopes `read:jira-work` and `storage:app`. No additional scopes were observed in the production installer. Where functionality is not evidenced by the evaluation, it is not claimed as complete. Full external monitoring integrations, JSM incident creation, departmental handoffs and restoration validation should be assessed separately before describing them as implemented.

## Installation and evaluation

Use the official Forge installation link supplied through Codegeist or the owner's distribution console. The existing distribution URL was independently checked before and after the production promotion and matched exactly. It is intentionally not reproduced here.

- Fresh installation on an eligible, isolated Jira Cloud test site is required for the production smoke test.
- Accept only the expected Jira issue-read and app-storage permissions.
- Open Light House in Jira and bind the evaluation setup to an authorised synthetic test project.
- Use the fresh installation's sender configuration privately. Never publish the signing secret, webhook URL or raw credential-bearing payloads.
- Send a controlled synthetic event and reconcile the receipt, incident, impact counts and original-occurrence SLA timestamps.
- Do not uninstall or upgrade existing installations merely to run evaluation.

The exact judge installer submitted to Devpost was not retrievable verbatim after the deadline. The currently configured installer was observed unchanged across production deployment; this is not a claim of an independent byte-for-byte comparison against the historic Devpost form.

## Source and local development

The public repository's default branch is `main`. The verified release candidate was prepared separately from the local submission checkout. Before rebuilding or deploying, confirm which commit and bundle correspond to the intended release. Do not register a duplicate Forge app or alter the existing distribution configuration.

The older public foundation README documents Node 22.23.4, npm 10.9.9 and Forge CLI 16.0.0. For that source snapshot, the documented commands are:

```sh
nvm use
npm ci
npm run validate
```

These commands have not been independently rerun against production 3.0.0 by the author of this documentation proposal. Source and build instructions should be corroborated with the verified release checkout before publication.

## Security, privacy and limitations

- Use synthetic monitoring and customer data for demonstration.
- The app-wide personal-data declaration is Yes; consult the published privacy notice for scope and handling.
- Earlier installations have separate unresolved privacy lifecycle obligations; do not present the evaluation's restricted data model as remediation of historical records.
- Access is governed by live Jira project permissions in the evaluation; non-member denial testing is still outstanding.
- No production smoke event has been sent as of this proposal.
- Do not expose credentials, real customer data, private tenant identifiers or sensitive logs in public issues, screenshots or documentation.
- The existing repository's licence decision is pending; source visibility alone does not grant an open-source licence.

## Roadmap

- Complete fresh production installer and smoke qualification.
- Resolve legacy privacy lifecycle obligations.
- Extend and qualify additional monitoring adapters and operational workflows.
- Validate restoration, additional live authorisation denial paths and production operational support before commercial use.

## Publication checklist

- Obtain organisers' permission for any intended correction to the submitted repository while judging is pending.
- Confirm the exact reviewed source commit and build instructions before describing the public default branch as the deployed implementation.
- Replace the outdated foundation README only in the authorised publication context.
- Keep the submitted Devpost entry, demo video and installer URLs unchanged.
- Keep the DEVELOPMENT and PRODUCTION evidence separate; disclose unverified functionality rather than claiming completion.
