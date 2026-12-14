import { classification } from '../../domain/incidents/classification';
import type { TenantContext } from '../../application/ports/tenant-context';
import {
  JsmError,
  controlledPolicy,
  maxControlledReconciliations,
  type AdmissionIntent,
  type ControlledClaim,
  type ControlledDispatchAuthority,
  type ControlledExhaustion,
  type ControlledJsmRepository,
  type ControlledSettlement,
  type IntentVersion,
  type JsmRequest,
  type JsmConfiguration,
  type JsmIncident,
  type JsmIntent,
  type JsmRepository,
} from '../../application/jsm/contracts';
import {
  bound,
  configuration,
  identifier,
  request,
} from '../../application/jsm/validation';
import {
  InventoryError,
  integer,
  object,
  type Scalar,
  text,
  utc,
  uuid,
} from '../../domain/inventory/model';
import type { SqlDriver } from './driver';
import type { InstallationEnvironment } from '../../domain/inventory/environment';

const parent =
  'EXISTS (SELECT 1 FROM isp_tenants t WHERE t.id = ? AND t.installation_id = ? AND t.status = ? AND t.pending_mutation IS NULL)';
interface IntentRow {
  installation_id: string;
  tenant_id: string;
  id: string;
  incident_id: string;
  marker: string;
  configuration_json: string;
  request_json: string;
  state: JsmIntent['state'];
  version: number;
  attempts: number;
  reconciliations: number;
  due_at: string | null;
  lease_token: string | null;
  lease_until: string | null;
  issue_id: string | null;
  issue_key: string | null;
  reason: JsmIntent['reason'];
  audit_json: string;
}
const scope = (ctx: TenantContext) => [ctx.installationId, ctx.tenantId];
const scopeValue = ({ installationId, tenantId }: TenantContext) => ({
  installationId,
  tenantId,
});
const parentScope = (ctx: TenantContext) => [
  ctx.tenantId,
  ctx.installationId,
  'active',
];

function safeRequest(
  config: JsmConfiguration,
  marker: string,
  input: unknown,
): JsmRequest {
  const v = object(input),
    values = object(v.requestFieldValues);
  const keys = [
    'summary',
    'description',
    'priority',
    ...Object.values(config.fields),
  ];
  if (
    !closed(v, ['serviceDeskId', 'requestTypeId', 'requestFieldValues']) ||
    v.serviceDeskId !== config.serviceDeskId ||
    v.requestTypeId !== config.requestTypeId ||
    !closed(values, keys) ||
    values[config.fields.marker] !== marker
  )
    throw new JsmError('INVALID');
  const priorityValue = object(values.priority);
  if (!closed(priorityValue, ['id'])) throw new JsmError('INVALID');
  const priority = identifier(priorityValue.id);
  if (!Object.values(config.priorityIds).includes(priority))
    throw new JsmError('INVALID');
  const warning = utc(values[config.fields.warning]),
    deadline = utc(values[config.fields.deadline]);
  if (warning >= deadline) throw new JsmError('INVALID');
  return {
    serviceDeskId: config.serviceDeskId,
    requestTypeId: config.requestTypeId,
    requestFieldValues: {
      summary: text(values.summary, 200),
      description: text(values.description, 4000),
      priority: { id: priority },
      [config.fields.marker]: marker,
      [config.fields.warning]: warning,
      [config.fields.deadline]: deadline,
      [config.fields.policy]: uuid(values[config.fields.policy]),
    },
  };
}

function envelope(intent: JsmIntent): string {
  return JSON.stringify({
    policy: controlledPolicy,
    installationId: intent.installationId,
    tenantId: intent.tenantId,
    incidentId: intent.incidentId,
    intentId: intent.id,
    marker: intent.marker,
    configuration: intent.configuration,
    request: intent.request,
  });
}

function json(raw: string, max: number, bytes = false): unknown {
  if (
    typeof raw !== 'string' ||
    (bytes ? Buffer.byteLength(raw, 'utf8') : raw.length) > max
  )
    throw new JsmError('INVALID');
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new JsmError('INVALID');
  }
}

function closed(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const failures = ['CONFIGURATION', 'RATE_LIMITED', 'AMBIGUOUS'];
const hex = (value: string) =>
  Buffer.from(value, 'utf8').toString('hex').toUpperCase();
const nullableHex = (value: string | null) =>
  value === null ? '-' : hex(value);
const isWorking = (state: JsmIntent['state']) =>
  state === 'sending' || state === 'reconciling';
const canReconcile = (state: JsmIntent['state']) =>
  isWorking(state) || state === 'ambiguous';

function validateControlledState(intent: JsmIntent): void {
  const {
    state,
    version,
    attempts,
    reconciliations,
    leaseUntil,
    dueAt,
    issue,
    reason,
  } = intent;
  const initial =
    state === 'prepared' && version === 1 && reconciliations === 0 && !reason;
  const work =
    (state === 'sending' && version === 2 && reconciliations === 0) ||
    (state === 'reconciling' && reconciliations > 0);
  const settled =
    (state === 'linked' && !reason) ||
    (state === 'ambiguous' &&
      reason === 'AMBIGUOUS' &&
      reconciliations < maxControlledReconciliations) ||
    (state === 'manual_review' &&
      (reason === 'AMBIGUOUS'
        ? reconciliations > 0
        : reason !== null && reconciliations === 0));
  const claims = 1 + reconciliations;
  if (
    dueAt !== null ||
    (state === 'linked') !== (issue !== null) ||
    !(
      (attempts === 0 && initial && !leaseUntil) ||
      (attempts === 1 &&
        version <= 1 + 2 * claims &&
        ((work &&
          !!leaseUntil &&
          !reason &&
          version >= 1 + claims &&
          version <= 2 * claims) ||
          (settled && !leaseUntil && version >= 2 + claims)))
    )
  )
    throw new JsmError('INVALID');
}

function validateLegacyState(intent: JsmIntent): void {
  const { state, attempts, reconciliations, version, dueAt, reason } = intent;
  if (state === 'prepared') {
    if (version !== 1 || attempts || reconciliations || dueAt || reason)
      throw new JsmError('INVALID');
    return;
  }
  const claims = attempts + reconciliations;
  const working = isWorking(state);
  // Each earlier send needed a settled retry; expired read claims may have no settlement.
  const minimumVersion = 2 * attempts + reconciliations + (working ? 0 : 1);
  if (
    attempts === 0 ||
    (state === 'reconciling' && reconciliations === 0) ||
    ((state === 'sending' || state === 'retry_wait') &&
      reconciliations !== 0) ||
    version < minimumVersion ||
    version > 2 * claims + (working ? 0 : 1) ||
    (working && dueAt !== null) ||
    (state === 'retry_wait' && (reason !== 'RATE_LIMITED' || dueAt === null)) ||
    (state === 'linked' && (reason !== null || dueAt !== null)) ||
    (!working && state !== 'linked' && reason === null)
  )
    throw new JsmError('INVALID');
}

// The write sees the same scoped parents and exact row state that were validated.
// '-' cannot be the HEX of any non-NULL value.
const intentParents = `${parent} AND EXISTS (SELECT 1 FROM incidents i WHERE i.installation_id = ? AND i.tenant_id = ? AND i.id = ?)`;
const selectedFence = `installation_id = ? AND tenant_id = ? AND incident_id = ? AND id = ? AND version = ?
  AND HEX(marker) = ? AND HEX(request_json) = ? AND HEX(configuration_json) = ? AND HEX(audit_json) = ?
  AND state = ? AND attempts = ? AND reconciliations = ?
  AND (CASE WHEN lease_token IS NULL THEN '-' ELSE HEX(lease_token) END) = ?
  AND (CASE WHEN lease_until IS NULL THEN '-' ELSE HEX(lease_until) END) = ?
  AND (CASE WHEN due_at IS NULL THEN '-' ELSE HEX(due_at) END) = ?
  AND (CASE WHEN issue_id IS NULL THEN '-' ELSE HEX(issue_id) END) = ?
  AND (CASE WHEN issue_key IS NULL THEN '-' ELSE HEX(issue_key) END) = ?
  AND (CASE WHEN reason IS NULL THEN '-' ELSE HEX(reason) END) = ?
  AND ${intentParents}`;
const intentParentScope = (ctx: TenantContext, incidentId: string) => [
  ...parentScope(ctx),
  ...scope(ctx),
  incidentId,
];
const fence = (ctx: TenantContext, row: IntentRow) => [
  ...scope(ctx),
  row.incident_id,
  row.id,
  row.version,
  hex(row.marker),
  hex(row.request_json),
  hex(row.configuration_json),
  hex(row.audit_json),
  row.state,
  row.attempts,
  row.reconciliations,
  nullableHex(row.lease_token),
  nullableHex(row.lease_until),
  nullableHex(row.due_at),
  nullableHex(row.issue_id),
  nullableHex(row.issue_key),
  nullableHex(row.reason),
  ...intentParentScope(ctx, row.incident_id),
];

type Settlement = Parameters<JsmRepository['settle']>[3];
type Mode = 'create' | 'reconcile';
type Lane = AdmissionIntent['admission'];
type AuditEntry = { at: string; state: Settlement['state']; version: number };
const settlementStates: readonly string[] = [
  'retry_wait',
  'ambiguous',
  'linked',
  'manual_review',
];
const leaseDeadline = "STR_TO_DATE(lease_until, '%Y-%m-%dT%H:%i:%s.%fZ')";
// The database samples UTC when executing the statement, not when JS dispatches it.
const settlementLease = {
  live: `${leaseDeadline} > UTC_TIMESTAMP(3)`,
  expired: `(lease_until IS NULL OR ${leaseDeadline} <= UTC_TIMESTAMP(3))`,
};

function checkedAudit(row: IntentRow, lane: Lane): AuditEntry[] {
  try {
    const raw = json(row.audit_json, 4096, true);
    if (!Array.isArray(raw) || raw.length > 16) throw new JsmError('INVALID');
    const entries: AuditEntry[] = [];
    let lastVersion = 1;
    for (const item of raw) {
      const entry = object(item);
      const { state } = entry;
      const version = integer(entry.version, row.version, 3);
      if (
        !closed(entry, ['at', 'state', 'version']) ||
        typeof state !== 'string' ||
        !settlementStates.includes(state) ||
        version < lastVersion + 2 ||
        (version === row.version && state !== row.state) ||
        (version < row.version &&
          (state === 'manual_review' || state === 'linked')) ||
        (lane === controlledPolicy && state === 'retry_wait')
      )
        throw new JsmError('INVALID');
      entries.push({
        at: utc(entry.at),
        state: state as Settlement['state'],
        version,
      });
      lastVersion = version;
    }
    if (settlementStates.includes(row.state) && lastVersion !== row.version)
      throw new JsmError('INVALID');

    if (lane === 'legacy') {
      const { attempts, reconciliations, version, state } = row;
      const settlements = version - 1 - attempts - reconciliations;
      const requiredRetries =
        state === 'retry_wait' ? attempts : Math.max(0, attempts - 1);
      // Older exhausted retry rows can enter reconciliation at the cap, never another send.
      const allowedRetries =
        attempts === 3 && reconciliations > 0 ? attempts : requiredRetries;
      if (
        entries.length !== settlements ||
        entries.length < requiredRetries ||
        entries.some((entry, index) =>
          entry.state === 'retry_wait'
            ? index >= allowedRetries || entry.version !== 2 * index + 3
            : index < requiredRetries,
        )
      )
        throw new JsmError('INVALID');
    }

    const latest = entries.at(-1);
    if (
      row.state === 'retry_wait' &&
      latest &&
      row.due_at !== null &&
      row.due_at <= latest.at
    )
      throw new JsmError('INVALID');
    return entries;
  } catch {
    throw new JsmError('UNAVAILABLE');
  }
}

function safeIssue(id: unknown, key: unknown) {
  if (
    typeof key !== 'string' ||
    !/^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,19}$/.test(key)
  )
    throw new JsmError('INVALID');
  return { id: identifier(id), key };
}

function validateSettlement(result: Settlement): void {
  if (result.state === 'linked') {
    if (!result.issue || result.reason !== null || result.dueAt !== null)
      throw new JsmError('INVALID');
    safeIssue(result.issue.id, result.issue.key);
  } else if (
    result.issue !== null ||
    !result.reason ||
    !failures.includes(result.reason) ||
    !['retry_wait', 'ambiguous', 'manual_review'].includes(result.state)
  )
    throw new JsmError('INVALID');
  if (
    result.state === 'retry_wait' &&
    (result.reason !== 'RATE_LIMITED' || result.dueAt === null)
  )
    throw new JsmError('INVALID');
  if (result.dueAt !== null) utc(result.dueAt);
}

export class SqlJsmRepository
  implements JsmRepository, ControlledJsmRepository
{
  constructor(
    private readonly db: SqlDriver,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly environment: InstallationEnvironment = 'DEVELOPMENT',
  ) {}
  private async read<T>(query: string, params: Scalar[]): Promise<T[]> {
    try {
      return await this.db.rows<T>(query, params);
    } catch {
      throw new JsmError('UNAVAILABLE');
    }
  }
  private async write(query: string, params: Scalar[]): Promise<number> {
    try {
      return await this.db.write(query, params);
    } catch (error) {
      throw new JsmError(
        error instanceof InventoryError && error.code === 'CONFLICT'
          ? 'CONFLICT'
          : 'UNAVAILABLE',
      );
    }
  }
  private async ready(ctx: TenantContext): Promise<void> {
    text(ctx.installationId, 255);
    uuid(ctx.tenantId);
    const rows = await this.db
      .rows<{ ready: number }>(
        `SELECT j.ready FROM jsm_schema_state j JOIN incident_schema_state s ON s.installation_id = j.installation_id JOIN monitoring_schema_state m ON m.installation_id = j.installation_id JOIN installation_metadata i ON i.installation_id = j.installation_id WHERE j.installation_id = ? AND j.schema_version = 4 AND j.ready = 1 AND s.schema_version = 3 AND s.ready = 1 AND m.schema_version = 2 AND m.ready = 1 AND i.schema_version = 1 AND i.readiness = ? AND i.environment = ? AND ${parent}`,
        [ctx.installationId, 'ready', this.environment, ...parentScope(ctx)],
      )
      .catch(() => {
        throw new JsmError('NOT_READY');
      });
    if (rows.length !== 1 || rows[0]?.ready !== 1)
      throw new JsmError('NOT_READY');
  }
  async incident(ctx: TenantContext, id: string): Promise<JsmIncident | null> {
    await this.ready(ctx);
    const row = await this.incidentRow(ctx, uuid(id));
    return row ? this.projectIncident(ctx, id, row) : null;
  }
  private async incidentRow(ctx: TenantContext, id: string) {
    const rows = await this.read<{ snapshot_json: string; version: number }>(
      'SELECT snapshot_json, version FROM incidents WHERE installation_id = ? AND tenant_id = ? AND id = ?',
      [...scope(ctx), id],
    );
    return rows[0];
  }
  private projectIncident(
    ctx: TenantContext,
    id: string,
    row: { snapshot_json: string },
  ): JsmIncident | null {
    try {
      const v = object(JSON.parse(row.snapshot_json));
      bound(ctx, {
        installationId: text(v.installationId, 255),
        tenantId: uuid(v.tenantId),
      });
      if (uuid(v.id) !== id) throw new JsmError('DENIED');
      const decision = object(v.sla);
      if (decision.kind !== 'selected') return null;
      const sla = object(decision.snapshot);
      const priority = sla.priority;
      if (priority !== 'P1' && priority !== 'P2' && priority !== 'P3')
        throw new JsmError('INVALID');
      const warningAt = utc(sla.warningAt),
        deadlineAt = utc(sla.deadlineAt);
      if (warningAt >= deadlineAt) throw new JsmError('INVALID');
      if (
        v.classification !== undefined &&
        classification(v.classification).sourceSeverity !== sla.severity
      )
        throw new JsmError('INVALID');
      const impact = object(v.impact);
      const ids = (input: unknown): string[] => {
        if (!Array.isArray(input) || input.length > 1000)
          throw new JsmError('INVALID');
        const values = input.map(uuid);
        if (new Set(values).size !== values.length)
          throw new JsmError('INVALID');
        return values;
      };
      const customers = ids(impact.affectedCustomerIds),
        potentialCustomers = ids(impact.potentiallyAffectedCustomerIds),
        services = ids(impact.affectedServiceIds),
        potentialServices = ids(impact.potentiallyAffectedServiceIds);
      if (
        !['known', 'unknown'].includes(impact.confidence as string) ||
        !['COMPLETE', 'INCOMPLETE_INVENTORY', 'UNKNOWN_FAILOVER'].includes(
          impact.reason as string,
        ) ||
        customers.some((value) => !potentialCustomers.includes(value)) ||
        services.some((value) => !potentialServices.includes(value))
      )
        throw new JsmError('INVALID');
      const context = `Site ${uuid(impact.siteId)}; uplink ${uuid(impact.uplinkId)}; carrier ${uuid(impact.carrierId)}. Impact ${impact.confidence} (${impact.reason}); confirmed customers ${customers.length}, potential customers ${potentialCustomers.length}; confirmed services ${services.length}, potential services ${potentialServices.length}.`;
      return {
        installationId: ctx.installationId,
        tenantId: ctx.tenantId,
        id,
        summary: `Light House synthetic incident ${id}`,
        description: `Synthetic monitoring incident. ${context} Original occurrence: ${utc(v.occurredAt)}. Policy revision: ${integer(sla.policyVersion)}. Operational restoration requires explicit validation.`,
        ...(v.classification === undefined
          ? {}
          : { classification: classification(v.classification) }),
        priority,
        warningAt,
        deadlineAt,
        policyVersionId: uuid(sla.policyId),
      };
    } catch (error) {
      if (error instanceof JsmError) throw error;
      throw new JsmError('INVALID');
    }
  }
  async configuration(ctx: TenantContext): Promise<JsmConfiguration | null> {
    await this.ready(ctx);
    const row = await this.configurationRow(ctx);
    return row ? this.projectConfiguration(ctx, row) : null;
  }
  private async configurationRow(ctx: TenantContext) {
    const rows = await this.read<{
      configuration_json: string;
      version: number;
    }>(
      'SELECT configuration_json, version FROM jsm_configuration WHERE installation_id = ? AND tenant_id = ?',
      scope(ctx),
    );
    return rows[0];
  }
  private projectConfiguration(
    ctx: TenantContext,
    row: { configuration_json: string; version: number },
  ): JsmConfiguration {
    const checked = configuration(
      ctx,
      json(row.configuration_json, 4096, true),
    );
    if (checked.version !== row.version) throw new JsmError('INVALID');
    return checked;
  }
  async saveConfiguration(
    ctx: TenantContext,
    config: JsmConfiguration,
    expected: number,
    protectPrepared = false,
  ): Promise<boolean> {
    await this.ready(ctx);
    const value = configuration(ctx, config);
    integer(expected, 2147483646, 0);
    if (value.version !== expected + 1) throw new JsmError('CONFLICT');
    const json = JSON.stringify(value);
    if (expected === 0) {
      try {
        return (
          (await this.write(
            `INSERT INTO jsm_configuration (installation_id, tenant_id, version, configuration_json) SELECT ?, ?, ?, ? WHERE ${parent}`,
            [...scope(ctx), value.version, json, ...parentScope(ctx)],
          )) === 1
        );
      } catch (error) {
        if (error instanceof JsmError && error.code === 'CONFLICT')
          return false;
        throw new JsmError('UNAVAILABLE');
      }
    }
    const preparedGuard = protectPrepared
      ? ` AND NOT EXISTS (SELECT 1 FROM jsm_intents j WHERE j.installation_id = jsm_configuration.installation_id AND j.tenant_id = jsm_configuration.tenant_id AND j.state = 'prepared' AND j.attempts = 0 AND j.request_json LIKE ?)`
      : '';
    return (
      (await this.write(
        `UPDATE jsm_configuration SET version = ?, configuration_json = ? WHERE installation_id = ? AND tenant_id = ? AND version = ? AND ${parent}${preparedGuard}`,
        [
          value.version,
          json,
          ...scope(ctx),
          expected,
          ...parentScope(ctx),
          ...(protectPrepared ? [`{"policy":"${controlledPolicy}",%`] : []),
        ],
      )) === 1
    );
  }
  private project(ctx: TenantContext, row: IntentRow): AdmissionIntent {
    try {
      bound(ctx, {
        installationId: row.installation_id,
        tenantId: row.tenant_id,
      });
      const id = uuid(row.id);
      const incidentId = uuid(row.incident_id);
      const config = configuration(
        ctx,
        json(row.configuration_json, 4096, true),
      );
      const raw = object(json(row.request_json, 8192));
      const admitted = Object.hasOwn(raw, 'policy');
      const checked: AdmissionIntent = {
        ...scopeValue(ctx),
        id,
        incidentId,
        marker: row.marker,
        admission: admitted ? controlledPolicy : 'legacy',
        configuration: config,
        request: safeRequest(config, row.marker, admitted ? raw.request : raw),
        state: row.state,
        version: integer(row.version),
        attempts: integer(row.attempts, 3, 0),
        reconciliations: integer(row.reconciliations, 3, 0),
        dueAt: row.due_at === null ? null : utc(row.due_at),
        leaseUntil: row.lease_until === null ? null : utc(row.lease_until),
        issue:
          row.issue_id === null ? null : safeIssue(row.issue_id, row.issue_key),
        reason: row.reason,
      };
      if (
        row.marker !== `light-house-${id}` ||
        ![
          'prepared',
          'sending',
          'reconciling',
          'retry_wait',
          'ambiguous',
          'linked',
          'manual_review',
        ].includes(row.state) ||
        (row.reason !== null && !failures.includes(row.reason)) ||
        (row.issue_id === null) !== (row.issue_key === null) ||
        (row.state === 'linked') !== (checked.issue !== null) ||
        (row.lease_token === null) !== (checked.leaseUntil === null) ||
        isWorking(row.state) !== (row.lease_token !== null)
      )
        throw new JsmError('INVALID');
      if (row.lease_token !== null) uuid(row.lease_token);

      if (admitted) {
        // A single canonical encoding rejects unknown versions, extra/duplicate keys,
        // and any mismatch between the scoped columns and the admitted snapshot.
        if (
          config.formatVersion !== 2 ||
          Buffer.byteLength(row.request_json, 'utf8') > 8192 ||
          row.request_json !== envelope(checked) ||
          row.configuration_json !== JSON.stringify(config)
        )
          throw new JsmError('INVALID');
        validateControlledState(checked);
      } else validateLegacyState(checked);
      return checked;
    } catch (error) {
      if (error instanceof JsmError) throw error;
      throw new JsmError('INVALID');
    }
  }

  private async byIncident(
    ctx: TenantContext,
    incidentId: string,
  ): Promise<AdmissionIntent | null> {
    const rows = await this.read<IntentRow>(
      'SELECT * FROM jsm_intents WHERE installation_id = ? AND tenant_id = ? AND incident_id = ?',
      [...scope(ctx), incidentId],
    );
    return rows[0] ? this.project(ctx, rows[0]) : null;
  }

  private async byId(
    ctx: TenantContext,
    id: string,
    incidentId?: string,
  ): Promise<IntentRow | undefined> {
    const rows = await this.read<IntentRow>(
      `SELECT * FROM jsm_intents WHERE installation_id = ? AND tenant_id = ? AND id = ?${incidentId === undefined ? '' : ' AND incident_id = ?'}`,
      [
        ...scope(ctx),
        uuid(id),
        ...(incidentId === undefined ? [] : [uuid(incidentId)]),
      ],
    );
    return rows[0];
  }

  async existingIntent(
    ctx: TenantContext,
    incidentId: string,
  ): Promise<AdmissionIntent | null> {
    await this.ready(ctx);
    return this.byIncident(ctx, uuid(incidentId));
  }

  async ensure(ctx: TenantContext, intent: JsmIntent): Promise<JsmIntent> {
    return this.ensureInLane(ctx, intent, 'legacy');
  }

  async ensureAdmitted(
    ctx: TenantContext,
    intent: JsmIntent,
  ): Promise<AdmissionIntent> {
    return this.ensureInLane(ctx, intent, controlledPolicy);
  }

  private async ensureInLane(
    ctx: TenantContext,
    intent: JsmIntent,
    lane: Lane,
  ): Promise<AdmissionIntent> {
    await this.ready(ctx);
    bound(ctx, intent);
    const admitted = lane === controlledPolicy;
    const config = configuration(ctx, intent.configuration);
    const id = uuid(intent.id);
    const incidentId = uuid(intent.incidentId);
    if (
      intent.marker !== `light-house-${id}` ||
      intent.state !== 'prepared' ||
      intent.version !== 1 ||
      intent.attempts !== 0 ||
      intent.reconciliations !== 0 ||
      intent.issue !== null ||
      intent.dueAt !== null ||
      intent.leaseUntil !== null ||
      intent.reason !== null
    )
      throw new JsmError('INVALID');

    const snapshot = safeRequest(config, intent.marker, intent.request);
    const configJson = JSON.stringify(config);
    const requestJson = admitted
      ? envelope({ ...intent, configuration: config, request: snapshot })
      : JSON.stringify(snapshot);
    if (
      Buffer.byteLength(configJson, 'utf8') > 4096 ||
      (admitted ? Buffer.byteLength(requestJson, 'utf8') : requestJson.length) >
        8192
    )
      throw new JsmError('INVALID');

    let guard = '';
    let evidence: Scalar[] = [];
    if (admitted) {
      const existing = await this.byIncident(ctx, incidentId);
      if (existing) return existing;
      const rawIncident = await this.incidentRow(ctx, incidentId);
      const current = await this.configurationRow(ctx);
      if (!rawIncident || !current || config.formatVersion !== 2)
        throw new JsmError('NOT_READY');
      const incident = this.projectIncident(ctx, incidentId, rawIncident);
      if (
        !incident ||
        JSON.stringify(this.projectConfiguration(ctx, current)) !==
          configJson ||
        JSON.stringify(
          safeRequest(
            config,
            intent.marker,
            request(config, incident, intent.marker),
          ),
        ) !== JSON.stringify(snapshot)
      ) {
        const winner = await this.byIncident(ctx, incidentId);
        if (winner) return winner;
        throw new JsmError('CONFLICT');
      }
      guard = ` AND version = ? AND EXISTS (SELECT 1 FROM jsm_configuration c WHERE c.installation_id = ? AND c.tenant_id = ? AND c.version = ? AND HEX(c.configuration_json) = ?)`;
      evidence = [
        integer(rawIncident.version),
        ...scope(ctx),
        current.version,
        hex(current.configuration_json),
      ];
    }

    try {
      await this.write(
        `INSERT INTO jsm_intents (installation_id, tenant_id, id, incident_id, marker, configuration_json, request_json, state, version, attempts, reconciliations, due_at, lease_token, lease_until, issue_id, issue_key, reason, audit_json) SELECT ?, ?, ?, ?, ?, ?, ?, 'prepared', 1, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, '[]' FROM incidents WHERE installation_id = ? AND tenant_id = ? AND id = ? AND ${parent}${guard}`,
        [
          ...scope(ctx),
          id,
          incidentId,
          intent.marker,
          configJson,
          requestJson,
          ...scope(ctx),
          incidentId,
          ...parentScope(ctx),
          ...evidence,
        ],
      );
    } catch (error) {
      if (!(error instanceof JsmError && error.code === 'CONFLICT'))
        throw new JsmError('UNAVAILABLE');
    }
    const winner = await this.byIncident(ctx, incidentId);
    if (!winner) throw new JsmError('CONFLICT');
    return winner;
  }

  async claim(
    ctx: TenantContext,
    id: string,
    expected: number,
    token: string,
    now: string,
    until: string,
    mode: Mode,
  ): Promise<JsmIntent | null> {
    return this.claimInLane(
      ctx,
      { id, version: expected },
      token,
      now,
      until,
      mode,
      'legacy',
    );
  }

  async claimAdmitted(
    ctx: TenantContext,
    intent: IntentVersion,
    token: string,
    now: string,
    until: string,
    mode: Mode,
    authority?: ControlledDispatchAuthority,
  ): Promise<ControlledClaim | null> {
    uuid(intent.incidentId);
    const won = await this.claimInLane(
      ctx,
      intent,
      token,
      now,
      until,
      mode,
      controlledPolicy,
      authority,
    );
    return won ? { intent: won, token } : null;
  }

  private async claimInLane(
    ctx: TenantContext,
    expected: Omit<IntentVersion, 'incidentId'> & { incidentId?: string },
    token: string,
    now: string,
    until: string,
    mode: Mode,
    lane: Lane,
    authority?: ControlledDispatchAuthority,
  ): Promise<AdmissionIntent | null> {
    await this.ready(ctx);
    uuid(token);
    integer(expected.version, 2147483646);
    utc(now);
    utc(until);
    const create = mode === 'create';
    if (
      (!create && mode !== 'reconcile') ||
      until <= now ||
      Date.parse(until) - Date.parse(now) > 60_000
    )
      throw new JsmError('INVALID');

    const row = await this.byId(ctx, expected.id, expected.incidentId);
    if (!row) return null;
    const selected = this.project(ctx, row);
    const { attempts, reconciliations, state, dueAt, leaseUntil } = selected;
    const admitted = lane === controlledPolicy;
    const eligible = create
      ? admitted
        ? state === 'prepared' && attempts === 0
        : (state === 'prepared' || state === 'retry_wait') && attempts < 3
      : (canReconcile(state) ||
          (!admitted && state === 'retry_wait' && attempts >= 3)) &&
        reconciliations < maxControlledReconciliations &&
        (!admitted || attempts === 1);
    if (
      selected.admission !== lane ||
      selected.version !== expected.version ||
      !eligible ||
      (leaseUntil && leaseUntil > now) ||
      (dueAt && dueAt > now)
    )
      return null;

    checkedAudit(row, lane);
    const dispatch = this.dispatchGuard(
      ctx,
      selected.incidentId,
      create,
      authority,
    );
    const nextState = create ? 'sending' : 'reconciling';
    const count = await this.write(
      `UPDATE jsm_intents SET state = ?, version = version + 1, attempts = attempts + ?, reconciliations = reconciliations + ?, lease_token = ?, lease_until = ?, due_at = NULL, reason = ? WHERE ${selectedFence} AND (lease_until IS NULL OR lease_until <= ?) AND (due_at IS NULL OR due_at <= ?)${dispatch.query}`,
      [
        nextState,
        create ? 1 : 0,
        create ? 0 : 1,
        token,
        until,
        admitted ? null : selected.reason,
        ...fence(ctx, row),
        now,
        now,
        ...dispatch.params,
      ],
    );
    if (count !== 1) return null;

    const won = await this.claimRow(
      ctx,
      {
        id: selected.id,
        incidentId: selected.incidentId,
        version: expected.version + 1,
      },
      token,
    );
    if (
      !won ||
      won.lease_token !== token ||
      won.lease_until !== until ||
      won.version !== expected.version + 1 ||
      won.state !== nextState ||
      won.attempts !== attempts + (create ? 1 : 0) ||
      won.reconciliations !== reconciliations + (create ? 0 : 1) ||
      won.request_json !== row.request_json ||
      won.configuration_json !== row.configuration_json ||
      won.audit_json !== row.audit_json
    )
      return null;
    return this.project(ctx, won);
  }

  private async claimRow(
    ctx: TenantContext,
    { id, incidentId, version }: IntentVersion,
    token: string,
    dispatch = { query: '', params: [] as Scalar[] },
  ): Promise<IntentRow | undefined> {
    const rows = await this.read<IntentRow>(
      `SELECT * FROM jsm_intents WHERE installation_id = ? AND tenant_id = ? AND incident_id = ? AND id = ? AND lease_token = ? AND version = ? AND ${intentParents}${dispatch.query}`,
      [
        ...scope(ctx),
        uuid(incidentId),
        uuid(id),
        uuid(token),
        integer(version),
        ...intentParentScope(ctx, incidentId),
        ...dispatch.params,
      ],
    );
    return rows[0];
  }

  private dispatchGuard(
    ctx: TenantContext,
    incidentId: string,
    create: boolean,
    authority?: ControlledDispatchAuthority,
  ) {
    if (!authority) return { query: '', params: [] };
    if (ctx.actor.kind !== 'atlassian-user') throw new JsmError('DENIED');
    const currentConfiguration = create
      ? ' AND EXISTS (SELECT 1 FROM jsm_configuration c WHERE c.installation_id = jsm_intents.installation_id AND c.tenant_id = jsm_intents.tenant_id AND HEX(c.configuration_json) = HEX(jsm_intents.configuration_json))'
      : '';
    return {
      query: ` AND STR_TO_DATE(?, '%Y-%m-%dT%H:%i:%s.%fZ') > UTC_TIMESTAMP(3) AND EXISTS (SELECT 1 FROM tenant_memberships m JOIN installation_metadata meta ON meta.installation_id = jsm_intents.installation_id WHERE m.tenant_id = jsm_intents.tenant_id AND m.account_id = ? AND m.version = ? AND m.status = 'active' AND m.role = 'admin' AND meta.environment = ? AND meta.readiness = 'ready' AND meta.schema_version = 1 AND (m.expires_at IS NULL OR STR_TO_DATE(m.expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') > UTC_TIMESTAMP(3))) AND EXISTS (SELECT 1 FROM incidents i JOIN monitoring_sources s ON s.installation_id = i.installation_id AND s.tenant_id = i.tenant_id AND s.id = i.source_id WHERE i.installation_id = jsm_intents.installation_id AND i.tenant_id = jsm_intents.tenant_id AND i.id = ? AND s.id = ? AND s.status = 'active')${currentConfiguration}`,
      params: [
        utc(authority.expiresAt),
        text(ctx.actor.accountId, 128),
        integer(authority.grantVersion),
        this.environment,
        uuid(incidentId),
        uuid(authority.sourceId),
      ],
    };
  }

  private async admittedClaimRow(
    ctx: TenantContext,
    claim: ControlledClaim,
    authority?: ControlledDispatchAuthority,
  ): Promise<IntentRow | undefined> {
    bound(ctx, claim.intent);
    const { state, leaseUntil } = claim.intent;
    const dispatch = this.dispatchGuard(
      ctx,
      claim.intent.incidentId,
      state === 'sending',
      authority,
    );
    const row = await this.claimRow(
      ctx,
      claim.intent,
      claim.token,
      authority
        ? {
            ...dispatch,
            query: ` AND ${settlementLease.live}${dispatch.query}`,
          }
        : dispatch,
    );
    if (
      !row ||
      row.state !== state ||
      !isWorking(row.state) ||
      row.lease_until !== leaseUntil
    )
      return undefined;
    const selected = this.project(ctx, row);
    return selected.admission === controlledPolicy &&
      claim.intent.admission === controlledPolicy &&
      selected.attempts === claim.intent.attempts &&
      selected.reconciliations === claim.intent.reconciliations &&
      row.request_json === envelope(claim.intent)
      ? row
      : undefined;
  }

  async liveClaim(
    ctx: TenantContext,
    claim: ControlledClaim,
    authority?: ControlledDispatchAuthority,
  ): Promise<AdmissionIntent | null> {
    await this.ready(ctx);
    // This single statement is the dispatch ordering point. A setup update or
    // revocation committed before it denies the old operation. A POST already
    // authorised here can still finish after a later replacement.
    const row = await this.admittedClaimRow(ctx, claim, authority);
    if (!row?.lease_until || row.lease_until <= utc(this.now())) return null;
    checkedAudit(row, controlledPolicy);
    return this.project(ctx, row);
  }

  async settle(
    ctx: TenantContext,
    id: string,
    token: string,
    result: Settlement,
  ): Promise<boolean> {
    await this.ready(ctx);
    uuid(token);
    validateSettlement(result);
    const row = await this.byId(ctx, id);
    if (
      !row ||
      row.lease_token !== token ||
      !isWorking(row.state) ||
      this.project(ctx, row).admission !== 'legacy'
    )
      return false;
    const now = utc(this.now());
    if (
      result.state === 'retry_wait' &&
      (row.state !== 'sending' || result.dueAt === null || result.dueAt <= now)
    )
      throw new JsmError('INVALID');
    return (
      !!row.lease_until &&
      row.lease_until > now &&
      this.applySettlement(
        ctx,
        row,
        result,
        now,
        'live',
        checkedAudit(row, 'legacy'),
      )
    );
  }

  async settleAdmitted(
    ctx: TenantContext,
    claim: ControlledClaim,
    result: ControlledSettlement,
  ): Promise<boolean> {
    await this.ready(ctx);
    const settlement = {
      state: result.state,
      issue: result.issue,
      reason: result.reason,
      dueAt: null,
    };
    validateSettlement(settlement);
    const row = await this.admittedClaimRow(ctx, claim);
    if (!row) return false;
    const now = utc(this.now());
    // Validate the next state before the same exact-row update used by the legacy lane.
    validateControlledState({
      ...this.project(ctx, row),
      ...settlement,
      version: row.version + 1,
      leaseUntil: null,
    });
    if (!row.lease_until || row.lease_until <= now) return false;
    const prior = checkedAudit(row, controlledPolicy);
    try {
      return await this.applySettlement(
        ctx,
        row,
        settlement,
        now,
        'live',
        prior,
      );
    } catch (error) {
      // The write may have committed. The caller must resume the same receipt.
      if (
        error instanceof JsmError &&
        (error.code === 'UNAVAILABLE' || error.code === 'CONFLICT')
      )
        return false;
      throw error;
    }
  }

  async exhaustAdmitted(
    ctx: TenantContext,
    expected: IntentVersion,
  ): Promise<ControlledExhaustion> {
    await this.ready(ctx);
    uuid(expected.incidentId);
    const row = await this.byId(ctx, expected.id, expected.incidentId);
    if (!row) return 'not-finalised';
    const selected = this.project(ctx, row);
    const now = utc(this.now());
    if (
      selected.admission !== controlledPolicy ||
      selected.version !== expected.version ||
      selected.attempts !== 1 ||
      selected.reconciliations !== maxControlledReconciliations ||
      selected.state !== 'reconciling'
    )
      return 'not-finalised';

    let prior: AuditEntry[];
    try {
      prior = checkedAudit(row, controlledPolicy);
    } catch (error) {
      if (!(error instanceof JsmError && error.code === 'UNAVAILABLE'))
        throw error;
      // Do not touch a damaged ledger. Only the DB can prove this exact scoped
      // receipt has expired; a failed read is not proof of expiry.
      const expired = await this.read<{ eligible: number }>(
        `SELECT 1 AS eligible FROM jsm_intents WHERE ${selectedFence} AND ${settlementLease.expired}`,
        fence(ctx, row),
      );
      return expired.length === 1
        ? 'expired-audit-unreadable'
        : 'not-finalised';
    }

    const saved = await this.applySettlement(
      ctx,
      row,
      {
        state: 'manual_review',
        issue: null,
        dueAt: null,
        reason: 'AMBIGUOUS',
      },
      now,
      'expired',
      prior,
    );
    return saved ? 'finalised' : 'not-finalised';
  }

  private async applySettlement(
    ctx: TenantContext,
    row: IntentRow,
    result: Settlement,
    now: string,
    lease: keyof typeof settlementLease,
    prior: AuditEntry[],
  ): Promise<boolean> {
    const audit = JSON.stringify([
      ...prior.slice(-15),
      {
        at: now,
        state: result.state,
        version: integer(row.version, 2147483646) + 1,
      },
    ]);
    if (audit.length > 4096) throw new JsmError('UNAVAILABLE');
    return (
      (await this.write(
        `UPDATE jsm_intents SET state = ?, version = version + 1, issue_id = ?, issue_key = ?, due_at = ?, reason = ?, audit_json = ?, lease_token = NULL, lease_until = NULL WHERE ${selectedFence} AND ${settlementLease[lease]}`,
        [
          result.state,
          result.issue?.id ?? null,
          result.issue?.key ?? null,
          result.dueAt,
          result.reason,
          audit,
          ...fence(ctx, row),
        ],
      )) === 1
    );
  }
}
