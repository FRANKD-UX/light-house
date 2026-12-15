import {
  descendingSeverities,
  severities,
} from '../../../src/domain/incidents/classification';
import type { IncidentOverview } from './incident-contract';
import { incidentRows, slaLabels, slaTone, stageLabels } from './NocBoard';
import { displayedSeverity } from './Severity';
import type { ReactNode } from 'react';

export function Overview({
  data,
  now,
  onOpen,
  monitoring,
}: {
  data: IncidentOverview;
  now: string;
  onOpen: (id: string) => void;
  monitoring?: ReactNode;
}) {
  const rows = incidentRows(
    data.incidents,
    data.operations,
    data.operationsReady,
    now,
  );
  const warning = rows.filter(({ sla }) => sla === 'warning');
  const breached = rows.filter(({ sla }) => sla === 'breached');
  const confirmed = new Set(
    data.incidents.flatMap(({ impact }) => impact.affectedCustomerIds),
  );
  const potential = new Set(
    data.incidents.flatMap(
      ({ impact }) => impact.potentiallyAffectedCustomerIds,
    ),
  );
  const unknownImpact = rows.filter(
    ({ incident }) => incident.impact.confidence === 'unknown',
  ).length;
  const unverified = rows.filter(
    ({ sla }) => sla === 'operational-unverified' || sla === 'time-unverified',
  ).length;
  const severity = rows.map(({ incident }) => {
    const classification = displayedSeverity(incident);
    return classification.effective ?? classification.source;
  });
  const distribution = [...descendingSeverities, null]
    .map((code) => ({
      label: code === null ? 'Unavailable' : severities[code].label,
      count: severity.filter((value) => value === code).length,
      tone: code === '5' ? 'danger' : code === '4' ? 'warning' : 'neutral',
    }))
    .filter(({ count }) => count > 0);
  const stages = Object.entries(stageLabels)
    .map(([stage, label]) => ({
      label,
      count: rows.filter((row) => row.stage === stage).length,
    }))
    .filter(({ count }) => count > 0);
  const uninitialised = rows.filter(
    ({ stage }) => stage === 'not-initialised',
  ).length;
  const stageSummary = [
    ...stages.map(({ label, count }) => `${count} ${label.toLowerCase()}`),
    ...(uninitialised ? [`${uninitialised} not initialised`] : []),
  ].join(' · ');
  const attention = [...breached, ...warning];
  return (
    <div className="overview-content">
      <div className="metrics">
        <section className="panel metric">
          <h2>Incidents on page</h2>
          <strong>{rows.length}</strong>
          <p>
            {data.operationsReady
              ? stageSummary || 'No incidents on this page.'
              : 'Operational stages are unverified.'}
          </p>
        </section>
        <section className="panel metric">
          <h2>SLA warning or breach</h2>
          <strong>
            {rows.length > 0 && unverified === rows.length
              ? '—'
              : warning.length + breached.length}
          </strong>
          <p>
            <span className="lozenge warning">{warning.length} warning</span>{' '}
            <span className="lozenge danger">{breached.length} breached</span>
          </p>
          {unverified > 0 && (
            <p>{unverified} unverified · counts include verified states only</p>
          )}
        </section>
        <section className="panel metric">
          <h2>Confirmed customers</h2>
          <strong>{confirmed.size}</strong>
          <p>Distinct on this page · {potential.size} potentially affected</p>
          {unknownImpact > 0 && (
            <p>{unknownImpact} incidents with unknown impact</p>
          )}
        </section>
      </div>
      <section className="panel severity-distribution">
        <h2>Incident severity</h2>
        <p className="muted">
          Effective severity, or source severity for legacy incidents.
        </p>
        {distribution.length ? (
          <ul className="severity-bars">
            {distribution.map(({ label, count, tone }) => (
              <li key={label}>
                <span>{label}</span>
                <progress
                  className={tone}
                  aria-label={label}
                  value={count}
                  max={rows.length}
                />
                <strong aria-hidden="true">{count}</strong>
              </li>
            ))}
          </ul>
        ) : (
          <p>No incidents on this page.</p>
        )}
      </section>
      {monitoring}
      <section className="panel attention-panel">
        <h2>Needs attention on this page</h2>
        {attention.length ? (
          attention.map(({ incident, sla }) => (
            <div className="attention" key={incident.id}>
              <button
                className="text-button"
                onClick={() => onOpen(incident.id)}
              >
                Monitoring alert · {incident.problemEventId}
              </button>
              <span className={`lozenge ${slaTone(sla)}`}>
                SLA {slaLabels[sla].toLowerCase()}
              </span>
            </div>
          ))
        ) : (
          <p>No verified SLA warnings or breaches on this page.</p>
        )}
      </section>
    </div>
  );
}
