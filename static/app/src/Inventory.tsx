import {
  slaTargetLabel,
  severities,
  type Severity,
} from '../../../src/domain/incidents/classification';
import {
  BackendFailure,
  InvocationFailure,
  inventoryResponse,
} from './invocation-error';
import { useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import {
  definitions,
  kinds,
  type Fields,
  type InventoryRecord,
  type Kind,
  type Role,
} from '../../../src/domain/inventory/model';
import {
  inventoryOverview,
  inventoryValue,
  validateInventoryList,
  type InventoryOverview,
  type TenantScope,
} from './inventory-contract';
import { monitoringWebhookUrl } from '../../../src/domain/monitoring/model';
import {
  schemaDiagnosticValue,
  type SchemaDiagnostic,
} from '../../../src/domain/value-objects/schema-diagnostics';
export function Inventory({
  scope,
  sharedOverview,
  onOverview,
}: {
  scope?: TenantScope;
  sharedOverview?: InventoryOverview | undefined;
  onOverview?: (value: InventoryOverview) => void;
} = {}) {
  const [localOverview, setOverview] = useState<InventoryOverview>();
  const overview = scope ? sharedOverview : localOverview;
  const [diagnostic, setDiagnostic] = useState<SchemaDiagnostic>();
  const [webhookUrl, setWebhookUrl] = useState<string>();
  const webhookInput = useRef<HTMLInputElement>(null);
  const [localTenant, setTenant] = useState('');
  const tenant = scope?.id ?? localTenant;
  const [entity, setEntity] = useState<Kind>('sites');
  const [rows, setRows] = useState<InventoryRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('Inventory not loaded.');
  const [seedOffset, setSeedOffset] = useState(0);
  const [editing, setEditing] = useState<InventoryRecord>();
  const [fields, setFields] = useState<Fields>({});
  const [status, setStatus] = useState('active');
  const [tierVersion, setTierVersion] = useState(1);
  const [bootstrapSlug, setBootstrapSlug] = useState('lantern-fibre');
  const [account, setAccount] = useState('');
  const [grantRole, setGrantRole] = useState<Role>('viewer');
  const [grantVersion, setGrantVersion] = useState('');
  const [grantStatus, setGrantStatus] = useState('active');
  const lock = useRef(false);
  async function request(action: string, extra: Record<string, unknown> = {}) {
    let response: unknown;
    try {
      response = await invoke('inventory', {
        action,
        ...(action === 'schemaDiagnostics' ||
        action === 'provisionMonitoringWebhook'
          ? {}
          : { tenantId: tenant }),
        ...extra,
      });
    } catch (error) {
      throw new InvocationFailure(error);
    }
    const value = inventoryResponse(response);
    try {
      return inventoryValue(action, value);
    } catch {
      throw new Error('INVALID_RESPONSE');
    }
  }
  async function run(work: () => Promise<void | string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage('Loading inventory…');
    try {
      const result = await work();
      setMessage(result ?? 'Operation completed.');
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const suffix =
        error instanceof BackendFailure
          ? ` Backend code: ${error.code}.${error.correlationId ? ` Correlation ID: ${error.correlationId}.` : ''}`
          : '';
      setMessage(
        error instanceof InvocationFailure
          ? `Inventory unavailable. ${error.message}`
          : (code === 'CONFLICT'
              ? 'Conflict: reload the current version before retrying.'
              : code === 'INVALID'
                ? 'Validation failed. Check fields and same-tenant active references.'
                : code === 'REPAIR_REQUIRED'
                  ? 'Repair required before another mutation.'
                  : code === 'DENIED'
                    ? 'Access denied. An authorised administrator must grant access.'
                    : code === 'NOT_READY'
                      ? 'Inventory unavailable: backend reports schema not ready.'
                      : code === 'NOT_FOUND'
                        ? 'Inventory record not found.'
                        : code === 'UNAVAILABLE'
                          ? 'Inventory unavailable: backend could not complete the operation.'
                          : 'Inventory unavailable: invalid backend response.') +
              suffix,
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function refresh() {
    const refreshed = inventoryOverview(await request('overview'));
    if (onOverview) onOverview(refreshed);
    else setOverview(refreshed);
    if (!refreshed.canBootstrap) setWebhookUrl(undefined);
  }
  async function copyWebhookUrl() {
    if (!webhookUrl) return;
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setMessage('Monitoring webhook URL copied.');
    } catch {
      webhookInput.current?.focus();
      webhookInput.current?.select();
      setMessage('Copy the selected monitoring webhook URL manually.');
    }
  }
  async function list(after = '') {
    const value = await request('list', { entity, after, limit: 20 });
    try {
      validateInventoryList(entity, value);
    } catch {
      throw new Error('INVALID_RESPONSE');
    }
    setRows(value.rows as InventoryRecord[]);
    setCursor(value.next as string | null);
  }
  function selectEntity(value: Kind) {
    setEntity(value);
    setRows([]);
    setCursor(null);
    setEditing(undefined);
    setFields({});
    setStatus(definitions[value].statuses[0]!);
  }
  const member = overview?.tenants.find((item) => item.tenantId === tenant);
  const canWrite = member && member.role !== 'viewer';
  return (
    <section className="panel" aria-labelledby="inventory-title">
      <h2 id="inventory-title">Installation and network inventory</h2>
      <p className="muted">
        Check installation readiness, manage the webhook and maintain the
        selected ISP’s topology.
      </p>
      <details>
        <summary>Development schema diagnostics</summary>
        <button
          disabled={busy}
          onClick={() =>
            void run(async () => {
              setDiagnostic(undefined);
              setDiagnostic(
                schemaDiagnosticValue(await request('schemaDiagnostics')),
              );
              return 'Read-only schema diagnostic completed.';
            })
          }
        >
          Read development schema diagnostics (Jira administrators)
        </button>
        {diagnostic && (
          <pre aria-label="Read-only schema diagnostic result">
            {JSON.stringify(diagnostic, null, 2)}
          </pre>
        )}
      </details>
      <button disabled={busy} onClick={() => void run(refresh)}>
        Load tenants and schema status
      </button>
      <p>
        Schema:{' '}
        {overview
          ? overview.ready
            ? 'ready (v1)'
            : (overview.schemaStatus ?? 'not ready or unavailable')
          : 'not checked'}
      </p>
      {overview?.canBootstrap && (
        <div className="form-section">
          <h3>Monitoring webhook and bootstrap</h3>
          <p>
            Get the monitoring endpoint for this installation, then configure a
            source and mapping in Administration. The URL does not include a
            source key or secret. Keep all three private.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                setWebhookUrl(undefined);
                const value = await request('provisionMonitoringWebhook');
                setWebhookUrl(monitoringWebhookUrl(value.url));
                return 'Monitoring webhook URL ready for this installation.';
              })
            }
          >
            Get monitoring webhook URL
          </button>
          {webhookUrl && (
            <>
              <label>
                Monitoring webhook URL
                <input ref={webhookInput} value={webhookUrl} readOnly />
              </label>
              <button
                type="button"
                disabled={busy}
                onClick={() => void copyWebhookUrl()}
              >
                Copy monitoring webhook URL
              </button>
            </>
          )}
          {(overview.development || !overview.ready) && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await request('migrate');
                  return 'Migration queued. Refresh status after completion.';
                })
              }
            >
              {overview.development
                ? 'Queue development migration'
                : 'Queue installation setup'}
            </button>
          )}
          <label>
            Demonstration ISP{' '}
            <select
              value={bootstrapSlug}
              onChange={(event) => setBootstrapSlug(event.target.value)}
            >
              <option value="lantern-fibre">Lantern Fibre</option>
              <option value="beacon-transit">Beacon Transit</option>
            </select>
          </label>
          <button
            disabled={busy || !overview.ready}
            onClick={() =>
              void run(async () => {
                await request('bootstrap', {
                  slug: bootstrapSlug,
                  name:
                    bootstrapSlug === 'lantern-fibre'
                      ? 'Lantern Fibre'
                      : 'Beacon Transit',
                });
                await refresh();
              })
            }
          >
            Bootstrap selected ISP
          </button>
        </div>
      )}
      {!scope && (
        <label>
          Authorised ISP{' '}
          <select
            value={tenant}
            disabled={busy}
            onChange={(event) => {
              setTenant(event.target.value);
              setRows([]);
              setCursor(null);
              setEditing(undefined);
              setFields({});
              setSeedOffset(0);
            }}
          >
            <option value="">Select ISP</option>
            {overview?.tenants.map((item) => (
              <option key={item.tenantId} value={item.tenantId}>
                {item.name} ({item.role})
              </option>
            ))}
          </select>
        </label>
      )}
      {overview?.ready && overview.tenants.length === 0 && (
        <p>
          No authorised ISP memberships. Ask a Jira administrator to bootstrap
          an ISP.
        </p>
      )}
      {tenant && (
        <div className="form-section">
          <h3>Network inventory</h3>
          {overview?.development && member?.role === 'admin' && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await request('repairProbe');
                  await list();
                })
              }
            >
              Create synthetic partial-write repair probe
            </button>
          )}
          {overview?.development && member?.role === 'admin' && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const value = await request('seed', { offset: seedOffset });
                  setSeedOffset(
                    typeof value.next === 'number' ? value.next : 0,
                  );
                  await list();
                })
              }
            >
              Seed next batch ({seedOffset}; four records maximum)
            </button>
          )}
          <label>
            Inventory type{' '}
            <select
              disabled={busy}
              value={entity}
              onChange={(event) => selectEntity(event.target.value as Kind)}
            >
              {kinds.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
          <button disabled={busy} onClick={() => void run(() => list())}>
            Load inventory
          </button>
          <p>
            Showing {rows.length} records on this page. Customers and services
            have independent identities.
          </p>
          {rows.length === 0 ? (
            <p>No records loaded.</p>
          ) : (
            <div
              className="table-wrap"
              role="region"
              tabIndex={0}
              aria-label="Network inventory records"
            >
              <table>
                <caption>{entity} — selected ISP only</caption>
                <thead>
                  <tr>
                    <th>Identity / fields</th>
                    <th>Lifecycle</th>
                    <th>Version</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        {Object.entries(row.fields).find(
                          ([key, value]) =>
                            [
                              'display_name',
                              'name',
                              'display_alias',
                              'code',
                              'reference',
                            ].includes(key) && typeof value === 'string',
                        )?.[1] ?? 'Inventory record'}
                        <details>
                          <summary>Record details</summary>
                          <code>{row.id}</code>
                          <pre>
                            {JSON.stringify(
                              Object.fromEntries(
                                Object.entries(row.fields).map(
                                  ([key, value]) => [
                                    fieldLabel(key),
                                    key === 'priority_map'
                                      ? displayPriorityMap(value)
                                      : value,
                                  ],
                                ),
                              ),
                              null,
                              2,
                            )}
                          </pre>
                        </details>
                      </td>
                      <td>{row.status}</td>
                      <td>{row.version}</td>
                      <td>
                        {canWrite && (
                          <button
                            disabled={busy}
                            onClick={() => {
                              setEditing(row);
                              setFields(row.fields);
                              setStatus(row.status);
                            }}
                          >
                            Edit
                          </button>
                        )}
                        {row.pending && member?.role === 'admin' && (
                          <button
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await request('repair', { entity, id: row.id });
                                await list();
                              })
                            }
                          >
                            Repair
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {cursor && (
            <button
              disabled={busy}
              onClick={() => void run(() => list(cursor))}
            >
              Next page
            </button>
          )}
          {canWrite && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  await request('save', {
                    entity,
                    fields,
                    status,
                    ...(editing
                      ? { id: editing.id, expected: editing.version }
                      : {}),
                  });
                  setEditing(undefined);
                  setFields({});
                  await list();
                });
              }}
            >
              <h3>{editing ? 'Edit record' : 'Create record'}</h3>
              <p>
                References require same-ISP UUIDs from the lists above.
                Identifiers and relationships are fixed after creation. Retired
                records stay retained.
              </p>
              {Object.entries(definitions[entity].fields).map(([key, spec]) => (
                <label key={key}>
                  {fieldLabel(key)}
                  {spec.optional ? ' (optional)' : ''}
                  {spec.choices ? (
                    <select
                      required={!spec.optional}
                      value={String(fields[key] ?? '')}
                      onChange={(event) =>
                        setFields({ ...fields, [key]: event.target.value })
                      }
                    >
                      <option value="">Choose</option>
                      {spec.choices.map((choice) => (
                        <option key={choice}>{choice}</option>
                      ))}
                    </select>
                  ) : (
                    <input
                      required={!spec.optional}
                      type={spec.type === 'int' ? 'number' : 'text'}
                      min={spec.type === 'int' ? (spec.min ?? 1) : undefined}
                      maxLength={spec.max ?? (spec.type === 'uuid' ? 36 : 120)}
                      value={String(fields[key] ?? '')}
                      onChange={(event) =>
                        setFields({
                          ...fields,
                          [key]:
                            event.target.value === ''
                              ? null
                              : spec.type === 'int'
                                ? Number(event.target.value)
                                : event.target.value,
                        })
                      }
                    />
                  )}
                </label>
              ))}
              <label>
                Lifecycle{' '}
                <select
                  value={status}
                  onChange={(event) => setStatus(event.target.value)}
                >
                  {definitions[entity].statuses.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <button disabled={busy}>Save record</button>
              <button
                disabled={busy}
                type="button"
                onClick={() => {
                  setEditing(undefined);
                  setFields({});
                }}
              >
                New record
              </button>
              {entity === 'sla_policy_versions' && member?.role === 'admin' && (
                <>
                  <label>
                    Expected tier version{' '}
                    <input
                      type="number"
                      min="1"
                      value={tierVersion}
                      onChange={(event) =>
                        setTierVersion(Number(event.target.value))
                      }
                    />
                  </label>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await request('publish', {
                          fields,
                          expectedTierVersion: tierVersion,
                        });
                        await list();
                      })
                    }
                  >
                    Publish new immutable demonstration policy
                  </button>
                </>
              )}
            </form>
          )}
          {member?.role === 'admin' && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                void run(async () => {
                  await request('configureTenant', {
                    name: data.get('name'),
                    expected: Number(data.get('expected')),
                    status: data.get('status'),
                  });
                  setTenant('');
                  setRows([]);
                  await refresh();
                });
              }}
            >
              <h3>ISP configuration</h3>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await request('repairTenant');
                    await list();
                  })
                }
              >
                Repair pending ISP mutation
              </button>
              <p>Current ISP version: {member.version}</p>
              <label>
                ISP name
                <input
                  name="name"
                  required
                  maxLength={120}
                  defaultValue={member.name}
                />
              </label>
              <label>
                Expected ISP version
                <input name="expected" type="number" min="1" required />
              </label>
              <label>
                ISP lifecycle
                <select name="status">
                  <option>active</option>
                  <option>suspended</option>
                  <option>retired</option>
                </select>
              </label>
              <p>
                Suspended ISPs deny member access. A Jira administrator can
                restore them through bootstrap. Retirement requires no live
                inventory and preserves stored records. No cleanup runs.
              </p>
              <button disabled={busy}>Save ISP configuration</button>
            </form>
          )}
          {member?.role === 'admin' && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  await request('grant', {
                    accountId: account,
                    role: grantRole,
                    expected: grantVersion === '' ? null : Number(grantVersion),
                    status: grantStatus,
                    expiresAt: null,
                  });
                });
              }}
            >
              <h3>Independent ISP access grant</h3>
              <p>
                Team membership and manual engineer mapping never grant app
                access. Use a consenting test account ID. Self changes are
                denied.
              </p>
              <label>
                Atlassian account ID{' '}
                <input
                  required
                  maxLength={128}
                  value={account}
                  onChange={(event) => setAccount(event.target.value)}
                />
              </label>
              <label>
                Access role{' '}
                <select
                  value={grantRole}
                  onChange={(event) => setGrantRole(event.target.value as Role)}
                >
                  {['viewer', 'operator', 'admin'].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <label>
                Expected grant version (empty for new grant)
                <input
                  type="number"
                  min="1"
                  value={grantVersion}
                  onChange={(event) => setGrantVersion(event.target.value)}
                />
              </label>
              <label>
                Grant lifecycle
                <select
                  value={grantStatus}
                  onChange={(event) => setGrantStatus(event.target.value)}
                >
                  <option>active</option>
                  <option>revoked</option>
                </select>
              </label>
              <button disabled={busy}>Save access grant</button>
            </form>
          )}
        </div>
      )}
      <p role="status" aria-live="polite" className="section-message">
        {message}
      </p>
    </section>
  );
}

function fieldLabel(key: string): string {
  const match = /^p([123])_(.*)$/.exec(key);
  if (match)
    return `${slaTargetLabel(`P${match[1]}`)} ${match[2]!.replaceAll('_', ' ')}`;
  return key === 'priority_map'
    ? 'Severity to contractual target (legacy demonstration)'
    : key;
}
function displayPriorityMap(value: unknown): string {
  if (value === 'demonstration-only') return 'Demonstration only';
  if (typeof value !== 'string') return 'Unavailable';
  return value
    .split(',')
    .map((pair) => {
      const [code, target] = pair.split(':');
      return `${severities[code as Severity]?.label ?? 'Unavailable'}: ${slaTargetLabel(target ?? '')}`;
    })
    .join(', ');
}
