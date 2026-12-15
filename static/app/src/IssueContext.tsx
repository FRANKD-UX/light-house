import { IncidentSeverity, SeverityLegend } from './Severity';
import { useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import {
  BackendFailure,
  inventoryResponse,
  invocationFailure,
} from './invocation-error';
import { object, uuid } from '../../../src/domain/inventory/model';
import { issueContextResult } from './issue-context-contract';
import {
  incidentSlaStatus,
  slaLabels,
  slaTone,
  stageLabels,
  useNocClock,
  utcLabel,
} from './NocBoard';
import type { JsmContextResult } from '../../../src/application/jsm-context/contracts';
export function IssueContext() {
  const [result, setResult] = useState<JsmContextResult>(),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('Linked incident not loaded.');
  const lock = useRef(false),
    now = useNocClock();
  async function load() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setResult(undefined);
    setMessage('Loading linked incident…');
    try {
      const response: unknown = await invoke('embeddedIncident', {
        action: 'read',
      });
      try {
        const correlationId = uuid(object(response).correlationId);
        setResult(issueContextResult(inventoryResponse(response)));
        setMessage(
          `Linked incident read completed. Correlation ID: ${correlationId}.`,
        );
      } catch (error) {
        if (error instanceof BackendFailure) throw error;
        throw new Error('INVALID_RESPONSE', { cause: error });
      }
    } catch (error) {
      setMessage(
        error instanceof BackendFailure
          ? `Linked incident backend ${error.code}. Correlation ID: ${error.correlationId ?? 'unavailable'}.`
          : error instanceof Error && error.message === 'INVALID_RESPONSE'
            ? 'Linked incident response contract failed. No result accepted.'
            : invocationFailure(error),
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const current = result?.kind === 'available' ? result : undefined;
  const operation = current?.operations.summary;
  const sla =
    current &&
    (current.operations.readiness === 'ready'
      ? incidentSlaStatus(current.incident, operation ?? undefined, now)
      : 'operational-unverified');
  return (
    <main className="issue-panel">
      <div className="context-header">
        <p className="muted">Light House</p>
        <h1>Linked incident</h1>
      </div>
      <button disabled={busy} onClick={() => void load()}>
        Load linked incident
      </button>
      <p role="status" aria-live="polite" className="section-message">
        {message}
      </p>
      {result?.kind === 'unavailable' && (
        <p className="section-message">
          Linked incident unavailable: {result.reason}. Jira visibility and
          Light House tenant access are both required.
        </p>
      )}
      {current && (
        <article className="panel">
          <div className="context-heading">
            <div>
              <h2>Monitoring alert</h2>
              <p className="muted">
                Source event {current.incident.problemEventId}
              </p>
            </div>
            {operation && (
              <span className="lozenge info">
                {stageLabels[operation.state]}
              </span>
            )}
          </div>
          <IncidentSeverity incident={current.incident} />
          <SeverityLegend />
          <dl className="split-list">
            <div>
              <dt>Customer impact</dt>
              <dd>
                {current.incident.impact.affectedCustomerIds.length} confirmed
                {current.incident.impact.confidence === 'unknown'
                  ? ' · impact unknown'
                  : ''}
              </dd>
            </div>
            <div>
              <dt>Affected services</dt>
              <dd>{current.incident.impact.affectedServiceIds.length}</dd>
            </div>
            {sla && (
              <div>
                <dt>SLA</dt>
                <dd>
                  <span className={`lozenge ${slaTone(sla)}`}>
                    {slaLabels[sla]}
                  </span>
                  {current.incident.sla.kind === 'selected' && (
                    <small>
                      {utcLabel(current.incident.sla.snapshot.deadlineAt)}
                    </small>
                  )}
                </dd>
              </div>
            )}
          </dl>
          <details>
            <summary>Ownership and technical details</summary>
            <dl>
              <dt>Incident ID</dt>
              <dd>{current.incident.id}</dd>
              <dt>Creation snapshot</dt>
              <dd>{current.incident.state}</dd>
              <dt>Current operational stage</dt>
              <dd>
                {current.operations.summary?.state ??
                  (current.operations.readiness === 'ready'
                    ? 'Not initialised'
                    : 'Operational state not verified')}
              </dd>
              <dt>Accountable team / engineer</dt>
              <dd>
                {current.operations.summary
                  ? `${current.operations.summary.ownerTeamId} / ${current.operations.summary.ownerAssigneeId ?? 'Awaiting acknowledgement'}`
                  : 'Not returned'}
              </dd>
              <dt>Customer impact</dt>
              <dd>
                {current.incident.impact.confidence};{' '}
                {current.incident.impact.affectedCustomerIds.length} confirmed /{' '}
                {current.incident.impact.potentiallyAffectedCustomerIds.length}{' '}
                potentially affected (includes confirmed)
              </dd>
              <dt>Impact assessment</dt>
              <dd>{current.incident.impact.reason}</dd>
            </dl>
            {current.incident.sla.kind === 'selected' ? (
              <dl>
                <dt>Contractual deadline duration</dt>
                <dd>{current.incident.sla.snapshot.durationSeconds} seconds</dd>
                <dt>Warning UTC</dt>
                <dd>{current.incident.sla.snapshot.warningAt}</dd>
                <dt>Deadline UTC</dt>
                <dd>{current.incident.sla.snapshot.deadlineAt}</dd>
                <dt>Operational SLA at {now}</dt>
                <dd>
                  {current.operations.readiness === 'ready'
                    ? incidentSlaStatus(
                        current.incident,
                        current.operations.summary ?? undefined,
                        now,
                      )
                    : 'Operational SLA unverified'}
                </dd>
              </dl>
            ) : (
              <p>
                Manual triage: {current.incident.sla.reason}. Original outage
                time retained.
              </p>
            )}
          </details>
          {current.operations.summary?.pendingHandoff && (
            <p>Handoff pending; ownership retained.</p>
          )}
          {current.operations.summary?.pendingReturn && (
            <p>Return pending; department retains ownership.</p>
          )}
          {current.operations.summary?.pendingMaterialisation && (
            <p>Saved projections require reconciliation.</p>
          )}
          <p className="muted">
            This view is read-only. Use the Light House global workspace for
            authorised operational commands. Refresh explicitly to retrieve
            changes.
          </p>
        </article>
      )}
    </main>
  );
}
