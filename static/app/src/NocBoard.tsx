import { SeverityBadge, SeverityLegend, displayedSeverity } from './Severity';
import {
  descendingSeverities,
  severities,
} from '../../../src/domain/incidents/classification';
import { useEffect, useState } from 'react';
import { slaStatus } from '../../../src/domain/incidents/sla';
import type {
  PublicIncident,
  PublicOperationSummary,
} from './incident-contract';
export function useNocClock(): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    const timer = globalThis.setInterval(
      () => setNow(new Date().toISOString()),
      30_000,
    );
    return () => globalThis.clearInterval(timer);
  }, []);
  return now;
}
export type DisplaySla =
  | 'on-track'
  | 'warning'
  | 'breached'
  | 'blocked'
  | 'time-unverified'
  | 'operational-unverified';
export function incidentSlaStatus(
  incident: PublicIncident,
  operation: PublicOperationSummary | undefined,
  now: string,
): DisplaySla {
  if (incident.sla.kind !== 'selected') return 'blocked';
  if (
    now < incident.sla.snapshot.startedAt ||
    (operation?.resolvedAt &&
      (operation.resolvedAt > now ||
        operation.resolvedAt < incident.sla.snapshot.startedAt))
  )
    return 'time-unverified';
  return slaStatus(incident.sla.snapshot, now, operation?.resolvedAt ?? null);
}
export const stageLabels = {
  new: 'Awaiting acknowledgement',
  acknowledged: 'Acknowledged',
  triage: 'NOC triage',
  in_progress: 'In progress',
  restoration_validation: 'Restoration validation',
  resolved: 'Resolved',
  closed: 'Closed',
};
export const slaLabels: Record<DisplaySla, string> = {
  'on-track': 'On track',
  warning: 'Warning',
  breached: 'Breached',
  blocked: 'Manual triage',
  'time-unverified': 'Time unverified',
  'operational-unverified': 'Operational SLA unverified',
};
export function slaTone(status: DisplaySla) {
  return status === 'breached'
    ? 'danger'
    : status === 'warning'
      ? 'warning'
      : status === 'on-track'
        ? 'success'
        : 'neutral';
}
export function incidentRows(
  incidents: readonly PublicIncident[],
  operations: readonly PublicOperationSummary[],
  operationsReady: boolean,
  now: string,
) {
  const summaries = new Map(
    operationsReady ? operations.map((op) => [op.incidentId, op]) : [],
  );
  return incidents.map((incident) => {
    const operation = summaries.get(incident.id);
    return {
      incident,
      operation,
      stage:
        operation?.state ??
        (operationsReady ? 'not-initialised' : 'unverified'),
      sla:
        !operationsReady && incident.sla.kind === 'selected'
          ? ('operational-unverified' as const)
          : incidentSlaStatus(incident, operation, now),
    };
  });
}
export function utcLabel(value: string): string {
  return value.replace('T', ' ').replace('Z', ' UTC');
}
export function NocBoard({
  incidents,
  operations,
  operationsReady,
  selectedId,
  onSelect,
  now,
  busy = false,
}: {
  incidents: readonly PublicIncident[];
  operations: readonly PublicOperationSummary[];
  operationsReady: boolean;
  selectedId: string;
  onSelect: (id: string) => void;
  now: string;
  busy?: boolean;
}) {
  const [stage, setStage] = useState('all'),
    [slaFilter, setSlaFilter] = useState('all'),
    [query, setQuery] = useState(''),
    [severityFilter, setSeverityFilter] = useState('all'),
    [sort, setSort] = useState('id');
  const rows = incidentRows(incidents, operations, operationsReady, now);
  const visible = rows.filter(
    (row) =>
      (severityFilter === 'all' ||
        (displayedSeverity(row.incident).effective ??
          displayedSeverity(row.incident).source ??
          'unavailable') === severityFilter) &&
      (stage === 'all' || row.stage === stage) &&
      (slaFilter === 'all' || row.sla === slaFilter) &&
      (!query ||
        `${row.incident.id} ${row.incident.problemEventId}`
          .toLowerCase()
          .includes(query.trim().toLowerCase())),
  );
  if (sort === 'severity')
    visible.sort((a, b) => {
      const av = displayedSeverity(a.incident),
        bv = displayedSeverity(b.incident);
      return (
        Number(bv.effective ?? bv.source ?? -1) -
          Number(av.effective ?? av.source ?? -1) ||
        a.incident.id.localeCompare(b.incident.id)
      );
    });
  const confirmed = new Set(
      incidents.flatMap((i) => i.impact.affectedCustomerIds),
    ),
    potential = new Set(
      incidents.flatMap((i) => i.impact.potentiallyAffectedCustomerIds),
    );
  const count = (status: DisplaySla) =>
    rows.filter((row) => row.sla === status).length;
  return (
    <section aria-labelledby="noc-board-heading">
      <h3 id="noc-board-heading" tabIndex={-1}>
        NOC incident board
      </h3>
      <p>
        Filters apply to this page. SLA status updates locally every 30 seconds.
      </p>
      <details>
        <summary>Current page totals and SLA verification</summary>
        <dl aria-label="Current page totals">
          <dt>Incidents on this loaded page</dt>
          <dd>{incidents.length}</dd>
          <dt>Distinct confirmed customers on this page</dt>
          <dd>{confirmed.size}</dd>
          <dt>
            Potentially affected customers on this page (includes confirmed)
          </dt>
          <dd>{potential.size}</dd>
          <dt>Unknown impact incidents on this page</dt>
          <dd>
            {incidents.filter((i) => i.impact.confidence === 'unknown').length}
          </dd>
          <dt>SLA on track / warning / breached on this page</dt>
          <dd>
            {count('on-track')} / {count('warning')} / {count('breached')}
          </dd>
          <dt>
            SLA blocked / local time unverified / operational state unverified
            on this page
          </dt>
          <dd>
            {count('blocked')} / {count('time-unverified')} /{' '}
            {count('operational-unverified')}
          </dd>
        </dl>
      </details>
      {!operationsReady && (
        <p>
          Operational state is not verified for this page. Creation snapshots do
          not establish current ownership or stage.
        </p>
      )}
      <SeverityLegend />
      <fieldset disabled={busy} className="filters">
        <legend>Filter this page</legend>
        <label>
          Search this page
          <input
            type="search"
            aria-label="Search this page by incident or source problem ID"
            placeholder="Incident or source event ID"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={80}
          />
        </label>
        <label>
          Severity
          <select
            aria-label="Severity filter (original source for legacy incidents)"
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
          >
            <option value="all">All severities</option>
            {descendingSeverities.map((code) => (
              <option key={code} value={code}>
                {severities[code].label}
              </option>
            ))}
            <option value="unavailable">Unavailable</option>
          </select>
        </label>
        <label>
          Stage
          <select
            aria-label="Operational stage filter"
            value={stage}
            onChange={(e) => setStage(e.target.value)}
          >
            <option value="all">All returned stages</option>
            {Object.entries(stageLabels).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
            <option value="not-initialised">Not initialised</option>
            <option value="unverified">Operational state unverified</option>
          </select>
        </label>
        <label>
          SLA
          <select
            aria-label="SLA filter"
            value={slaFilter}
            onChange={(e) => setSlaFilter(e.target.value)}
          >
            <option value="all">All SLA states</option>
            {(
              [
                'on-track',
                'warning',
                'breached',
                'blocked',
                'time-unverified',
                'operational-unverified',
              ] as const
            ).map((status) => (
              <option key={status} value={status}>
                {slaLabels[status]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Sort
          <select
            aria-label="Sort this page"
            value={sort}
            onChange={(e) => setSort(e.target.value)}
          >
            <option value="id">Incident ID</option>
            <option value="severity">Severity descending</option>
          </select>
        </label>
      </fieldset>
      <p role="status" aria-label="Board filtered count">
        Showing {visible.length} of {incidents.length} incidents on this loaded
        page.
      </p>
      {incidents.length === 0 ? (
        <p>No incidents returned for this page.</p>
      ) : visible.length === 0 ? (
        <p>
          No incidents match these local filters. Other pages have not been
          searched.
        </p>
      ) : (
        <div
          className="table-wrap"
          role="region"
          aria-label="Scrollable incident queue"
          tabIndex={0}
        >
          <table
            className="incident-table"
            aria-label="Current page incident board"
          >
            <caption>Current incident page · {utcLabel(now)}</caption>
            <thead>
              <tr>
                <th scope="col">Incident</th>
                <th scope="col">Severity</th>
                <th scope="col">Stage</th>
                <th scope="col">Ownership</th>
                <th scope="col">Impact</th>
                <th scope="col">SLA</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ incident, operation, sla }) => (
                <tr key={incident.id}>
                  <th scope="row">
                    <button
                      id={'incident-select-' + incident.id}
                      disabled={busy}
                      className="text-button"
                      aria-label={`Monitoring alert · ${incident.problemEventId}`}
                      aria-expanded={selectedId === incident.id}
                      aria-controls="incident-workspace"
                      onClick={() => onSelect(incident.id)}
                    >
                      Monitoring alert
                    </button>
                    <small>{incident.problemEventId}</small>
                  </th>
                  <td>
                    <SeverityBadge
                      code={
                        displayedSeverity(incident).effective ??
                        displayedSeverity(incident).source
                      }
                    />
                    {displayedSeverity(incident).provenance !== 'recorded' && (
                      <small>Effective severity not recorded</small>
                    )}
                  </td>
                  <td>
                    {operation ? (
                      <strong className="lozenge info">
                        {stageLabels[operation.state]}
                      </strong>
                    ) : (
                      <span>
                        {operationsReady
                          ? 'Not initialised'
                          : 'Operational state not verified'}
                      </span>
                    )}
                  </td>
                  <td>
                    {operation ? (
                      <>
                        <span title={operation.ownerTeamId}>
                          Team {operation.ownerTeamId.slice(0, 8)}…
                        </span>
                        <small>
                          Engineer{' '}
                          {operation.ownerAssigneeId
                            ? `${operation.ownerAssigneeId.slice(0, 8)}…`
                            : 'Awaiting acknowledgement'}
                        </small>
                        {operation.pendingHandoff && (
                          <small>Handoff pending; ownership retained.</small>
                        )}
                        {operation.pendingReturn && (
                          <small>
                            Return pending; department retains ownership.
                          </small>
                        )}
                        {operation.pendingMaterialisation && (
                          <small>
                            Saved command projections require reconciliation.
                          </small>
                        )}
                      </>
                    ) : (
                      <span>Not returned</span>
                    )}
                  </td>
                  <td>
                    {incident.impact.confidence === 'unknown' && (
                      <small>Impact unknown</small>
                    )}
                    <span>
                      {incident.impact.affectedServiceIds.length} affected
                      services
                    </span>
                    <small>
                      {incident.impact.affectedCustomerIds.length} confirmed
                      customers
                    </small>
                  </td>
                  <td>
                    {incident.sla.kind === 'selected' ? (
                      <>
                        <strong className={`lozenge ${slaTone(sla)}`}>
                          {slaLabels[sla]}
                        </strong>
                        <small>
                          <time dateTime={incident.sla.snapshot.deadlineAt}>
                            {utcLabel(incident.sla.snapshot.deadlineAt)}
                          </time>
                        </small>
                        {operation?.resolvedAt ? (
                          <small>
                            Clock evaluated at confirmed resolution{' '}
                            {operation.resolvedAt}.
                          </small>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <strong className="lozenge neutral">
                          Manual triage
                        </strong>
                        <small>Manual triage: {incident.sla.reason}</small>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
