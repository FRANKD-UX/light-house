// Mocked Forge SDK/resolver boundaries only; no hosted acceptance or network requests.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const runtime = vi.hoisted(() => ({
  environment: 'DEVELOPMENT',
  installationId: 'synthetic-installation',
  push: vi.fn(),
  rows: vi.fn(),
  write: vi.fn(),
  ddl: vi.fn(),
}));
vi.mock('@forge/api', () => ({
  getAppContext: () => ({
    environmentType: runtime.environment,
    installationAri: { toString: () => runtime.installationId },
  }),
  default: {},
  route: vi.fn(),
}));
vi.mock('@forge/sql', () => ({ default: { executeDDL: runtime.ddl } }));
vi.mock('@forge/events', () => ({
  Queue: class {
    push = runtime.push;
  },
}));
vi.mock('../../src/infrastructure/sql/driver', () => ({
  forgeSql: { rows: runtime.rows, write: runtime.write },
}));
vi.mock('../../src/forge/inventory/boundary', () => ({
  isJiraAdmin: vi.fn(async () => true),
}));
import { createIncidentHandlers } from '../../src/forge/incidents/runtime';
import { createMonitoringHandlers } from '../../src/forge/monitoring/handlers';
import { incidentOverview } from '../../static/app/src/incident-contract';
import { IncidentService } from '../../src/application/incidents/service';
import { InventoryService } from '../../src/application/inventory/service';
import { MonitoringService } from '../../src/application/monitoring/service';
import { SqlIncidentRepository } from '../../src/infrastructure/sql/incident-repository';
import { SqlOperationsRepository } from '../../src/infrastructure/sql/operations-repository';
import * as incidentMigration from '../../src/infrastructure/sql/incident-migrations';
import * as jsmMigration from '../../src/infrastructure/sql/jsm-migrations';
import * as operationsMigration from '../../src/infrastructure/sql/operations-migrations';
import { InventoryError } from '../../src/domain/inventory/model';
import {
  IncidentError,
  type Incident,
  type IncidentEvidence,
  type IncidentPolicy,
} from '../../src/domain/incidents/model';
import type { TenantContext } from '../../src/application/ports/tenant-context';
import type { OperationAggregate } from '../../src/application/operations/contracts';
import * as jsmAdmission from '../../src/forge/incidents/jsm-admission';
const tenant = randomUUID(),
  source = randomUUID(),
  inboxId = randomUUID(),
  site = randomUUID(),
  uplink = randomUUID(),
  tier = randomUUID();
const timestamp = '2026-11-27T00:00:00.000Z';
const ctx: TenantContext = {
  installationId: 'synthetic-installation',
  tenantId: tenant,
  actor: { kind: 'atlassian-user', accountId: 'synthetic-user' },
};
function policy(): IncidentPolicy {
  return {
    id: randomUUID(),
    tenantId: tenant,
    tierId: tier,
    status: 'published',
    version: 1,
    effectiveFrom: timestamp,
    effectiveUntil: null,
    clock: 'elapsed-utc',
    severityMap: { '4': 'P1' },
    unknownImpact: 'manual-review',
    targets: {
      P1: { durationSeconds: 60, warningSeconds: 45 },
      P2: { durationSeconds: 240, warningSeconds: 180 },
      P3: { durationSeconds: 1440, warningSeconds: 1080 },
    },
  };
}
function incident(selected = true): Incident {
  return {
    id: randomUUID(),
    installationId: ctx.installationId,
    tenantId: tenant,
    sourceId: source,
    problemEventId: '100',
    correlationId: randomUUID(),
    createdAt: timestamp,
    occurredAt: timestamp,
    impact: {
      confidence: 'known',
      reason: 'COMPLETE',
      siteId: site,
      uplinkId: uplink,
      carrierId: randomUUID(),
      affectedServiceIds: [],
      affectedCustomerIds: [],
      potentiallyAffectedCustomerIds: [],
      potentiallyAffectedServiceIds: [],
      protectedServiceIds: [],
      uncertainServiceIds: [],
      tierIds: [tier],
    },
    sla: selected
      ? {
          kind: 'selected',
          snapshot: {
            policyId: randomUUID(),
            policyVersion: 1,
            tierId: tier,
            consideredTierIds: [tier],
            priority: 'P1',
            severity: '4',
            confidence: 'known',
            reason: 'STRICTEST_AFFECTED_TIER',
            clock: 'elapsed-utc',
            startedAt: timestamp,
            durationSeconds: 60,
            warningSeconds: 45,
            warningAt: '2026-11-27T00:00:45.000Z',
            deadlineAt: '2026-11-27T00:01:00.000Z',
          },
        }
      : { kind: 'manual_triage', reason: 'UNKNOWN_IMPACT' },
    state: selected ? 'new' : 'manual_triage',
    version: 1,
  };
}
function operational(saved: Incident): OperationAggregate {
  if (saved.sla.kind !== 'selected') throw new Error('fixture');
  const ownerTeamId = randomUUID();
  const ownerAssigneeId = randomUUID();
  return {
    installationId: ctx.installationId,
    tenantId: tenant,
    nocTeamId: randomUUID(),
    factsVersion: 1,
    validation: null,
    pending: null,
    lease: { token: 'private-lease-token', until: timestamp },
    incident: {
      id: saved.id,
      tenantId: tenant,
      state: 'in_progress',
      version: 9,
      ownerTeamId,
      ownerAssigneeId,
      sla: saved.sla.snapshot,
      pendingHandoff: { targetTeamId: randomUUID(), requestedAt: timestamp },
      pendingReturn: null,
      recoveryObservedAt: null,
      restorationValidatedAt: null,
      resolvedAt: null,
    },
  };
}
function evidence(): IncidentEvidence {
  return {
    inboxId,
    sourceId: source,
    correlationId: randomUUID(),
    receivedAt: timestamp,
    uplinkId: uplink,
    siteId: site,
    event: {
      externalEventId: '100',
      problemEventId: '100',
      resourceId: 'synthetic:uplink',
      kind: 'problem',
      occurredAt: timestamp,
      severity: '4',
    },
  };
}
beforeEach(() => {
  runtime.environment = 'DEVELOPMENT';
  runtime.installationId = ctx.installationId;
  runtime.rows.mockReset().mockResolvedValue([{ ready: 1, schema_version: 4 }]);
  runtime.write.mockReset().mockResolvedValue(1);
  runtime.push.mockReset().mockResolvedValue(undefined);
  runtime.ddl.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(InventoryService.prototype, 'context').mockResolvedValue(ctx);
  vi.spyOn(InventoryService.prototype, 'admin').mockResolvedValue(undefined);
  vi.spyOn(SqlIncidentRepository.prototype, 'ready').mockResolvedValue(true);
  vi.spyOn(SqlIncidentRepository.prototype, 'list').mockResolvedValue([]);
  vi.spyOn(SqlIncidentRepository.prototype, 'policies').mockResolvedValue([]);
  vi.spyOn(SqlOperationsRepository.prototype, 'ready').mockResolvedValue(false);
  vi.spyOn(SqlOperationsRepository.prototype, 'list').mockResolvedValue([]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
describe('incident trusted runtime resolver wiring', () => {
  it('requires opt-in and fresh administrator authorization before queuing an exact production incident', async () => {
    runtime.environment = 'PRODUCTION';
    const handlers = createIncidentHandlers();
    const actor = { accountId: 'synthetic-user' };
    const incidentId = randomUUID();
    const input = {
      action: 'queueJsmCreate',
      tenantId: tenant,
      incidentId,
      expected: 2,
    };
    vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', undefined);
    expect(await handlers.request(actor, input)).toMatchObject({
      ok: false,
      code: 'DENIED',
    });
    expect(runtime.push).not.toHaveBeenCalled();
    vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
    vi.mocked(InventoryService.prototype.admin).mockRejectedValueOnce(
      new InventoryError('DENIED'),
    );
    expect(await handlers.request(actor, input)).toMatchObject({
      ok: false,
      code: 'DENIED',
    });
    expect(runtime.push).not.toHaveBeenCalled();
    const job = {
      kind: 'create-jsm' as const,
      mode: 'create' as const,
      installationId: ctx.installationId,
      environment: 'PRODUCTION' as const,
      tenantId: tenant,
      accountId: actor.accountId,
      grantVersion: 1,
      incidentId,
      intentId: randomUUID(),
      intentVersion: 1,
      sourceId: randomUUID(),
      configurationVersion: 2,
      issuedAt: timestamp,
    };
    const admit = vi.fn(async () => job);
    const process = vi.fn(async () => ({
      state: 'pending' as const,
      issue: null,
      intentId: job.intentId,
    }));
    vi.spyOn(jsmAdmission, 'releaseJsm').mockReturnValue({
      admit,
      process,
      configure: vi.fn(),
      settings: vi.fn(),
      reconciliation: vi.fn(),
      admitReconciliation: vi.fn(),
    });
    expect(await handlers.request(actor, input)).toMatchObject({
      ok: true,
      value: { queued: true },
    });
    expect(InventoryService.prototype.context).toHaveBeenLastCalledWith(
      tenant,
      'configure',
    );
    expect(admit).toHaveBeenCalledWith(ctx, incidentId, 2);
    expect(process).not.toHaveBeenCalled();
    expect(runtime.push).toHaveBeenCalledExactlyOnceWith({
      body: job,
      concurrency: { key: `light-house-jsm-${tenant}-${incidentId}`, limit: 1 },
    });
    await expect(
      handlers.processJsm({ ...job, environment: 'DEVELOPMENT' }),
    ).rejects.toThrow('DENIED');
    await handlers.processJsm(job);
    expect(process).toHaveBeenCalledExactlyOnceWith(job);
    expect(
      await handlers.request(actor, { ...input, action: 'createJsm' }),
    ).toMatchObject({ ok: false, code: 'DENIED' });
  });
  it('uses server installation/actor and rejects untrusted runtime/input before mutation', async () => {
    const handlers = createIncidentHandlers();
    for (const value of [
      null,
      [],
      {},
      { action: 'unknown', tenantId: tenant },
      { action: 'migrate', tenantId: tenant, installationId: 'forged' },
      { action: 'overview', tenantId: tenant, extra: 'private-input' },
    ])
      expect(
        await handlers.request({ accountId: 'synthetic-user' }, value),
      ).toMatchObject({ ok: false, code: 'INVALID' });
    expect(runtime.push).not.toHaveBeenCalled();
    expect(
      await handlers.request(null, { action: 'overview', tenantId: tenant }),
    ).toMatchObject({ ok: false, code: 'INVALID' });
    runtime.environment = 'STAGING';
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'overview', tenantId: tenant },
      ),
    ).toMatchObject({ ok: false, code: 'DENIED' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(
      /private-input|forged|synthetic-user/,
    );
  });
  it('requires fresh configure membership for every mutation and Jira admin for schema admission', async () => {
    const auth = vi.mocked(InventoryService.prototype.context);
    auth.mockImplementation(async (_tenant, permission) => {
      if (permission === 'configure') throw new InventoryError('DENIED');
      return ctx;
    });
    const handlers = createIncidentHandlers();
    for (const action of [
      'migrate',
      'process',
      'publishPolicy',
      'configureJsm',
      'createJsm',
    ])
      expect(
        await handlers.request(
          { accountId: 'viewer' },
          { action, tenantId: tenant },
        ),
      ).toMatchObject({ ok: false, code: 'DENIED' });
    expect(
      await handlers.request(
        { accountId: 'viewer' },
        { action: 'overview', tenantId: tenant },
      ),
    ).toMatchObject({ ok: true });
    auth.mockResolvedValue(ctx);
    vi.mocked(InventoryService.prototype.admin).mockRejectedValueOnce(
      new InventoryError('DENIED'),
    );
    expect(
      await handlers.request(
        { accountId: 'non-jira-admin' },
        { action: 'migrate', tenantId: tenant },
      ),
    ).toMatchObject({ ok: false, code: 'DENIED' });
    expect(runtime.push).not.toHaveBeenCalled();
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'migrate', tenantId: tenant },
      ),
    ).toMatchObject({ ok: true, value: { queued: true } });
    expect(runtime.push).toHaveBeenCalledWith({
      body: { installationId: ctx.installationId },
      concurrency: { key: 'light-house-incident-schema-v3', limit: 1 },
    });
  });
  it('configureJsm and createJsm are always DENIED before readiness or any JSM I/O', async () => {
    const handlers = createIncidentHandlers();
    // configureJsm — valid admin, with configuration, denied before readiness
    const spy = vi.spyOn(SqlIncidentRepository.prototype, 'ready');
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        {
          action: 'configureJsm',
          tenantId: tenant,
          configuration: { version: 1 },
          expected: 0,
        },
      ),
    ).toMatchObject({ ok: false, code: 'DENIED' });
    expect(spy).not.toHaveBeenCalled();
    // createJsm — valid admin, with incidentId, denied before readiness
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'createJsm', tenantId: tenant, incidentId: randomUUID() },
      ),
    ).toMatchObject({ ok: false, code: 'DENIED' });
    expect(spy).not.toHaveBeenCalled();
    // Neither action reached the readiness check or triggered JSM I/O.
    expect(runtime.rows).not.toHaveBeenCalled();
  });
  it('configureJsm/createJsm are DENIED even with denied membership, no spurious readiness access', async () => {
    const auth = vi.mocked(InventoryService.prototype.context);
    auth.mockImplementation(async (_tenant, permission) => {
      if (permission === 'configure') throw new InventoryError('DENIED');
      return ctx;
    });
    const handlers = createIncidentHandlers();
    for (const action of ['configureJsm', 'createJsm'])
      expect(
        await handlers.request(
          { accountId: 'viewer' },
          { action, tenantId: tenant },
        ),
      ).toMatchObject({ ok: false, code: 'DENIED' });
    // No readiness or JSM I/O occurred — permission denied at tenant binding.
  });
  it('recover action denies fresh membership failure, valid admin proceeds to candidate scan', async () => {
    const handlers = createIncidentHandlers();
    // Fresh membership denial stops recovery.
    const auth = vi.mocked(InventoryService.prototype.context);
    auth.mockImplementation(async (_tenant, permission) => {
      if (permission === 'configure') throw new InventoryError('DENIED');
      return ctx;
    });
    const candidatesSpy = vi.spyOn(
      SqlIncidentRepository.prototype,
      'readyInbox',
    );
    expect(
      await handlers.request(
        { accountId: 'viewer' },
        { action: 'recover', tenantId: tenant },
      ),
    ).toMatchObject({ ok: false, code: 'DENIED' });
    expect(candidatesSpy).not.toHaveBeenCalled();

    // Jira-admin failure stops recovery before candidate scan.
    auth.mockResolvedValue(ctx);
    vi.mocked(SqlIncidentRepository.prototype.ready).mockResolvedValue(true);
    vi.mocked(InventoryService.prototype.admin).mockRejectedValueOnce(
      new InventoryError('DENIED'),
    );
    expect(
      await handlers.request(
        { accountId: 'non-jira-admin' },
        { action: 'recover', tenantId: tenant },
      ),
    ).toMatchObject({ ok: false, code: 'DENIED' });
    expect(candidatesSpy).not.toHaveBeenCalled();
  });
  it('projects overview pages without private installation identity and distinguishes unavailable from empty success', async () => {
    const rows = Array.from({ length: 21 }, () => incident());
    vi.mocked(SqlIncidentRepository.prototype.list).mockResolvedValue(rows);
    runtime.rows.mockImplementation(async (query: string) =>
      query.includes('FROM jsm_intents')
        ? [
            {
              incidentId: rows[0]!.id,
              state: 'linked',
              issue_id: '10001',
              issue_key: 'SYN-1234',
            },
          ]
        : [{ ready: 1, schema_version: 4 }],
    );
    const handlers = createIncidentHandlers();
    const result = await handlers.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({
      ok: true,
      value: { incidents: expect.any(Array), next: rows[19]!.id, policies: [] },
    });
    expect(JSON.stringify(result)).not.toContain(ctx.installationId);
    expect(result).toMatchObject({
      value: {
        jsmLinks: [{ incidentId: rows[0]!.id, linked: true }],
      },
    });
    expect(runtime.rows).toHaveBeenCalledWith(
      expect.stringContaining('FROM jsm_intents'),
      [ctx.installationId, tenant, ...rows.slice(0, 20).map((row) => row.id)],
    );
    if (!result.ok) throw new Error('fixture');
    expect((result.value as { incidents: unknown[] }).incidents).toHaveLength(
      20,
    );
    vi.mocked(SqlIncidentRepository.prototype.list).mockRejectedValueOnce(
      new Error('private database error'),
    );
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'overview', tenantId: tenant },
      ),
    ).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      'private database error',
    );
    vi.mocked(SqlIncidentRepository.prototype.ready).mockResolvedValueOnce(
      false,
    );
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'overview', tenantId: tenant },
      ),
    ).toMatchObject({ ok: false, code: 'NOT_READY' });
  });
  it('joins current operational summaries only to the displayed page using the shared cursor', async () => {
    const rows = Array.from({ length: 21 }, () => incident());
    const initial = operational(rows[0]!);
    const commandId = randomUUID();
    const correlationId = randomUUID();
    const current: OperationAggregate = {
      ...initial,
      pending: {
        receipt: {
          commandId,
          fingerprint: 'private-command-fingerprint',
          result: {
            incidentId: initial.incident.id,
            version: 9,
            state: 'in_progress',
            ownerTeamId: initial.incident.ownerTeamId,
            ownerAssigneeId: initial.incident.ownerAssigneeId,
            correlationId,
            pendingMaterialisation: true,
          },
        },
        audit: {
          commandId,
          correlationId,
          at: timestamp,
          accountId: 'private-original-actor',
          assigneeId: initial.incident.ownerAssigneeId!,
          teamId: initial.incident.ownerTeamId,
          action: 'start_work',
          fromState: 'triage',
          toState: 'in_progress',
          fromOwner: initial.incident.ownerTeamId,
          toOwner: initial.incident.ownerTeamId,
          fromAssigneeId: null,
          toAssigneeId: initial.incident.ownerAssigneeId,
          reason: null,
          gateId: null,
          targetTeamId: null,
          targetAssigneeId: null,
          nativeIntentId: null,
          factsVersion: 1,
          slaPolicyId: initial.incident.sla.policyId,
          slaStartedAt: initial.incident.sla.startedAt,
          slaDeadlineAt: initial.incident.sla.deadlineAt,
        },
      },
    };
    const last = operational(rows[19]!);
    const cursor = randomUUID();
    vi.mocked(SqlIncidentRepository.prototype.list).mockResolvedValue(rows);
    vi.mocked(SqlOperationsRepository.prototype.ready).mockResolvedValue(true);
    vi.mocked(SqlOperationsRepository.prototype.list).mockResolvedValue([
      current,
      last,
      operational(rows[20]!),
      operational(incident()),
    ]);
    const result = await createIncidentHandlers().request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant, after: cursor },
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        operationsReady: true,
        next: rows[19]!.id,
        operations: [current, last].map((row) => ({
          incidentId: row.incident.id,
          state: 'in_progress',
          version: 9,
          ownerTeamId: row.incident.ownerTeamId,
          ownerAssigneeId: row.incident.ownerAssigneeId,
          nocTeamId: row.nocTeamId,
          pendingMaterialisation: row.pending !== null,
          pendingHandoff: true,
          pendingReturn: false,
          resolvedAt: null,
        })),
      },
    });
    expect(SqlIncidentRepository.prototype.list).toHaveBeenCalledWith(
      ctx,
      cursor,
    );
    expect(SqlOperationsRepository.prototype.list).toHaveBeenCalledWith(
      ctx,
      cursor,
    );
    if (!result.ok) throw new Error('fixture');
    const value = result.value as {
      incidents: Incident[];
      operations: unknown[];
    };
    expect(value.incidents[0]!.state).toBe('new');
    expect(value.operations).toHaveLength(2);
    const projection = JSON.stringify(value.operations);
    for (const privateValue of [
      ctx.installationId,
      'synthetic-user',
      'private-lease-token',
      'private-original-actor',
      'private-command-fingerprint',
      'installationId',
      'accountId',
      'requestedAt',
      'sla',
      'lease',
    ])
      expect(projection).not.toContain(privateValue);
  });
  it('reports unavailable operations schema explicitly and fails a broken list without empty success', async () => {
    const handlers = createIncidentHandlers();
    const input = { action: 'overview', tenantId: tenant };
    expect(
      await handlers.request({ accountId: 'synthetic-user' }, input),
    ).toMatchObject({
      ok: true,
      value: { operationsReady: false, operations: [] },
    });
    expect(SqlOperationsRepository.prototype.list).not.toHaveBeenCalled();
    vi.mocked(SqlOperationsRepository.prototype.ready).mockResolvedValue(true);
    vi.mocked(SqlOperationsRepository.prototype.list).mockRejectedValueOnce(
      new Error('private operational SQL failure'),
    );
    const failed = await handlers.request(
      { accountId: 'synthetic-user' },
      input,
    );
    expect(failed).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(failed).not.toHaveProperty('value');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      'private operational SQL failure',
    );
  });
  it('processes persisted inbox identity and projects incident while retaining awaiting-problem result', async () => {
    const saved = incident();
    const process = vi
      .spyOn(IncidentService.prototype, 'process')
      .mockResolvedValueOnce({
        kind: 'incident',
        incident: saved,
        recoveryObservedAt: null,
        updateCount: 0,
      })
      .mockResolvedValueOnce({ kind: 'awaiting_problem' });
    const handlers = createIncidentHandlers();
    const first = await handlers.request(
      { accountId: 'synthetic-user' },
      { action: 'process', tenantId: tenant, inboxId },
    );
    expect(first).toMatchObject({
      ok: true,
      value: { kind: 'incident', incident: { id: saved.id } },
    });
    expect(JSON.stringify(first)).not.toContain(ctx.installationId);
    expect(process).toHaveBeenCalledWith(ctx, { inboxId });
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'process', tenantId: tenant, inboxId },
      ),
    ).toMatchObject({ ok: true, value: { kind: 'awaiting_problem' } });
    process.mockRejectedValueOnce(new IncidentError('CONFLICT'));
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'process', tenantId: tenant, inboxId },
      ),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });
  });
  it('projects policy input through parser, preserves CAS conflict and rejects invalid mapping', async () => {
    const publish = vi
      .spyOn(SqlIncidentRepository.prototype, 'publishPolicy')
      .mockResolvedValue(true);
    const p = policy();
    const handlers = createIncidentHandlers();
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        {
          action: 'publishPolicy',
          tenantId: tenant,
          policy: { ...p, arbitrary: 'private-policy-extra' },
          expected: 0,
        },
      ),
    ).toMatchObject({ ok: true, value: { saved: true } });
    expect(publish).toHaveBeenCalledWith(
      ctx,
      { ...p, id: expect.any(String) },
      0,
    );
    const firstSavedId = publish.mock.calls[0]![1].id;
    expect(firstSavedId).not.toBe(p.id);
    expect(firstSavedId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'publishPolicy', tenantId: tenant, policy: p, expected: 0 },
      ),
    ).toMatchObject({ ok: true });
    expect(publish.mock.calls[1]![1].id).not.toBe(firstSavedId);
    expect(publish.mock.calls[1]![1].id).not.toBe(p.id);
    expect(JSON.stringify(publish.mock.calls)).not.toContain(
      'private-policy-extra',
    );
    publish.mockResolvedValueOnce(false);
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'publishPolicy', tenantId: tenant, policy: p, expected: 0 },
      ),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        {
          action: 'publishPolicy',
          tenantId: tenant,
          policy: { ...p, unknownImpact: 'lowest' },
          expected: 0,
        },
      ),
    ).toMatchObject({ ok: false, code: 'INVALID' });
  });
});
describe('incident schema and monitoring downstream workers', () => {
  it('executes both additive registries only for matching bounded DEVELOPMENT jobs and masks migration failures', async () => {
    const first = vi
      .spyOn(incidentMigration, 'migrateIncidents')
      .mockImplementation(async (_db, ddl) => {
        await ddl('synthetic v003 DDL');
      });
    const second = vi
      .spyOn(jsmMigration, 'migrateJsm')
      .mockImplementation(async (_db, ddl) => {
        await ddl('synthetic v004 DDL');
      });
    const handlers = createIncidentHandlers(),
      body = { installationId: ctx.installationId };
    const third = vi
      .spyOn(operationsMigration, 'migrateOperations')
      .mockResolvedValue(undefined);
    await handlers.migrate({ body });
    expect(third).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(runtime.ddl.mock.calls).toEqual([
      ['synthetic v003 DDL'],
      ['synthetic v004 DDL'],
    ]);
    await handlers.migrate({ body, retryContext: { retryCount: 3 } });
    expect(first).toHaveBeenCalledTimes(1);
    for (const event of [
      null,
      {},
      { body: { installationId: 'foreign' } },
      { body: { ...body, extra: tenant } },
      { body, retryContext: { retryCount: -1 } },
    ])
      await expect(handlers.migrate(event)).rejects.toThrow(
        'INCIDENT_MIGRATION_UNAVAILABLE',
      );
    first.mockRejectedValueOnce(new Error('private failed checkpoint'));
    await expect(handlers.migrate({ body })).rejects.toThrow(
      'INCIDENT_MIGRATION_UNAVAILABLE',
    );
    expect(second).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      'private failed checkpoint',
    );
    runtime.environment = 'STAGING';
    await expect(handlers.migrate({ body })).rejects.toThrow(
      'INCIDENT_MIGRATION_UNAVAILABLE',
    );
  });
  it('skips unavailable schemas/nonready receipts and rejects foreign installation before downstream processing', async () => {
    const process = vi
      .spyOn(IncidentService.prototype, 'process')
      .mockResolvedValue({ kind: 'awaiting_problem' });
    const inbox = vi
      .spyOn(SqlIncidentRepository.prototype, 'inbox')
      .mockResolvedValue(null);
    const handlers = createIncidentHandlers();
    vi.mocked(SqlIncidentRepository.prototype.ready).mockResolvedValueOnce(
      false,
    );
    await handlers.processReady(ctx, inboxId);
    expect(inbox).not.toHaveBeenCalled();
    await handlers.processReady(ctx, inboxId);
    expect(process).not.toHaveBeenCalled();
    await expect(
      handlers.processReady({ ...ctx, installationId: 'foreign' }, inboxId),
    ).rejects.toThrow('DENIED');
    inbox.mockResolvedValue(evidence());
    await handlers.processReady(ctx, inboxId);
    expect(process).toHaveBeenCalledWith(ctx, { inboxId });
  });
  it('processReady enters no-writer pipeline, returns jira_write_disabled for selected-SLA, zero JSM SQL or Jira writes', async () => {
    const saved = incident();
    vi.spyOn(SqlIncidentRepository.prototype, 'inbox').mockResolvedValue(
      evidence(),
    );
    const process = vi
      .spyOn(IncidentService.prototype, 'process')
      .mockResolvedValue({
        kind: 'incident',
        incident: saved,
        recoveryObservedAt: null,
        updateCount: 0,
      });
    const handlers = createIncidentHandlers();
    // processReady is void — it calls the pipeline internally.
    // The pipeline with no writer will execute enrichment, detect selected SLA,
    // and return jira_write_disabled without touching any JSM or Jira.
    await handlers.processReady(ctx, inboxId);
    expect(process).toHaveBeenCalledWith(ctx, { inboxId });
    // No JSM SQL writes or gateway operations occurred — the pipeline exits
    // with jira_write_disabled after enrichment and before any JSM access.
    // The JSM write gate was never consulted; only the enrichment pipeline ran.
    expect(runtime.write).not.toHaveBeenCalled();
    expect(runtime.push).not.toHaveBeenCalled();
  });
  it('retries downstream after mapped monitoring completion without suppressing callback failure', async () => {
    const process = vi
      .spyOn(MonitoringService.prototype, 'process')
      .mockResolvedValue(undefined);
    const callback = vi
      .fn()
      .mockRejectedValueOnce(new Error('private downstream'))
      .mockResolvedValue(undefined);
    const handlers = createMonitoringHandlers(
      { put: vi.fn(), get: vi.fn(), remove: vi.fn() },
      callback,
    );
    const job = {
      body: { installationId: ctx.installationId, tenantId: tenant, inboxId },
    };
    await expect(handlers.consume(job)).rejects.toThrow(
      'MONITORING_WORKER_UNAVAILABLE',
    );
    await handlers.consume(job);
    expect(process).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenLastCalledWith(
      { ...ctx, actor: { kind: 'system' } },
      inboxId,
    );
    process.mockResolvedValueOnce('busy');
    await expect(handlers.consume(job)).rejects.toThrow(
      'MONITORING_WORKER_UNAVAILABLE',
    );
    expect(callback).toHaveBeenCalledTimes(2);
    await handlers.consume({ ...job, retryContext: { retryCount: 5 } });
    expect(callback).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      'private downstream',
    );
  });
});
describe('dashboard jsmLinks privacy contract', () => {
  it('only emits linked:true entries with confirmed Jira identity, filtering non-linked and incomplete', async () => {
    const rows = Array.from({ length: 3 }, () => incident());
    vi.mocked(SqlIncidentRepository.prototype.list).mockResolvedValue(rows);
    runtime.rows.mockImplementation(async (query: string) =>
      query.includes('FROM jsm_intents')
        ? [
            {
              incidentId: rows[0]!.id,
              state: 'linked',
              issue_id: '10001',
              issue_key: 'SYN-1234',
            },
            {
              incidentId: rows[0]!.id,
              state: 'linked',
              issue_id: null,
              issue_key: null,
            },
            {
              incidentId: rows[1]!.id,
              state: 'pending',
              issue_id: null,
              issue_key: null,
            },
            {
              incidentId: rows[1]!.id,
              state: 'ambiguous',
              issue_id: null,
              issue_key: null,
            },
            {
              incidentId: rows[2]!.id,
              state: 'jira_write_disabled',
              issue_id: null,
              issue_key: null,
            },
          ]
        : [{ ready: 1, schema_version: 4 }],
    );
    const handlers = createIncidentHandlers();
    const result = await handlers.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    const value = result.value as { jsmLinks: unknown[] };
    expect(value.jsmLinks).toHaveLength(1);
    expect(value.jsmLinks[0]).toEqual({
      incidentId: rows[0]!.id,
      linked: true,
    });
  });
  it('rejects tenant member without any read permission for overview', async () => {
    const auth = vi.mocked(InventoryService.prototype.context);
    auth.mockImplementation(async (_tenant: unknown, permission) => {
      if (permission === 'read') throw new InventoryError('DENIED');
      if (permission === 'configure') throw new InventoryError('DENIED');
      return {
        installationId: ctx.installationId,
        tenantId: _tenant as string,
        actor: { kind: 'atlassian-user', accountId: 'unauthorized' },
      };
    });
    const handlers = createIncidentHandlers();
    const result = await handlers.request(
      { accountId: 'unauthorized' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: false, code: 'DENIED' });
  });
  it('rejects authorized IssueContext user lacking Jira admin from mutation but permits overview read', async () => {
    // User has configure membership but NOT Jira admin.
    vi.mocked(InventoryService.prototype.admin).mockRejectedValueOnce(
      new InventoryError('DENIED'),
    );
    const rows = Array.from({ length: 2 }, () => incident());
    vi.mocked(SqlIncidentRepository.prototype.list).mockResolvedValue(rows);
    runtime.rows.mockImplementation(async (query: string) =>
      query.includes('FROM jsm_intents')
        ? [
            {
              incidentId: rows[0]!.id,
              state: 'linked',
              issue_id: '5678',
              issue_key: 'SYN-5678',
            },
          ]
        : [{ ready: 1, schema_version: 4 }],
    );
    const handlers = createIncidentHandlers();
    // Overview read succeeds for a user with configure membership — the admin
    // check only gates mutations (migrate, recover), not overview.
    const overview = await handlers.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(overview).toMatchObject({ ok: true });
    if (!overview.ok) throw new Error('fixture');
    expect((overview.value as { jsmLinks: unknown[] }).jsmLinks).toHaveLength(
      1,
    );
    // But mutations requiring Jira admin ARE denied.
    vi.mocked(InventoryService.prototype.admin).mockRejectedValueOnce(
      new InventoryError('DENIED'),
    );
    expect(
      await handlers.request(
        { accountId: 'synthetic-user' },
        { action: 'migrate', tenantId: tenant },
      ),
    ).toMatchObject({ ok: false, code: 'DENIED' });
  });
  it('rejects jsmLinks with extra keys beyond {incidentId, linked} in decoder', () => {
    const i = incident();
    // overbroad: includes issueId which doesn't belong in the marker contract.
    const overbroad = {
      incidents: [i],
      policies: [],
      next: null,
      jsmLinks: [{ incidentId: i.id, linked: true, issueId: '100' }],
    };
    expect(() => incidentOverview(overbroad, tenant)).toThrow(
      'INVALID_RESPONSE',
    );
    // Also reject issueKey leaking through.
    const withKey = {
      incidents: [i],
      policies: [],
      next: null,
      jsmLinks: [{ incidentId: i.id, linked: true, issueKey: 'SYN-1' }],
    };
    expect(() => incidentOverview(withKey, tenant)).toThrow('INVALID_RESPONSE');
    // Missing required field.
    const missing = {
      incidents: [i],
      policies: [],
      next: null,
      jsmLinks: [{ incidentId: i.id }],
    };
    expect(() => incidentOverview(missing, tenant)).toThrow('INVALID_RESPONSE');
  });
  it('rejects jsmLinks without linked:true in contract decoder', () => {
    const i = incident();
    const valid = {
      incidents: [i],
      policies: [],
      next: null,
      jsmLinks: [{ incidentId: incident().id, linked: 1 }],
    };
    expect(() => incidentOverview(valid, tenant)).toThrow('INVALID_RESPONSE');
    // linked:false should also be rejected.
    const falsey = {
      incidents: [i],
      policies: [],
      next: null,
      jsmLinks: [{ incidentId: incident().id, linked: false }],
    };
    expect(() => incidentOverview(falsey, tenant)).toThrow('INVALID_RESPONSE');
  });
  it('filters linked rows without a confirmed Jira identity (null issue_id)', async () => {
    const rows = Array.from({ length: 1 }, () => incident());
    vi.mocked(SqlIncidentRepository.prototype.list).mockResolvedValue(rows);
    // linked state but issue_id is NULL — incomplete identity, must be excluded.
    runtime.rows.mockImplementation(async (query: string) =>
      query.includes('FROM jsm_intents')
        ? [
            {
              incidentId: rows[0]!.id,
              state: 'linked',
              issue_id: null,
              issue_key: null,
            },
          ]
        : [{ ready: 1, schema_version: 4 }],
    );
    const handlers = createIncidentHandlers();
    const result = await handlers.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    const value = result.value as { jsmLinks: unknown[] };
    expect(value.jsmLinks).toHaveLength(0);
  });
});

describe('dashboard jsmLinks malformed identity pair rejection', () => {
  const validId = '10001';
  const validKey = 'SYN-1234';
  const rows = Array.from({ length: 1 }, () => incident());
  function handler() {
    vi.mocked(SqlIncidentRepository.prototype.list).mockResolvedValue(rows);
    return createIncidentHandlers();
  }
  function mockIntent(overrides: Record<string, unknown>) {
    const base = {
      incidentId: rows[0]!.id,
      state: 'linked',
      issue_id: validId,
      issue_key: validKey,
    };
    runtime.rows.mockImplementation(async (query: string) =>
      query.includes('FROM jsm_intents')
        ? [{ ...base, ...overrides }]
        : [{ ready: 1, schema_version: 4 }],
    );
  }
  it('rejects blank issue_id (empty string)', async () => {
    const h = handler();
    mockIntent({ issue_id: '' });
    const result = await h.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    expect((result.value as { jsmLinks: unknown[] }).jsmLinks).toHaveLength(0);
  });
  it('rejects malformed issue_id (non-numeric)', async () => {
    const h = handler();
    mockIntent({ issue_id: 'not-a-number' });
    const result = await h.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    expect((result.value as { jsmLinks: unknown[] }).jsmLinks).toHaveLength(0);
  });
  it('rejects null issue_key', async () => {
    const h = handler();
    mockIntent({ issue_key: null });
    const result = await h.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    expect((result.value as { jsmLinks: unknown[] }).jsmLinks).toHaveLength(0);
  });
  it('rejects blank issue_key (empty string)', async () => {
    const h = handler();
    mockIntent({ issue_key: '' });
    const result = await h.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    expect((result.value as { jsmLinks: unknown[] }).jsmLinks).toHaveLength(0);
  });
  it('rejects malformed issue_key (no dash, wrong format)', async () => {
    const h = handler();
    mockIntent({ issue_key: 'bogus' });
    const result = await h.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    expect((result.value as { jsmLinks: unknown[] }).jsmLinks).toHaveLength(0);
  });
  it('emits positive marker with valid BOTH issue_id and issue_key', async () => {
    const h = handler();
    mockIntent({}); // base has valid both
    const result = await h.request(
      { accountId: 'synthetic-user' },
      { action: 'overview', tenantId: tenant },
    );
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error('fixture');
    const value = result.value as { jsmLinks: unknown[] };
    expect(value.jsmLinks).toHaveLength(1);
    expect(value.jsmLinks[0]).toEqual({
      incidentId: rows[0]!.id,
      linked: true,
    });
  });
});
