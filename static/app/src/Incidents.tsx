import { IncidentSeverity } from './Severity';
import {
  slaTargetLabel,
  severities,
} from '../../../src/domain/incidents/classification';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@forge/bridge';
import {
  object,
  InventoryError,
  role,
  text,
  uuid,
  type Role,
} from '../../../src/domain/inventory/model';
import {
  NocBoard,
  incidentSlaStatus,
  slaLabels,
  slaTone,
  stageLabels,
  utcLabel,
  useNocClock,
} from './NocBoard';
import { Overview } from './Overview';
import type { TenantScope } from './inventory-contract';
import { Operations } from './Operations';
import { JsmSetup } from './JsmSetup';
import type { Priority } from '../../../src/domain/incidents/model';
import {
  BackendFailure,
  inventoryResponse,
  invocationFailure,
} from './invocation-error';
import {
  incidentMutation,
  incidentOverview,
  incidentPolicy,
  incidentRecovery,
  type IncidentOverview,
  type IncidentRecovery,
} from './incident-contract';
const priorities: readonly Priority[] = ['P1', 'P2', 'P3'];
function decoded<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof BackendFailure) throw error;
    throw new Error('INVALID_RESPONSE', { cause: error });
  }
}
export function Incidents({
  scope,
  mode,
  onWorkspaceChange,
  onOpenQueue,
  monitoring,
}: {
  scope?: TenantScope;
  mode?: 'overview' | 'queue' | 'monitoring' | 'admin';
  onWorkspaceChange?: (open: boolean) => void;
  onOpenQueue?: () => void;
  monitoring?: ReactNode;
} = {}) {
  const [tenants, setTenants] = useState<
      { id: string; name: string; role: Role }[]
    >([]),
    [localTenant, setTenant] = useState(''),
    [localRole, setRole] = useState<Role>('viewer');
  const tenant = scope?.id ?? localTenant;
  const memberRole = scope?.role ?? localRole;
  const [overview, setOverview] = useState<IncidentOverview>(),
    [selectedId, setSelected] = useState(''),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('Incidents not loaded.');
  const lock = useRef(false);
  const [recovery, setRecovery] = useState<IncidentRecovery>();
  const [inboxId, setInbox] = useState(''),
    [tierId, setTier] = useState(''),
    [from, setFrom] = useState(''),
    [until, setUntil] = useState(''),
    [policyVersion, setPolicyVersion] = useState('1'),
    [unknownImpact, setUnknownImpact] = useState('manual-review');
  const [severity, setSeverity] = useState<Record<string, string>>({}),
    [targets, setTargets] = useState<Record<string, string>>({});
  const selected = overview?.incidents.find((i) => i.id === selectedId);
  const workspace = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef('');
  const now = useNocClock();
  const selectedOperation = (
    overview?.operationsReady ? overview.operations : []
  )?.find((op) => op.incidentId === selectedId);
  useEffect(() => {
    onWorkspaceChange?.(Boolean(selected));
    if (selected && (!mode || mode === 'queue')) workspace.current?.focus();
    if (!selected && returnFocus.current) {
      (
        document.getElementById(`incident-select-${returnFocus.current}`) ??
        document.getElementById('noc-board-heading')
      )?.focus();
      returnFocus.current = '';
    }
  }, [selected, mode, onWorkspaceChange]);
  async function run(work: () => Promise<string | void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setOverview(undefined);
    setMessage('Loading incidents…');
    try {
      setMessage((await work()) ?? 'Incidents loaded.');
    } catch (error) {
      setMessage(
        error instanceof BackendFailure
          ? `Incidents ${error.code}. ${error.code === 'CONFLICT' ? 'Reload before retrying.' : error.code === 'NOT_READY' ? 'Complete authorised incident schema and configuration setup.' : 'Check permissions and persisted state before retrying.'} Correlation ID: ${error.correlationId ?? 'unavailable'}.`
          : error instanceof Error && error.message === 'INVALID_RESPONSE'
            ? 'Incident response contract failed. No result accepted.'
            : error instanceof InventoryError
              ? 'Incident input invalid. Check fields before retrying.'
              : invocationFailure(error),
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function request(action: string, extra: Record<string, unknown> = {}) {
    const response: unknown = await invoke('incidents', {
      action,
      tenantId: tenant,
      ...extra,
    });
    return decoded(() => {
      const envelope = object(response);
      uuid(envelope.correlationId);
      return {
        value: inventoryResponse(response),
        correlationId: uuid(envelope.correlationId),
      };
    });
  }
  async function load(after = '') {
    const r = await request('overview', { after });
    setOverview(decoded(() => incidentOverview(r.value, tenant)));
    setSelected('');
    return `Incidents loaded. Correlation ID: ${r.correlationId}.`;
  }
  async function mutate(action: string, extra: Record<string, unknown> = {}) {
    const r = await request(action, extra);
    return `${decoded(() => incidentMutation(action, r.value, tenant))} Correlation ID: ${r.correlationId}.`;
  }
  async function recover(after = '') {
    setRecovery(undefined);
    const response = await request('recover', { after });
    const result = decoded(() => incidentRecovery(response.value));
    setRecovery(result);
    return `Recovery examined ${result.examined} ready receipts. Inspect each outcome. Correlation ID: ${response.correlationId}.`;
  }
  const jsmLink = overview?.jsmLinks.find(
    (link) => link.incidentId === selectedId,
  );
  const showWorkspace = Boolean(selected && (!mode || mode === 'queue'));
  const showAdministration = !mode || mode === 'admin';
  const currentSla =
    selected &&
    (overview?.operationsReady
      ? incidentSlaStatus(selected, selectedOperation, now)
      : 'operational-unverified');
  return (
    <section
      hidden={
        mode === 'monitoring' || (mode === 'admin' && memberRole !== 'admin')
      }
      className={
        mode === 'admin'
          ? 'panel incident-admin'
          : mode === 'overview'
            ? 'incident-overview'
            : 'incident-queue'
      }
      aria-labelledby="incidents-heading"
    >
      <div hidden={Boolean(mode) && showWorkspace} className="incident-toolbar">
        <h2 id="incidents-heading">
          {mode === 'admin'
            ? 'SLA policies and incident setup'
            : mode === 'overview'
              ? 'Incident snapshot'
              : 'Incident workspace'}
        </h2>
        {!scope && (
          <>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  setTenant('');
                  setRole('viewer');
                  setTenants([]);
                  setSelected('');
                  setRecovery(undefined);
                  const response: unknown = await invoke('inventory', {
                    action: 'overview',
                  });
                  decoded(() => {
                    const value = object(inventoryResponse(response));
                    if (!Array.isArray(value.tenants))
                      throw new Error('INVALID_RESPONSE');
                    setTenants(
                      value.tenants.map((input: unknown) => {
                        const t = object(input);
                        return {
                          id: uuid(t.tenantId),
                          name: text(t.name),
                          role: role(t.role),
                        };
                      }),
                    );
                    setTenant('');
                    setRole('viewer');
                    setSelected('');
                  });
                  return 'Choose an authorised incident tenant.';
                })
              }
            >
              Load incident tenants
            </button>
            <label>
              Incident tenant
              <select
                disabled={busy}
                value={tenant}
                onChange={(e) => {
                  setTenant(e.target.value);
                  setRole(
                    tenants.find((t) => t.id === e.target.value)?.role ??
                      'viewer',
                  );
                  setOverview(undefined);
                  setSelected('');
                  setInbox('');
                  setRecovery(undefined);
                  setTier('');
                  setFrom('');
                  setUntil('');
                  setPolicyVersion('1');
                  setUnknownImpact('manual-review');
                  setSeverity({});
                  setTargets({});
                  setMessage('Load incidents for the selected tenant.');
                }}
              >
                <option value="">Select tenant</option>
                {tenants.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.role})
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <button
          disabled={busy || !tenant}
          onClick={() => void run(() => load())}
        >
          Load incidents
        </button>
        <p
          role="status"
          aria-label="Incident status"
          aria-live="polite"
          className="section-message"
        >
          {message}
        </p>
      </div>
      {scope && !tenant && (
        <p className="panel muted">
          Select an authorised ISP to load incidents.
        </p>
      )}
      {mode === 'overview' && !overview && monitoring}
      {tenant && memberRole === 'admin' && showAdministration && (
        <fieldset disabled={busy}>
          <legend>Incident administration</legend>
          <p>
            Schema setup adds incident and JSM persistence after monitoring v002
            readiness. Queued work must complete before reads succeed. Hosted
            writes require the approved target, usage and pending-state
            prerequisites.
          </p>
          <button onClick={() => void run(() => mutate('migrate'))}>
            Queue incident schema setup
          </button>
          <p>
            Scan stored ready receipts to resume enrichment only with no Jira
            mutation. Existing incidents and SLA decisions are retained.
            Configuration gaps and individual failures remain visible; this does
            not poll.
          </p>
          <button onClick={() => void run(() => recover())}>
            Scan up to 20 ready receipts
          </button>
          <button
            disabled={!recovery?.next}
            onClick={() => void run(() => recover(recovery!.next!))}
          >
            Next recovery page
          </button>
          {recovery && (
            <ul aria-label="Receipt recovery outcomes">
              {recovery.results.map((row) => (
                <li key={row.inboxId}>
                  Receipt {row.inboxId}: {row.status}
                  {row.code ? ` (${row.code})` : ''}
                  {row.incidentId ? `; incident ${row.incidentId}` : ''}.
                </li>
              ))}
            </ul>
          )}
          <label>
            Ready monitoring receipt ID
            <input value={inboxId} onChange={(e) => setInbox(e.target.value)} />
          </label>
          <button
            disabled={!inboxId}
            onClick={() =>
              void run(() => mutate('process', { inboxId: uuid(inboxId) }))
            }
          >
            Enrich monitoring receipt
          </button>
          <details>
            <summary>Publish operational SLA policy</summary>
            <p>
              Configure each ISP explicitly. This is a proposed elapsed UTC
              clock, separate from native JSM calendars. Published policies do
              not rewrite historical incident deadlines. Times use
              YYYY-MM-DDTHH:mm:ss.sssZ.
            </p>
            <label>
              SLA tier ID
              <input value={tierId} onChange={(e) => setTier(e.target.value)} />
            </label>
            <label>
              Policy version
              <input
                type="number"
                min="1"
                value={policyVersion}
                onChange={(e) => setPolicyVersion(e.target.value)}
              />
            </label>
            <label>
              Effective from UTC
              <input value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label>
              Effective until UTC (optional)
              <input value={until} onChange={(e) => setUntil(e.target.value)} />
            </label>
            <label>
              Unknown impact policy
              <select
                value={unknownImpact}
                onChange={(e) => setUnknownImpact(e.target.value)}
              >
                <option value="manual-review">Manual review</option>
                {priorities.map((p) => (
                  <option key={p} value={p}>
                    {slaTargetLabel(p)}
                  </option>
                ))}
              </select>
            </label>
            {[0, 1, 2, 3, 4, 5].map((s) => (
              <label key={s}>
                {severities[String(s) as keyof typeof severities].label}{' '}
                contractual target
                <select
                  value={severity[String(s)] ?? ''}
                  onChange={(e) =>
                    setSeverity({ ...severity, [s]: e.target.value })
                  }
                >
                  <option value="">Unmapped — manual triage</option>
                  {priorities.map((p) => (
                    <option key={p} value={p}>
                      {slaTargetLabel(p)}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            {priorities.map((p) => (
              <fieldset key={p}>
                <legend>{slaTargetLabel(p)}</legend>
                <label>
                  {slaTargetLabel(p)} deadline seconds
                  <input
                    type="number"
                    min="1"
                    value={targets[p + 'duration'] ?? ''}
                    onChange={(e) =>
                      setTargets({
                        ...targets,
                        [p + 'duration']: e.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  {slaTargetLabel(p)} warning seconds after start
                  <input
                    type="number"
                    min="0"
                    value={targets[p + 'warning'] ?? ''}
                    onChange={(e) =>
                      setTargets({
                        ...targets,
                        [p + 'warning']: e.target.value,
                      })
                    }
                  />
                </label>
              </fieldset>
            ))}
            <button
              onClick={() =>
                void run(async () => {
                  if (
                    priorities.some(
                      (p) =>
                        !targets[p + 'duration'] ||
                        targets[p + 'warning'] === undefined ||
                        targets[p + 'warning'] === '',
                    )
                  )
                    throw new Error('INVALID_RESPONSE');
                  const target = (p: Priority) => ({
                    durationSeconds: Number(targets[p + 'duration']),
                    warningSeconds: Number(targets[p + 'warning']),
                  });
                  const policy = incidentPolicy(
                    {
                      id: globalThis.crypto.randomUUID(),
                      tenantId: tenant,
                      tierId,
                      version: Number(policyVersion),
                      status: 'published',
                      effectiveFrom: from,
                      effectiveUntil: until || null,
                      clock: 'elapsed-utc',
                      severityMap: Object.fromEntries(
                        Object.entries(severity).filter(([, value]) => value),
                      ),
                      unknownImpact,
                      targets: {
                        P1: target('P1'),
                        P2: target('P2'),
                        P3: target('P3'),
                      },
                    },
                    tenant,
                  );
                  return mutate('publishPolicy', {
                    policy,
                    expected: policy.version - 1,
                  });
                })
              }
            >
              Publish operational policy
            </button>
          </details>
          {!overview?.jsmSetupAvailable && (
            <p>
              <strong>Jira write operations are disabled in this build.</strong>{' '}
              Incident enrichment and SLA snapshots operate normally. JSM issue
              creation is not available; pre-existing linked issues are
              displayed read-only.
            </p>
          )}
        </fieldset>
      )}
      {overview && (
        <>
          {overview.jsmSetupAvailable && memberRole === 'admin' && (
            <JsmSetup
              key={tenant}
              tenantId={tenant}
              incidentId={
                selected?.sla.kind === 'selected' && !jsmLink
                  ? selected.id
                  : undefined
              }
            />
          )}
          {showAdministration && (
            <details>
              <summary>Published operational policies</summary>
              {overview.policies.length === 0 ? (
                <p>No operational policies returned.</p>
              ) : (
                <ul aria-label="Operational policies">
                  {overview.policies.map((policy) => (
                    <li key={policy.id}>
                      Policy {policy.id}; tier {policy.tierId}; version{' '}
                      {policy.version}; effective {policy.effectiveFrom} until{' '}
                      {policy.effectiveUntil ?? 'no end'}; unknown impact{' '}
                      {slaTargetLabel(policy.unknownImpact)}.{' '}
                      {priorities
                        .map(
                          (priority) =>
                            `${slaTargetLabel(priority)}: deadline ${policy.targets[priority].durationSeconds}s / warning ${policy.targets[priority].warningSeconds}s`,
                        )
                        .join('; ')}
                      . Severity map:{' '}
                      {Object.entries(policy.severityMap)
                        .map(
                          ([severity, priority]) =>
                            `${severities[severity as keyof typeof severities]?.label ?? 'Unavailable'} → ${slaTargetLabel(priority)}`,
                        )
                        .join(', ') || 'unmapped'}
                      .
                    </li>
                  ))}
                </ul>
              )}
            </details>
          )}
          {mode === 'overview' && (
            <Overview
              data={overview}
              now={now}
              monitoring={monitoring}
              onOpen={(id) => {
                setSelected(id);
                onOpenQueue?.();
              }}
            />
          )}
          {(!mode || mode === 'queue') && (
            <div hidden={Boolean(mode) && showWorkspace}>
              <NocBoard
                incidents={overview.incidents}
                operations={overview.operations}
                operationsReady={overview.operationsReady}
                selectedId={selectedId}
                onSelect={setSelected}
                now={now}
                busy={busy}
              />
              <button
                disabled={busy || !overview.next}
                onClick={() => void run(() => load(overview.next!))}
              >
                Next incident page
              </button>
            </div>
          )}
          {selected && (
            <article
              id="incident-workspace"
              className="incident-workspace"
              aria-labelledby="incident-detail"
              hidden={!showWorkspace}
            >
              <button
                className="text-button"
                onClick={() => {
                  returnFocus.current = selected.id;
                  setSelected('');
                }}
              >
                Back to incident queue
              </button>
              <div className="page-heading workspace-heading">
                <div>
                  <h1 id="incident-detail" tabIndex={-1} ref={workspace}>
                    Monitoring alert
                  </h1>
                  <p className="muted">
                    Source event {selected.problemEventId} ·{' '}
                    <time dateTime={selected.occurredAt}>
                      {utcLabel(selected.occurredAt)}
                    </time>
                  </p>
                </div>
                <span className="lozenge info">
                  {selectedOperation
                    ? stageLabels[selectedOperation.state]
                    : overview.operationsReady
                      ? 'Not initialised'
                      : 'Stage unverified'}
                </span>
              </div>
              <div className="workspace-layout">
                <div className="stack">
                  <section className="panel" aria-labelledby="impact-heading">
                    <h2 id="impact-heading">Impact</h2>
                    <dl className="impact-metrics">
                      <div>
                        <dt>Confirmed customers</dt>
                        <dd>{selected.impact.affectedCustomerIds.length}</dd>
                      </div>
                      <div>
                        <dt>Affected services</dt>
                        <dd>{selected.impact.affectedServiceIds.length}</dd>
                      </div>
                      <div>
                        <dt>Protected services</dt>
                        <dd>{selected.impact.protectedServiceIds.length}</dd>
                      </div>
                    </dl>
                    <p className="muted">
                      {selected.impact.confidence === 'known'
                        ? 'Impact assessed'
                        : 'Impact unknown'}{' '}
                      · {selected.impact.potentiallyAffectedCustomerIds.length}{' '}
                      potentially affected customers (includes confirmed) ·{' '}
                      {selected.impact.potentiallyAffectedServiceIds.length}{' '}
                      potentially affected services ·{' '}
                      {selected.impact.uncertainServiceIds.length} uncertain
                      services.
                    </p>
                    <details>
                      <summary>View affected service references</summary>
                      {selected.impact.affectedServiceIds.length ? (
                        <ul>
                          {selected.impact.affectedServiceIds.map((id) => (
                            <li key={id}>
                              <code>{id}</code>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p>No affected service references returned.</p>
                      )}
                    </details>
                  </section>
                  <section className="panel" aria-labelledby="evidence-heading">
                    <h2 id="evidence-heading">Evidence and recovery</h2>
                    <ol className="evidence-list">
                      <li>
                        <time dateTime={selected.occurredAt}>
                          {utcLabel(selected.occurredAt)}
                        </time>
                        <strong>Monitoring problem occurred</strong>
                        <p className="muted">
                          Original timestamp retained for the incident and SLA
                          decision.
                        </p>
                      </li>
                      {selectedOperation?.resolvedAt && (
                        <li>
                          <time dateTime={selectedOperation.resolvedAt}>
                            {utcLabel(selectedOperation.resolvedAt)}
                          </time>
                          <strong>Resolution confirmed</strong>
                        </li>
                      )}
                    </ol>
                    <p className="muted">
                      Load operational state below for available recovery and
                      restoration evidence. Monitoring recovery does not close
                      an incident.
                    </p>
                  </section>
                  <div className="panel">
                    <Operations
                      key={`${tenant}:${selected.id}`}
                      tenantId={tenant}
                      incidentId={selected.id}
                      role={memberRole}
                    />
                  </div>
                </div>
                <aside className="stack" aria-label="Incident details">
                  <section
                    className="panel"
                    aria-labelledby="workspace-sla-heading"
                  >
                    <h2 id="workspace-sla-heading">SLA</h2>
                    {currentSla && (
                      <span className={`lozenge ${slaTone(currentSla)}`}>
                        {slaLabels[currentSla]}
                      </span>
                    )}
                    {selected.sla.kind === 'selected' ? (
                      <dl className="split-list">
                        <div>
                          <dt>Policy version</dt>
                          <dd>{selected.sla.snapshot.policyVersion}</dd>
                        </div>
                        <div>
                          <dt>Warning UTC</dt>
                          <dd>{selected.sla.snapshot.warningAt}</dd>
                        </div>
                        <div>
                          <dt>Deadline UTC</dt>
                          <dd>{selected.sla.snapshot.deadlineAt}</dd>
                        </div>
                      </dl>
                    ) : null}
                  </section>
                  <section
                    className="panel"
                    aria-labelledby="workspace-detail-heading"
                  >
                    <h2 id="workspace-detail-heading">Details</h2>
                    <IncidentSeverity incident={selected} />
                    <dl className="split-list">
                      <div>
                        <dt>Accountable team</dt>
                        <dd>
                          {selectedOperation
                            ? `Team ${selectedOperation.ownerTeamId.slice(0, 8)}…`
                            : 'Not returned'}
                        </dd>
                      </div>
                      <div>
                        <dt>Engineer</dt>
                        <dd>
                          {selectedOperation?.ownerAssigneeId
                            ? `Engineer ${selectedOperation.ownerAssigneeId.slice(0, 8)}…`
                            : selectedOperation
                              ? 'Awaiting acknowledgement'
                              : 'Not returned'}
                        </dd>
                      </div>
                      <div>
                        <dt>Jira work item</dt>
                        <dd>
                          {jsmLink
                            ? 'Linked in Jira'
                            : 'No confirmed Jira link returned.'}
                        </dd>
                      </div>
                    </dl>
                    <details>
                      <summary>Technical identifiers and SLA decision</summary>
                      <dl>
                        <dt>Incident ID</dt>
                        <dd>{selected.id}</dd>
                        <dt>Creation snapshot</dt>
                        <dd>{selected.state}</dd>
                        <dt>Current accountable team / engineer</dt>
                        <dd>
                          {selectedOperation
                            ? `${selectedOperation.ownerTeamId} / ${selectedOperation.ownerAssigneeId ?? 'Awaiting acknowledgement'}`
                            : 'Not returned'}
                        </dd>
                        <dt>Source problem</dt>
                        <dd>{selected.problemEventId}</dd>
                        <dt>Original occurrence UTC</dt>
                        <dd>{selected.occurredAt}</dd>
                        <dt>Site / uplink / carrier</dt>
                        <dd>
                          {selected.impact.siteId} / {selected.impact.uplinkId}{' '}
                          / {selected.impact.carrierId}
                        </dd>
                        <dt>Impact</dt>
                        <dd>
                          {selected.impact.confidence}: {selected.impact.reason}
                          ; {selected.impact.affectedCustomerIds.length}{' '}
                          confirmed customers,{' '}
                          {selected.impact.affectedServiceIds.length} affected
                          services, {selected.impact.protectedServiceIds.length}{' '}
                          protected services,{' '}
                          {selected.impact.uncertainServiceIds.length} uncertain
                          services;{' '}
                          {
                            selected.impact.potentiallyAffectedCustomerIds
                              .length
                          }{' '}
                          potentially affected customers and{' '}
                          {selected.impact.potentiallyAffectedServiceIds.length}{' '}
                          potentially affected services
                        </dd>
                        <dt>Correlation ID</dt>
                        <dd>{selected.correlationId}</dd>
                      </dl>
                      {selected.sla.kind === 'selected' ? (
                        <dl>
                          <dt>Contractual deadline duration</dt>
                          <dd>
                            {selected.sla.snapshot.durationSeconds} seconds
                          </dd>
                          <dt>Operational clock</dt>
                          <dd>Elapsed UTC; {selected.sla.snapshot.reason}</dd>
                          <dt>Policy snapshot</dt>
                          <dd>
                            {selected.sla.snapshot.policyId} version{' '}
                            {selected.sla.snapshot.policyVersion}
                          </dd>
                          <dt>SLA start UTC</dt>
                          <dd>{selected.sla.snapshot.startedAt}</dd>
                          <dt>SLA status at {now}</dt>
                          <dd>
                            {overview.operationsReady
                              ? incidentSlaStatus(
                                  selected,
                                  selectedOperation,
                                  now,
                                )
                              : 'Operational SLA unverified'}
                            {selectedOperation?.resolvedAt
                              ? ` (confirmed resolution UTC ${selectedOperation.resolvedAt})`
                              : ' (resolution not confirmed in this overview)'}
                          </dd>
                        </dl>
                      ) : (
                        <p>
                          Manual triage required: {selected.sla.reason}.
                          Original outage time is retained.
                        </p>
                      )}
                      <p>
                        Changing ownership must preserve this SLA snapshot.
                        Native JSM metrics and delivery are separate acceptance
                        requirements.
                      </p>
                    </details>
                  </section>
                </aside>
              </div>
            </article>
          )}
        </>
      )}
    </section>
  );
}
