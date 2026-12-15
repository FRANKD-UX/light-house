import {
  BackendFailure,
  inventoryResponse,
  invocationFailure,
} from './invocation-error';
import { Inventory } from './Inventory';
import { Monitoring, MonitoringSummary } from './Monitoring';
import type { MonitoringOverview } from './monitoring-contract';
import { Incidents } from './Incidents';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import { APPLICATION_METADATA } from '../../../src/domain/value-objects/application-metadata';
import { validateStatus, type StatusValidation } from './status-contract';
import {
  inventoryOverview,
  type InventoryOverview,
} from './inventory-contract';

type HealthCheck =
  | { readonly phase: 'idle' | 'checking' }
  | { readonly phase: 'rejected'; readonly diagnostic: string }
  | { readonly phase: 'received'; readonly validation: StatusValidation };

function Diagnostics() {
  const [check, setCheck] = useState<HealthCheck>({ phase: 'idle' });
  const inFlight = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function checkHealth() {
    if (inFlight.current) return;
    inFlight.current = true;
    setCheck({ phase: 'checking' });
    try {
      const response: unknown = await invoke<unknown>('getStatus');
      if (mounted.current)
        setCheck({ phase: 'received', validation: validateStatus(response) });
    } catch (error) {
      if (mounted.current)
        setCheck({ phase: 'rejected', diagnostic: invocationFailure(error) });
    } finally {
      inFlight.current = false;
    }
  }

  const validation = check.phase === 'received' ? check.validation : undefined;
  const status = validation?.valid ? validation.status : undefined;
  const announcement =
    check.phase === 'idle'
      ? 'Health check not run.'
      : check.phase === 'checking'
        ? 'Checking runtime health…'
        : check.phase === 'rejected'
          ? `Health check failed: ${check.diagnostic}`
          : validation?.valid
            ? 'Health check passed: backend available and response contract valid.'
            : `Health check failed: invalid ${validation?.reason}. You can retry.`;

  return (
    <section className="panel" aria-labelledby="foundation">
      <h2 id="foundation">Diagnostics</h2>
      <p>Check whether the Forge resolver is responding.</p>
      <button
        type="button"
        disabled={check.phase === 'checking'}
        onClick={() => {
          void checkHealth();
        }}
      >
        Run health check
      </button>
      <p
        role="status"
        aria-label="Foundation health"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcement}
      </p>
      <dl>
        <dt>Forge Bridge invocation</dt>
        <dd>
          {check.phase === 'received'
            ? 'Resolved'
            : check.phase === 'rejected'
              ? 'Rejected'
              : check.phase === 'checking'
                ? 'Pending'
                : 'Not run'}
        </dd>
        <dt>Backend resolver availability</dt>
        <dd>{status ? 'available' : 'Not verified'}</dd>
        <dt>Runtime response contract</dt>
        <dd>
          {validation
            ? validation.valid
              ? 'Valid'
              : `Invalid: ${validation.reason}`
            : 'Not validated'}
        </dd>
        <dt>Application metadata returned by backend</dt>
        <dd>
          {status
            ? `${status.application.name} / ${status.application.repository} / ${status.application.version} / ${status.application.stage}`
            : 'Not validated'}
        </dd>
        <dt>Integration readiness</dt>
        <dd>{status ? status.integrations : 'Not validated'}</dd>
        <dt>Correlation ID</dt>
        <dd>
          {status
            ? `${status.correlationId} (valid UUIDv4)`
            : validation &&
                !validation.valid &&
                validation.reason === 'correlation ID'
              ? 'Invalid UUIDv4'
              : 'Not validated'}
        </dd>
      </dl>
    </section>
  );
}

const views = {
  overview: ['Overview', 'Operations overview'],
  queue: ['Incident queue', 'Incident queue'],
  monitoring: ['Monitoring', 'Monitoring'],
  admin: ['Administration', 'Administration'],
} as const;
type View = keyof typeof views;

export function App() {
  const [view, setView] = useState<View>('overview');
  const [monitoringOverview, setMonitoringOverview] =
    useState<MonitoringOverview>();
  const [selection, setSelection] = useState<{
    overview?: InventoryOverview;
    id: string;
  }>({ id: '' });
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  const member = selection.overview?.tenants.find(
    (tenant) => tenant.tenantId === selection.id,
  );
  const scope = {
    id: member?.tenantId ?? '',
    role: member?.role ?? 'viewer',
  } as const;

  function navigate(next: View) {
    if (next === view) return;
    focusHeading.current = true;
    setView(next);
  }

  useEffect(() => {
    if (focusHeading.current) {
      focusHeading.current = false;
      heading.current?.focus();
    }
  }, [view]);

  function acceptOverview(overview: InventoryOverview) {
    setSelection((current) =>
      current === selection
        ? {
            overview,
            id: overview.tenants.some(
              (tenant) => tenant.tenantId === current.id,
            )
              ? current.id
              : '',
          }
        : current,
    );
  }

  async function loadAccess() {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setNotice('Loading authorised ISPs…');
    setMonitoringOverview(undefined);
    setSelection({ id: '' });
    try {
      const overview = inventoryOverview(
        inventoryResponse(
          await invoke('inventory', { action: 'overview', tenantId: '' }),
        ),
      );
      setSelection({ overview, id: '' });
      setNotice(
        overview.tenants.length
          ? 'Choose an authorised ISP.'
          : overview.ready
            ? 'No authorised ISP memberships.'
            : 'Installation setup is not ready. Open Administration.',
      );
    } catch (error) {
      setNotice(
        error instanceof BackendFailure
          ? `ISP access could not be loaded (${error.code}).`
          : invocationFailure(error),
      );
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }

  const [incidentOpen, setIncidentOpen] = useState(false);
  const detail = view === 'queue' && incidentOpen;
  return (
    <main className="app-shell">
      <header className="product">
        <div className="product-name">
          <span className="product-mark" aria-hidden="true">
            ⌁
          </span>
          {APPLICATION_METADATA.name}
        </div>
        <div className="tenant-control">
          <label className="inline-field">
            ISP
            <select
              aria-label="ISP"
              value={scope.id}
              disabled={loading || !selection.overview?.tenants.length}
              onChange={(event) => {
                setIncidentOpen(false);
                setMonitoringOverview(undefined);
                setSelection({ ...selection, id: event.target.value });
              }}
            >
              <option value="">Select ISP</option>
              {selection.overview?.tenants.map((tenant) => (
                <option key={tenant.tenantId} value={tenant.tenantId}>
                  {tenant.name} ({tenant.role})
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setIncidentOpen(false);
              void loadAccess();
            }}
          >
            {selection.overview ? 'Refresh ISPs' : 'Load ISPs'}
          </button>
        </div>
      </header>
      <nav className="app-navigation" aria-label="Light House views">
        {(Object.keys(views) as View[]).map((key) => (
          <button
            type="button"
            key={key}
            aria-current={view === key ? 'page' : undefined}
            onClick={() => navigate(key)}
          >
            {views[key][0]}
          </button>
        ))}
      </nav>
      {notice && !scope.id && (
        <p role="status" className="section-message">
          {notice}
        </p>
      )}
      <div className="page-heading" hidden={detail}>
        <div>
          <h1 ref={heading} tabIndex={-1}>
            {views[view][1]}
          </h1>
          {view !== 'admin' && (
            <p className="muted">
              {member ? `${member.name} · ` : ''}
              {view === 'monitoring'
                ? 'Current receipts and latest authenticated outcomes'
                : 'Current loaded incident page'}
            </p>
          )}
          {view === 'admin' && (
            <p className="muted">
              Installation setup
              {member ? ` and ${member.name} configuration` : ''}
            </p>
          )}
        </div>
        {view === 'overview' && (
          <button className="primary" onClick={() => navigate('queue')}>
            Open incident queue
          </button>
        )}
        {view === 'monitoring' && scope.role === 'admin' && (
          <button onClick={() => navigate('admin')}>Source setup</button>
        )}
      </div>
      <div className="admin-layout" hidden={view !== 'admin'}>
        <section className="panel setup-guide" aria-labelledby="setup-heading">
          <h2 id="setup-heading">Getting started</h2>
          <ol>
            <li>
              <strong>Installation storage</strong>
              <p>
                {selection.overview?.ready
                  ? 'Ready · v1'
                  : 'Check schema readiness before bootstrapping an ISP.'}
              </p>
            </li>
            <li>
              <strong>Bootstrap and select an ISP</strong>
              <p>
                {member
                  ? `${member.name} selected`
                  : 'Choose an authorised ISP to configure its inventory.'}
              </p>
            </li>
            <li>
              <strong>Configure topology and monitoring</strong>
              <p>Retrieve the webhook, then add a source and map an uplink.</p>
            </li>
            <li>
              <strong>Set the operational SLA</strong>
              <p>
                Verify incident schema and publish a policy for the selected SLA
                tier.
              </p>
            </li>
          </ol>
        </section>
        <aside className="panel" aria-labelledby="admin-links-heading">
          <h2 id="admin-links-heading">Configuration</h2>
          <ul className="configuration-links">
            <li>
              <a href="#inventory-title">
                Installation, network inventory and access
              </a>
            </li>
            {scope.role === 'admin' && (
              <>
                <li>
                  <a href="#monitoring-heading">Sources and mappings</a>
                </li>
                <li>
                  <a href="#incidents-heading">
                    SLA policies and incident setup
                  </a>
                </li>
              </>
            )}
          </ul>
          <details>
            <summary>Diagnostics and runtime health</summary>
            <Diagnostics />
          </details>
        </aside>
        <div className="admin-inventory">
          <Inventory
            key={`${scope.id}:${scope.role}`}
            scope={scope}
            sharedOverview={selection.overview}
            onOverview={acceptOverview}
          />
        </div>
      </div>
      <Incidents
        key={`incidents:${scope.id}:${scope.role}`}
        scope={scope}
        mode={view}
        onWorkspaceChange={setIncidentOpen}
        onOpenQueue={() => navigate('queue')}
        monitoring={
          <MonitoringSummary
            overview={scope.id ? monitoringOverview : undefined}
            onOpen={() => navigate('monitoring')}
          />
        }
      />
      <Monitoring
        key={`monitoring:${scope.id}:${scope.role}`}
        scope={scope}
        mode={view}
        onOverview={setMonitoringOverview}
      />
    </main>
  );
}
