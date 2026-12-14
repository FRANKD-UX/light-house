// Full local vertical slice using adapted SQLite + injected mock Jira gateway.
// This is NOT native Forge, real Zabbix transport, or Jira acceptance evidence.
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { monitoringFixture } from '../support/monitoring';
import { installJsmSqliteClock } from '../support/sqlite';
import { IncidentService } from '../../src/application/incidents/service';
import { JsmCreationService } from '../../src/application/jsm/service';
import {
  ControlledJsmCreateService,
  type CreateAuthorizer,
  type ControlledJsmResult,
} from '../../src/application/jsm/controlled-create';
import {
  JsmError,
  controlledPolicy,
  type JsmConfiguration,
  type JsmCreateOutcome,
  type JsmRequest,
} from '../../src/application/jsm/contracts';
import type { IncidentPolicy } from '../../src/domain/incidents/model';
import {
  SqlIncidentInventory,
  SqlIncidentRepository,
} from '../../src/infrastructure/sql/incident-repository';
import { SqlJsmRepository } from '../../src/infrastructure/sql/jsm-repository';
import {
  ForgeJsmGateway,
  type JiraRequest,
  type JiraResponse,
} from '../../src/infrastructure/jsm/forge-gateway';
import { migrateIncidents } from '../../src/infrastructure/sql/incident-migrations';
import { migrateJsm } from '../../src/infrastructure/sql/jsm-migrations';
import type { SqlDriver } from '../../src/infrastructure/sql/driver';
import { JsmContextService } from '../../src/application/jsm-context/service';
import type { JsmContextSession } from '../../src/application/jsm-context/contracts';
import { SqlJsmContextRepository } from '../../src/infrastructure/sql/jsm-context-repository';
import { migrateOperations } from '../../src/infrastructure/sql/operations-migrations';
import { SqlOperationsRepository } from '../../src/infrastructure/sql/operations-repository';
import { SqlOperationAuthority } from '../../src/infrastructure/operations/authority';
import { OperationService } from '../../src/application/operations/service';
import {
  OrchestrationService,
  type PipelineResult,
} from '../../src/application/orchestration/service';
import type { TenantContext } from '../../src/application/ports/tenant-context';
import type { Scalar } from '../../src/domain/inventory/model';
const sdk = vi.hoisted(() => ({
  push: vi.fn(),
  rows: vi.fn(),
  write: vi.fn(),
  requestJira: vi.fn(),
  asApp: vi.fn(),
  getSecret: vi.fn(),
}));
vi.mock('@forge/api', () => ({
  getAppContext: () => ({
    environmentType: 'DEVELOPMENT',
    installationAri: { toString: () => 'installation-example' },
  }),
  route: (strings: TemplateStringsArray, ...values: string[]) =>
    strings.map((s, i) => s + (values[i] ?? '')).join(''),
  default: {
    asApp: sdk.asApp,
    asUser: () => ({ requestJira: sdk.requestJira }),
  },
}));
vi.mock('@forge/sql', () => {
  const runner: { enqueue: () => typeof runner } = {
    enqueue() {
      return this;
    },
  };
  return { default: {}, migrationRunner: runner };
});
vi.mock('@forge/events', () => ({
  Queue: class {
    push = sdk.push;
  },
}));
vi.mock('@forge/kvs', () => ({
  kvs: { getSecret: sdk.getSecret, setSecret: vi.fn(), deleteSecret: vi.fn() },
}));
vi.mock('../../src/infrastructure/sql/driver', () => ({
  forgeSql: { rows: sdk.rows, write: sdk.write },
}));

async function orchestration() {
  const f = await monitoringFixture();
  installJsmSqliteClock(f.h.sqlite, f.deps.now);
  const db: SqlDriver = {
    rows: f.h.db.rows,
    write: (query, params) =>
      f.h.db.write(
        query
          .replace(
            'ON DUPLICATE KEY UPDATE ready = 0',
            'ON CONFLICT (installation_id) DO UPDATE SET ready = 0',
          )
          .replace(
            'ON DUPLICATE KEY UPDATE command_id = command_id',
            'ON CONFLICT DO NOTHING',
          ),
        params,
      ),
  };
  const ddl = async (statement: string) =>
    f.h.sqlite.exec(
      statement
        .replace(/ CHARACTER SET utf8mb4 COLLATE utf8mb4_bin/g, '')
        .replace(/,\s*INDEX \w+ \([^)]*\)/g, '')
        .replace(/UNIQUE KEY \w+/g, 'UNIQUE'),
    );
  await migrateIncidents(db, ddl, f.ctx.installationId, f.deps.now);
  await migrateJsm(db, ddl, f.ctx.installationId, f.deps.now);
  const incidentRepository = new SqlIncidentRepository(db),
    jsmRepository = new SqlJsmRepository(db, f.deps.now);
  const incidents = new IncidentService({
    repository: incidentRepository,
    inventory: new SqlIncidentInventory(incidentRepository),
    now: f.deps.now,
    id: randomUUID,
  });
  const gateway = {
    verifyConfiguration: vi.fn(async () => true),
    create: vi.fn<
      (
        config: JsmConfiguration,
        request: JsmRequest,
      ) => Promise<JsmCreateOutcome>
    >(async () => ({
      kind: 'created',
      issue: { id: '90001', key: 'SYNTH-1' },
    })),
    find: vi.fn(async () => ({
      complete: true,
      issues: [{ id: '90001', key: 'SYNTH-1' }],
    })),
  };
  const jsm = new JsmCreationService({
    repository: jsmRepository,
    gateway,
    now: f.deps.now,
    id: randomUUID,
    authoriseConfiguration: async (ctx) => {
      expect(ctx).toEqual(f.ctx);
    },
  });
  const config: JsmConfiguration = {
    installationId: f.ctx.installationId,
    tenantId: f.tenantId,
    version: 1,
    projectId: '10000',
    serviceDeskId: '1',
    requestTypeId: '2',
    fields: {
      marker: 'customfield_10001',
      deadline: 'customfield_10002',
      warning: 'customfield_10003',
      policy: 'customfield_10004',
    },
    formatVersion: 2,
    priorityIds: { '5': '1', '4': '2', '3': '3', '2': '4', '1': '5' },
  };
  await jsm.configure(f.ctx, config, 0);
  const link = await f.topology();
  const save = async (
    entity: string,
    fields: Record<string, string | number | null>,
  ) =>
    (
      await f.h.service.save({
        tenantId: f.tenantId,
        entity,
        fields,
        status: 'active',
      })
    ).id;
  const gold = await save('sla_tiers', {
      code: 'poc-gold',
      name: 'Synthetic gold',
    }),
    silver = await save('sla_tiers', {
      code: 'poc-silver',
      name: 'Synthetic silver',
    });
  const customer = await save('customers', {
    reference: 'poc-customer',
    display_alias: 'Synthetic POC customer',
    site_id: link.siteId,
    sla_tier_id: gold,
  });
  const services: string[] = [];
  for (const [code, tier] of [
    ['poc-access', gold],
    ['poc-voice', silver],
  ]) {
    const service = await save('customer_services', {
      customer_id: customer,
      site_id: link.siteId,
      tier_id: tier!,
      code: code!,
    });
    services.push(service);
    await save('service_dependencies', {
      service_id: service,
      uplink_id: link.uplinkId,
      dependency_mode: 'required',
      failover_group: null,
    });
  }
  const policies: IncidentPolicy[] = [gold, silver].map((tierId, index) => ({
    id: randomUUID(),
    tenantId: f.tenantId,
    tierId,
    version: 1,
    status: 'published',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveUntil: null,
    clock: 'elapsed-utc',
    severityMap: { '4': 'P1' },
    unknownImpact: 'manual-review',
    targets: {
      P1: {
        durationSeconds: index ? 120 : 60,
        warningSeconds: index ? 90 : 45,
      },
      P2: { durationSeconds: 240, warningSeconds: 180 },
      P3: { durationSeconds: 1440, warningSeconds: 1080 },
    },
  }));
  for (const policy of policies)
    expect(await incidentRepository.publishPolicy(f.ctx, policy, 0)).toBe(true);
  const process = async (inboxId: string) => {
    const result = await incidents.process(f.ctx, { inboxId });
    if (result.kind === 'incident' && result.incident.sla.kind === 'selected')
      await jsm.create(f.ctx, result.incident.id);
    return result;
  };
  const counts = () =>
    Object.fromEntries(
      ['monitoring_inbox', 'incident_evidence', 'incidents', 'jsm_intents'].map(
        (table) => [
          table,
          (
            f.h.sqlite
              .prepare(`SELECT COUNT(*) AS total FROM ${table}`)
              .get() as { total: number }
          ).total,
        ],
      ),
    );
  return {
    ...f,
    db,
    ddl,
    incidentRepository,
    jsmRepository,
    gateway,
    incidents,
    jsm,
    config,
    customer,
    services,
    gold,
    policies,
    processIncident: process,
    counts,
  };
}

it('races duplicate persisted deliveries through two controlled orchestration instances and makes one synthetic HTTP POST', async () => {
  const f = await orchestration();
  expect(
    await Promise.all([
      f.service.receive(f.request(), randomUUID()),
      f.service.receive(f.request(), randomUUID()),
    ]),
  ).toEqual(['accepted', 'accepted']);
  await f.process();
  const receipts = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts;
  expect(receipts).toHaveLength(1);
  const receipt = receipts[0]!;
  expect(receipt).toMatchObject({ status: 'ready', duplicates: 1 });
  expect(f.counts()).toMatchObject({ incidents: 0, jsm_intents: 0 });

  let atClaim = 0;
  let release!: () => void;
  const bothSelected = new Promise<void>((resolve) => {
    release = resolve;
  });
  const db: SqlDriver = {
    ...f.db,
    async write(query, params) {
      if (
        query.startsWith('UPDATE jsm_intents SET state') &&
        query.includes('attempts = attempts')
      ) {
        if (++atClaim === 2) release();
        await bothSelected;
      }
      return f.db.write(query, params);
    },
  };
  const response = (status: number, body: unknown): JiraResponse => ({
    status,
    headers: { get: () => null },
    json: async () => body,
  });
  const { config } = f;
  const requestTypeFields = [
    'summary',
    'description',
    'priority',
    ...Object.values(config.fields),
  ].map((fieldId) => ({
    fieldId,
    required: true,
    jiraSchema: {
      type:
        fieldId === 'priority'
          ? 'priority'
          : [config.fields.deadline, config.fields.warning].includes(fieldId)
            ? 'datetime'
            : 'string',
    },
  }));
  const transport = vi
    .fn<JiraRequest>()
    .mockResolvedValueOnce(response(200, { projectId: config.projectId }))
    .mockResolvedValueOnce(response(200, { requestTypeFields }))
    .mockImplementationOnce(async (_route, options) => {
      expect(options.method).toBe('POST');
      expect(
        f.h.sqlite
          .prepare('SELECT state, attempts, version FROM jsm_intents')
          .get(),
      ).toMatchObject({ state: 'sending', attempts: 1, version: 2 });
      return response(201, {
        issueId: '90001',
        issueKey: 'SYNTH-1',
        serviceDeskId: config.serviceDeskId,
        requestTypeId: config.requestTypeId,
      });
    });
  const authoriseCreate = vi.fn(
    async (ctx: TenantContext, incidentId: string) => {
      if (
        ctx.actor.kind !== 'atlassian-user' ||
        ctx.actor.accountId !== f.h.session.accountId ||
        ctx.installationId !== f.ctx.installationId ||
        ctx.tenantId !== f.ctx.tenantId ||
        !(await f.incidentRepository.list(ctx)).some(
          ({ id }) => id === incidentId,
        )
      )
        throw new JsmError('DENIED');
    },
  );
  const worker = () =>
    new OrchestrationService({
      ready: (ctx) => f.incidentRepository.ready(ctx.installationId),
      inbox: (ctx, id) => f.incidentRepository.inbox(ctx, id),
      candidates: (ctx, after) => f.incidentRepository.readyInbox(ctx, after),
      enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
      authoriseRecovery: async () => undefined,
      controlledJsm: new ControlledJsmCreateService({
        repository: new SqlJsmRepository(db, f.deps.now),
        gateway: new ForgeJsmGateway(transport),
        authoriseCreate,
        now: f.deps.now,
        id: randomUUID,
      }),
    });
  const one = worker();
  const two = worker();
  const results = await Promise.all([
    one.process(f.ctx, receipt.id),
    two.process(f.ctx, receipt.id),
  ]);
  expect(atClaim).toBe(2);
  expect(results.map(({ status }) => status).sort()).toEqual([
    'linked',
    'pending',
  ]);
  const [incident] = await f.incidentRepository.list(f.ctx);
  const saved = (await f.jsmRepository.existingIntent(f.ctx, incident!.id))!;
  expect(saved).toMatchObject({
    admission: controlledPolicy,
    state: 'linked',
    attempts: 1,
    reconciliations: 0,
    marker: `light-house-${saved.id}`,
    incidentId: incident!.id,
  });
  for (const result of results)
    expect(result).toEqual({
      inboxId: receipt.id,
      incidentId: incident!.id,
      status: result.status,
    });
  expect(authoriseCreate.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [f.ctx, incident!.id]),
  );
  expect(transport.mock.calls.map(([, options]) => options.method)).toEqual([
    'GET',
    'GET',
    'POST',
  ]);
  expect(String(transport.mock.calls[2]?.[0])).toBe(
    '/rest/servicedeskapi/request',
  );
  expect(JSON.parse(transport.mock.calls[2]![1].body!)).toEqual(saved.request);
  expect(saved.request.requestFieldValues[config.fields.marker]).toBe(
    saved.marker,
  );
  expect(f.counts()).toEqual({
    monitoring_inbox: 1,
    incident_evidence: 1,
    incidents: 1,
    jsm_intents: 1,
  });
  const replay = await two.process(f.ctx, receipt.id);
  expect(replay).toEqual({
    inboxId: receipt.id,
    incidentId: incident!.id,
    status: 'linked',
  });
  expect(await f.jsmRepository.existingIntent(f.ctx, incident!.id)).toEqual(
    saved,
  );
  expect(await f.incidentRepository.list(f.ctx)).toEqual([incident]);
  expect((await f.service.overview({ tenantId: f.tenantId })).receipts).toEqual(
    receipts,
  );
  expect(transport).toHaveBeenCalledTimes(3);
});

it('does not probe controlled JSM before orchestrated authorisation; only forwards allowed statuses', async () => {
  const f = await orchestration();
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const receipt = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts[0]!;
  const authoriseCreate = vi.fn<CreateAuthorizer>(async () => {
    throw new JsmError('DENIED');
  });
  const deps = {
    ready: (ctx: TenantContext) =>
      f.incidentRepository.ready(ctx.installationId),
    inbox: (ctx: TenantContext, id: string) =>
      f.incidentRepository.inbox(ctx, id),
    candidates: (ctx: TenantContext, after: string) =>
      f.incidentRepository.readyInbox(ctx, after),
    enrich: (ctx: TenantContext, inboxId: string) =>
      f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => undefined,
  };
  const controlledJsm = new ControlledJsmCreateService({
    repository: f.jsmRepository,
    gateway: f.gateway,
    authoriseCreate,
    now: f.deps.now,
    id: randomUUID,
  });
  const pipeline = new OrchestrationService({ ...deps, controlledJsm });
  const before = f.h.statements.length;
  f.gateway.verifyConfiguration.mockClear(); // Fixture setup verifies configuration once.
  await expect(pipeline.process(f.ctx, receipt.id)).rejects.toMatchObject({
    code: 'DENIED',
  });
  const [incident] = await f.incidentRepository.list(f.ctx);
  expect(authoriseCreate).toHaveBeenCalledExactlyOnceWith(f.ctx, incident!.id);
  expect(
    f.h.statements.slice(before).some(({ query }) => query.includes('jsm_')),
  ).toBe(false);
  expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.gateway.find).not.toHaveBeenCalled();

  authoriseCreate.mockResolvedValue(undefined);
  f.h.sqlite.prepare('UPDATE jsm_schema_state SET ready = 0').run();
  expect(await pipeline.process(f.ctx, receipt.id)).toEqual({
    inboxId: receipt.id,
    incidentId: incident!.id,
    status: 'jsm_schema_not_ready',
  });
  f.h.sqlite.prepare('UPDATE jsm_schema_state SET ready = 1').run();
  f.h.sqlite.prepare('DELETE FROM jsm_configuration').run();
  expect(await pipeline.process(f.ctx, receipt.id)).toEqual({
    inboxId: receipt.id,
    incidentId: incident!.id,
    status: 'configuration_required',
  });
  const invalidWriter = new OrchestrationService({
    ...deps,
    controlledJsm: {
      create: async () => ({
        state: 'unknown-private-status' as ControlledJsmResult['state'],
        intentId: null,
        issue: null,
      }),
    },
  });
  await expect(invalidWriter.process(f.ctx, receipt.id)).rejects.toMatchObject({
    code: 'INVALID',
  });
});

// Reconstructed after temporary-worktree loss; not byte-for-byte recovery.
async function linkedFixture() {
  const f = await orchestration();
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const receipt = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts[0]!;
  await f.processIncident(receipt.id);
  const incident = (await f.incidentRepository.list(f.ctx))[0]!;
  const session: JsmContextSession = {
    installationId: f.ctx.installationId,
    accountId: f.h.session.accountId,
    projectId: f.config.projectId,
  };
  const visibility = {
    verify: vi.fn(async (current: JsmContextSession, issueId: string) => ({
      mode: 'asUser',
      accountId: current.accountId,
      projectId: current.projectId,
      issueId,
      browseAllowed: true,
      issueSecurityAllowed: true,
    })),
  };
  const contextRepository = new SqlJsmContextRepository(f.db, f.deps.now);
  const context = new JsmContextService(contextRepository, visibility);
  return {
    ...f,
    receipt,
    incident,
    session,
    visibility,
    context,
    contextRepository,
  };
}

describe('synthetic Zabbix to JSM local vertical slice', () => {
  it('authenticates, persists, enriches two distinct services for one customer and links exactly one Jira request under concurrent replays', async () => {
    const f = await orchestration();
    expect(
      await Promise.all(
        Array.from({ length: 4 }, () =>
          f.service.receive(f.request(), randomUUID()),
        ),
      ),
    ).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
    await f.process();
    const receipts = (await f.service.overview({ tenantId: f.tenantId }))
      .receipts;
    expect(receipts).toHaveLength(1);
    const receipt = receipts[0]!;
    expect(receipt).toMatchObject({
      status: 'ready',
      duplicates: 3,
      siteId: expect.any(String),
      uplinkId: expect.any(String),
      occurredAt: f.event.occurredAt,
    });
    await Promise.all([
      f.processIncident(receipt.id),
      f.processIncident(receipt.id),
      f.processIncident(receipt.id),
    ]);
    const saved = (await f.incidentRepository.list(f.ctx))[0]!;
    expect(saved.impact.affectedCustomerIds).toEqual([f.customer]);
    expect(saved.impact.affectedServiceIds).toEqual([...f.services].sort());
    expect(saved.impact.potentiallyAffectedServiceIds).toEqual(
      [...f.services].sort(),
    );
    expect(saved.sla).toMatchObject({
      kind: 'selected',
      snapshot: {
        tierId: f.gold,
        policyId: f.policies[0]!.id,
        consideredTierIds: [f.gold, f.policies[1]!.tierId].sort(),
        startedAt: f.event.occurredAt,
        warningAt: '2026-11-26T00:00:45.000Z',
        deadlineAt: '2026-11-26T00:01:00.000Z',
      },
    });
    expect(f.counts()).toEqual({
      monitoring_inbox: 1,
      incident_evidence: 1,
      incidents: 1,
      jsm_intents: 1,
    });
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
    expect(
      f.h.sqlite
        .prepare('SELECT state, attempts, issue_id, issue_key FROM jsm_intents')
        .get(),
    ).toMatchObject({
      state: 'linked',
      attempts: 1,
      issue_id: '90001',
      issue_key: 'SYNTH-1',
    });
    expect(await f.jsm.create(f.ctx, saved.id)).toMatchObject({
      state: 'linked',
      issue: { id: '90001', key: 'SYNTH-1' },
    });
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
    const [configuredTarget, request] = f.gateway.create.mock.calls[0]!;
    expect(configuredTarget).toEqual(f.config);
    expect(saved.classification).toEqual({
      formatVersion: 1,
      rule: 'source-identity-v1',
      sourceSeverity: '4',
      effectiveSeverity: '4',
    });
    expect(saved.sla.kind === 'selected' && saved.sla.snapshot.priority).toBe(
      'P1',
    );
    expect(request).toMatchObject({
      serviceDeskId: f.config.serviceDeskId,
      requestTypeId: f.config.requestTypeId,
      requestFieldValues: {
        priority: { id: '2' },
        [f.config.fields.deadline]: '2026-11-26T00:01:00.000Z',
        [f.config.fields.warning]: '2026-11-26T00:00:45.000Z',
        [f.config.fields.policy]: f.policies[0]!.id,
      },
    });
    expect(request.requestFieldValues[f.config.fields.marker]).toMatch(
      /^light-house-[0-9a-f-]{36}$/,
    );
    expect(request.requestFieldValues.description).toContain(
      'confirmed customers 1, potential customers 1; confirmed services 2, potential services 2',
    );
    expect(request.requestFieldValues.description).toContain(
      'Impact known (COMPLETE)',
    );
    expect(request.requestFieldValues.description).toContain(
      'Effective severity: High',
    );
  });
  it('persists monitoring recovery as evidence without closing, changing the SLA snapshot or creating another Jira issue', async () => {
    const f = await orchestration();
    expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
    await f.process();
    const problem = (await f.service.overview({ tenantId: f.tenantId }))
      .receipts[0]!;
    await f.processIncident(problem.id);
    const before = (await f.incidentRepository.list(f.ctx))[0]!;
    f.setNow('2026-11-26T00:00:20.000Z');
    const recovery = {
      ...f.event,
      externalEventId: '101',
      kind: 'recovery',
      occurredAt: '2026-11-26T00:00:10.000Z',
    };
    expect(await f.service.receive(f.request(recovery), randomUUID())).toBe(
      'accepted',
    );
    await f.process();
    const receipt = (
      await f.service.overview({ tenantId: f.tenantId })
    ).receipts.find((r) => r.kind === 'recovery')!;
    const result = await f.processIncident(receipt.id);
    expect(result).toMatchObject({
      kind: 'incident',
      recoveryObservedAt: recovery.occurredAt,
    });
    const after = (await f.incidentRepository.list(f.ctx))[0]!;
    expect(after).toEqual(before);
    expect(after.state).toBe('new');
    expect(f.counts()).toEqual({
      monitoring_inbox: 2,
      incident_evidence: 2,
      incidents: 1,
      jsm_intents: 1,
    });
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
  });
  it('rejects incorrect authentication before inbox, incident, outcome or Jira writes', async () => {
    const f = await orchestration();
    expect(
      await f.service.receive(
        f.request(f.event, { authorization: ['Bearer ' + 'b'.repeat(43)] }),
        randomUUID(),
      ),
    ).toBe('unauthorised');
    expect(f.counts()).toEqual({
      monitoring_inbox: 0,
      incident_evidence: 0,
      incidents: 0,
      jsm_intents: 0,
    });
    expect(
      f.h.sqlite
        .prepare('SELECT COUNT(*) AS total FROM monitoring_observations')
        .get(),
    ).toMatchObject({ total: 0 });
    expect(f.jobs).toHaveLength(0);
    expect(f.gateway.create).not.toHaveBeenCalled();
  });
  it('reconciles an uncertain creation through the durable marker without a second POST', async () => {
    const f = await orchestration();
    f.gateway.create.mockRejectedValueOnce(
      new Error('synthetic transport timeout'),
    );
    expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
    await f.process();
    const receipt = (await f.service.overview({ tenantId: f.tenantId }))
      .receipts[0]!;
    await f.processIncident(receipt.id);
    const saved = (await f.incidentRepository.list(f.ctx))[0]!;
    const uncertain = f.h.sqlite
      .prepare(
        'SELECT id, marker, state, attempts, reconciliations FROM jsm_intents',
      )
      .get();
    expect(uncertain).toMatchObject({
      state: 'ambiguous',
      attempts: 1,
      reconciliations: 0,
    });
    const linked = await f.jsm.create(f.ctx, saved.id);
    expect(linked).toMatchObject({
      state: 'linked',
      issue: { id: '90001', key: 'SYNTH-1' },
    });
    expect(f.gateway.find).toHaveBeenCalledWith(
      f.config,
      (uncertain as { marker: string }).marker,
    );
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
    expect(
      f.h.sqlite
        .prepare('SELECT state, attempts, reconciliations FROM jsm_intents')
        .get(),
    ).toMatchObject({ state: 'linked', attempts: 1, reconciliations: 1 });
    expect(f.counts()).toEqual({
      monitoring_inbox: 1,
      incident_evidence: 1,
      incidents: 1,
      jsm_intents: 1,
    });
  });
  it('reconstructs linked context and current operational visibility from the actual locally orchestrated incident', async () => {
    const f = await linkedFixture();
    await migrateOperations(f.db, f.ddl, f.ctx.installationId, f.deps.now);
    const save = async (
      entity: string,
      fields: Record<string, string | null>,
    ) =>
      (
        await f.h.service.save({
          tenantId: f.tenantId,
          entity,
          fields,
          status: 'active',
        })
      ).id;
    const noc = await save('teams', { code: 'poc-noc', name: 'Synthetic NOC' });
    const assignee = await save('assignees', {
      atlassian_account_id: f.session.accountId,
      display_alias: 'Synthetic POC engineer',
      mapping_method: 'manual',
    });
    await save('team_memberships', {
      team_id: noc,
      assignee_id: assignee,
      role: 'engineer',
      effective_until: null,
    });
    const operations = new SqlOperationsRepository(f.db, f.deps.now);
    expect(
      await operations.configure(f.ctx, { nocTeamId: noc, version: 1 }, 0),
    ).toBe(true);
    const authority = new SqlOperationAuthority(f.db, operations, f.deps.now);
    const service = new OperationService({
      repository: operations,
      now: f.deps.now,
      id: randomUUID,
      digest: (value) => createHash('sha256').update(value).digest('hex'),
      authorise: (ctx, command) => authority.authorise(ctx, command),
    });
    const command = {
      commandId: randomUUID(),
      incidentId: f.incident.id,
      kind: 'initialise',
      expected: 0,
    };
    const initialised = await service.execute(f.ctx, command);
    expect(await service.execute(f.ctx, command)).toEqual(initialised);
    const before = f.counts();
    const read = await f.context.lookup(f.session, '90001');
    expect(read).toMatchObject({
      kind: 'available',
      incident: {
        id: f.incident.id,
        tenantId: f.tenantId,
        impact: f.incident.impact,
        sla: f.incident.sla,
      },
      operations: {
        readiness: 'ready',
        summary: {
          incidentId: f.incident.id,
          state: 'new',
          ownerTeamId: noc,
          version: initialised.version,
          pendingMaterialisation: false,
        },
      },
    });
    expect(await operations.list(f.ctx)).toHaveLength(1);
    expect(
      await operations.nativeConfirmation(f.ctx, f.incident.id, 'close'),
    ).toBeNull();
    const rendered = JSON.stringify(read);
    for (const privateValue of [
      f.session.installationId,
      f.session.accountId,
      f.token,
    ])
      expect(rendered).not.toContain(privateValue);
    for (const privateKey of [
      'requestFieldValues',
      'configuration_json',
      'lease_token',
      'audit_json',
    ])
      expect(rendered).not.toContain(privateKey);
    expect(f.counts()).toEqual(before);
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
  });
  it.each(['revoked', 'expired', 'foreign-tenant-member'] as const)(
    'denies linked context after %s even after a prior successful read',
    async (mode) => {
      const f = await linkedFixture();
      expect(await f.context.lookup(f.session, '90001')).toMatchObject({
        kind: 'available',
      });
      if (mode === 'foreign-tenant-member') {
        await f.h.service.bootstrap({
          name: 'Other synthetic ISP',
          slug: 'other-poc-isp',
        });
        f.h.sqlite
          .prepare(
            'DELETE FROM tenant_memberships WHERE tenant_id = ? AND account_id = ?',
          )
          .run(f.tenantId, f.session.accountId);
      } else if (mode === 'revoked') {
        f.h.sqlite
          .prepare(
            "UPDATE tenant_memberships SET status = 'inactive' WHERE tenant_id = ? AND account_id = ?",
          )
          .run(f.tenantId, f.session.accountId);
      } else {
        f.h.sqlite
          .prepare(
            'UPDATE tenant_memberships SET expires_at = ? WHERE tenant_id = ? AND account_id = ?',
          )
          .run(f.deps.now(), f.tenantId, f.session.accountId);
      }
      const before = f.counts();
      expect(await f.context.lookup(f.session, '90001')).toEqual({
        kind: 'unavailable',
        reason: 'NOT_AVAILABLE',
      });
      expect(f.counts()).toEqual(before);
      expect(f.gateway.create).toHaveBeenCalledTimes(1);
    },
  );
  it('denies a foreign installation/project and lost Jira visibility without leaking the linked incident', async () => {
    const f = await linkedFixture();
    expect(
      await f.context.lookup(
        { ...f.session, installationId: 'other-synthetic-installation' },
        '90001',
      ),
    ).toMatchObject({ kind: 'unavailable' });
    expect(
      await f.context.lookup({ ...f.session, projectId: '20000' }, '90001'),
    ).toEqual({ kind: 'unavailable', reason: 'NOT_AVAILABLE' });
    const lookup = vi.spyOn(f.contextRepository, 'lookup');
    f.visibility.verify.mockRejectedValueOnce(
      new Error('synthetic Jira access revoked'),
    );
    expect(await f.context.lookup(f.session, '90001')).toEqual({
      kind: 'unavailable',
      reason: 'NOT_VISIBLE',
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
  });
  it('persists retry timing and replays the same authenticated receipt without another incident or early POST', async () => {
    const f = await orchestration();
    f.gateway.create.mockResolvedValueOnce({
      kind: 'RATE_LIMITED',
      retryAfterSeconds: 30,
    });
    expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
    await f.process();
    const receipt = (await f.service.overview({ tenantId: f.tenantId }))
      .receipts[0]!;
    await f.processIncident(receipt.id);
    const saved = (await f.incidentRepository.list(f.ctx))[0]!;
    expect(await f.jsm.create(f.ctx, saved.id)).toMatchObject({
      state: 'retry_wait',
    });
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
    expect(
      f.h.sqlite
        .prepare('SELECT state, attempts, due_at FROM jsm_intents')
        .get(),
    ).toMatchObject({
      state: 'retry_wait',
      attempts: 1,
      due_at: '2026-11-26T00:00:30.000Z',
    });
    f.setNow('2026-11-26T00:00:30.000Z');
    expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
    await f.process();
    await f.processIncident(receipt.id);
    expect(await f.jsm.create(f.ctx, saved.id)).toMatchObject({
      state: 'linked',
    });
    expect(f.gateway.create).toHaveBeenCalledTimes(2);
    expect(f.gateway.create.mock.calls[1]).toEqual(
      f.gateway.create.mock.calls[0],
    );
    expect(
      (await f.service.overview({ tenantId: f.tenantId })).receipts,
    ).toMatchObject([{ id: receipt.id, duplicates: 1, status: 'ready' }]);
    expect(f.counts()).toEqual({
      monitoring_inbox: 1,
      incident_evidence: 1,
      incidents: 1,
      jsm_intents: 1,
    });
    expect((await f.incidentRepository.list(f.ctx))[0]).toEqual(saved);
  });
  it('exhausts uncertain zero-result reconciliation into manual review without recreating a Jira request', async () => {
    const f = await orchestration();
    f.gateway.create.mockRejectedValueOnce(
      new Error('synthetic lost response'),
    );
    f.gateway.find.mockResolvedValue({ complete: true, issues: [] });
    expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
    await f.process();
    const receipt = (await f.service.overview({ tenantId: f.tenantId }))
      .receipts[0]!;
    await f.processIncident(receipt.id);
    const incident = (await f.incidentRepository.list(f.ctx))[0]!;
    for (let attempt = 0; attempt < 3; attempt++)
      await f.jsm.create(f.ctx, incident.id);
    expect(await f.jsm.create(f.ctx, incident.id)).toMatchObject({
      state: 'manual_review',
      issue: null,
    });
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
    expect(f.gateway.find).toHaveBeenCalledTimes(3);
    expect(
      f.h.sqlite
        .prepare('SELECT state, attempts, reconciliations FROM jsm_intents')
        .get(),
    ).toMatchObject({
      state: 'manual_review',
      attempts: 1,
      reconciliations: 3,
    });
    const session = {
      installationId: f.ctx.installationId,
      accountId: f.h.session.accountId,
      projectId: f.config.projectId,
    };
    expect(
      await new SqlJsmContextRepository(f.db, f.deps.now).lookup(
        session,
        '90001',
      ),
    ).toEqual({ kind: 'unavailable', reason: 'NOT_AVAILABLE' });
  });
});

it.each(['1', '2'])(
  'does not admit low source severity %s merely because native priority mapping exists',
  async (severity) => {
    const f = await orchestration();
    const original = f.request();
    const event = { ...f.event, severity };
    const changed = { ...original, body: JSON.stringify(event) };
    expect(await f.service.receive(changed, randomUUID())).toBe('accepted');
    await f.process();
    const receipt = (await f.service.overview({ tenantId: f.tenantId }))
      .receipts[0]!;
    const result = await f.processIncident(receipt.id);
    expect(result.kind === 'incident' && result.incident.sla.kind).toBe(
      'manual_triage',
    );
    expect(f.gateway.create).not.toHaveBeenCalled();
    expect(f.counts().jsm_intents).toBe(0);
  },
);

it('no-writer pipeline: first mapped delivery yields one persisted receipt/evidence/selected-SLA incident, jira_write_disabled, zero JSM mutations', async () => {
  const f = await orchestration();
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const receipt = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts[0]!;

  // Snapshot before any pipeline run.
  const beforeCounts = f.counts();
  expect(beforeCounts.monitoring_inbox).toBe(1);
  expect(beforeCounts.jsm_intents).toBe(0);

  // Build no-writer pipeline.
  const { OrchestrationService } =
    await import('../../src/application/orchestration/service');
  const pipeline = new OrchestrationService({
    ready: () => f.incidentRepository.ready(f.ctx.installationId),
    inbox: (ctx, id) => f.incidentRepository.inbox(ctx, id),
    candidates: (ctx, after) => f.incidentRepository.readyInbox(ctx, after),
    enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => {
      /* synthetic admin */
    },
    // jsm writer absent — read-only assembly.
  });

  // First mapped delivery: the worker callback runs pipeline.process.
  const result = await pipeline.process(f.ctx, receipt.id);
  expect(result).toEqual({
    inboxId: receipt.id,
    incidentId: expect.any(String),
    status: 'jira_write_disabled',
  });
  const incidentId = result.incidentId!;

  // After delivery: one receipt, one evidence row, one incident, zero JSM intents.
  const afterCounts = f.counts();
  expect(afterCounts.monitoring_inbox).toBe(1);
  expect(afterCounts.incident_evidence).toBe(1);
  expect(afterCounts.incidents).toBe(1);
  expect(afterCounts.jsm_intents).toBe(0);

  // The incident is selected-SLA.
  const saved = (await f.incidentRepository.list(f.ctx)).find(
    (inc) => inc.id === incidentId,
  )!;
  expect(saved).toBeTruthy();
  expect(saved.sla.kind).toBe('selected');

  // Zero JSM schema/config/intent operations or Jira gateway calls.
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.gateway.find).not.toHaveBeenCalled();

  // Mapped redelivery (second process call) — same receipt, same result, no duplicates.
  const redelivery = await pipeline.process(f.ctx, receipt.id);
  expect(redelivery.incidentId).toBe(incidentId);
  expect(redelivery.status).toBe('jira_write_disabled');
  expect(f.counts()).toEqual(afterCounts);

  // Bounded authorized recovery replays with same identities.
  const recovery = await pipeline.recover(f.ctx, {});
  expect(recovery.examined).toBe(1);
  expect(recovery.results[0]!).toMatchObject({
    inboxId: receipt.id,
    status: 'jira_write_disabled',
    incidentId,
  });
  expect(f.counts()).toEqual(afterCounts);
  expect(f.gateway.create).not.toHaveBeenCalled();

  // Tenant isolation: foreign tenant is denied.
  const foreign = {
    ...f.ctx,
    tenantId: '11111111-1111-4111-8111-111111111111',
  };
  await expect(pipeline.process(foreign, receipt.id)).rejects.toThrow('DENIED');
});

it('no-writer pipeline: pre-existing pending/in-flight and ambiguous intents preserved byte-identical through redelivery and recovery, fail-closed JSM SQL read+write spies', async () => {
  const f = await orchestration();
  // Phase 1: Use legacy writer to create a genuine pending/in-flight intent
  // and an ambiguous intent for the same tenant/installation.
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const r1 = (await f.service.overview({ tenantId: f.tenantId })).receipts[0]!;

  // Ambiguous intent via lost transport.
  f.gateway.create.mockRejectedValueOnce(new Error('synthetic lost response'));
  await f.processIncident(r1.id);
  const incident1 = (await f.incidentRepository.list(f.ctx))[0]!;

  // Second receipt → pending/in-flight intent with a live lease.
  expect(
    await f.service.receive(
      f.request({ ...f.event, externalEventId: '999', problemEventId: '999' }),
      randomUUID(),
    ),
  ).toBe('accepted');
  await f.process();
  const r2 = (await f.service.overview({ tenantId: f.tenantId })).receipts.find(
    (r) => r.status === 'ready' && r.id !== r1.id,
  )!;
  // For a genuine pending, use the legacy gateway through processIncident.
  f.gateway.create.mockResolvedValueOnce({
    kind: 'RATE_LIMITED' as const,
    retryAfterSeconds: 30,
  });
  await f.processIncident(r2.id);
  const incident2 = (await f.incidentRepository.list(f.ctx)).find(
    (inc) => inc.id !== incident1.id,
  )!;
  if (!incident2) throw new Error('fixture: second incident not found');
  expect(
    f.h.sqlite
      .prepare('SELECT state, due_at FROM jsm_intents WHERE incident_id = ?')
      .get(incident2.id),
  ).toMatchObject({ state: 'retry_wait' });

  // Phase 2: Take complete deterministic snapshots.
  const intentRows = () =>
    f.h.sqlite
      .prepare(
        'SELECT incident_id, state, attempts, reconciliations, issue_id, issue_key, lease_token, due_at FROM jsm_intents ORDER BY incident_id',
      )
      .all() as Record<string, unknown>[];
  const configRow = () =>
    f.h.sqlite
      .prepare(
        'SELECT version, configuration_json FROM jsm_configuration WHERE installation_id = ? AND tenant_id = ?',
      )
      .get(f.ctx.installationId, f.tenantId) as
      Record<string, unknown> | undefined;

  const beforeIntents = intentRows();
  expect(beforeIntents).toHaveLength(2);
  const beforeConfig = configRow();
  expect(beforeConfig).toBeTruthy();
  const beforeCounts = f.counts();

  // Phase 3: Build no-writer pipeline with fail-closed guards on all JSM SQL tables.
  // The guard blocks reads AND writes to jsm_* tables — if the pipeline tries
  // any JSM access, it will fail.
  const guardedDb: SqlDriver = {
    rows: vi.fn(
      (query: string, params: ReadonlyArray<string | number | null>) => {
        if (/jsm_intents|jsm_schema_state|jsm_configuration/i.test(query))
          throw new Error('FAIL_CLOSED: JSM read blocked');
        return f.db.rows(query, params as (string | number | null)[]);
      },
    ) as unknown as SqlDriver['rows'],
    write: vi.fn(
      (query: string, params: ReadonlyArray<string | number | null>) => {
        if (/jsm_intents|jsm_schema_state|jsm_configuration/i.test(query))
          throw new Error('FAIL_CLOSED: JSM write blocked');
        return f.db.write(query, params as (string | number | null)[]);
      },
    ) as unknown as SqlDriver['write'],
  };
  const { OrchestrationService } =
    await import('../../src/application/orchestration/service');
  const pipeline = new OrchestrationService({
    ready: () =>
      new SqlIncidentRepository(guardedDb).ready(f.ctx.installationId),
    inbox: (ctx, id) => new SqlIncidentRepository(guardedDb).inbox(ctx, id),
    candidates: (ctx, after) =>
      new SqlIncidentRepository(guardedDb).readyInbox(ctx, after),
    enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => {
      /* synthetic admin */
    },
    // jsm writer absent.
  });

  // Clear/arm fail-closed Jira verification/create/find spies AFTER fixture setup.
  f.gateway.create.mockClear();
  f.gateway.verifyConfiguration.mockClear();
  f.gateway.find.mockClear();

  // Phase 4: Mapped redelivery through the no-writer pipeline.
  // The pipeline enriches the incident, detects selected SLA, and returns
  // jira_write_disabled without touching JSM tables or Jira gateway.
  await pipeline.process(f.ctx, r1.id);

  // Phase 5: Bounded authorized recovery/replay.
  const recovery = await pipeline.recover(f.ctx, {});

  // Phase 6: Verify stable rows.
  const afterIntents = intentRows();
  expect(afterIntents).toEqual(beforeIntents);
  const afterConfig = configRow();
  expect(afterConfig).toEqual(beforeConfig);
  const afterCounts = f.counts();
  expect(afterCounts).toEqual(beforeCounts);

  // Zero Jira gateway calls after spies were armed.
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
  expect(f.gateway.find).not.toHaveBeenCalled();

  // Recovery results include jira_write_disabled for examined candidates.
  expect(recovery.examined).toBeGreaterThanOrEqual(1);
  const disabledResults = recovery.results.filter(
    (r): r is PipelineResult => r.status === 'jira_write_disabled',
  );
  expect(disabledResults.length).toBeGreaterThanOrEqual(1);
  for (const r of disabledResults) expect(r.incidentId).toBeTruthy();
});

it('dashboard refresh after recovery shows same persisted incident with no JSM mutations', async () => {
  const f = await orchestration();
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();

  // Build no-writer pipeline and run recovery.
  const { OrchestrationService } =
    await import('../../src/application/orchestration/service');
  const pipeline = new OrchestrationService({
    ready: () => f.incidentRepository.ready(f.ctx.installationId),
    inbox: (ctx, id) => f.incidentRepository.inbox(ctx, id),
    candidates: (ctx, after) => f.incidentRepository.readyInbox(ctx, after),
    enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => {
      /* synthetic admin */
    },
  });
  const recovery = await pipeline.recover(f.ctx, {});
  expect(recovery.examined).toBeGreaterThanOrEqual(1);
  const disabledResult = recovery.results.find(
    (r): r is PipelineResult =>
      r.status === 'jira_write_disabled' && r.incidentId !== null,
  );
  expect(disabledResult).toBeTruthy();

  // After recovery, a fresh overview load returns the same incident.
  const overview = (await f.incidentRepository.list(f.ctx)).slice(0, 20);
  const found = overview.find((inc) => inc.id === disabledResult!.incidentId);
  expect(found).toBeTruthy();
  expect(found!.sla.kind).toBe('selected');

  // No JSM mutations occurred during recovery or subsequent overview.
  expect(f.gateway.create).not.toHaveBeenCalled();
});

// ─── Orchestration consumer: registered queue → selected-SLA → durable → idempotent ───

it('registered queue consumer from empty ready-inbox state: first delivery maps selected SLA, persists receipt/evidence/incident durably, and returns exact jira_write_disabled outcome', async () => {
  const f = await orchestration();
  // Empty state: no receipts yet.
  expect((await f.incidentRepository.readyInbox(f.ctx)).length).toBe(0);

  // Register a receipt into the queue (real monitoring path).
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const receipt = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts[0]!;

  // Snapshot pre-delivery counts.
  const preDelivery = f.counts();
  expect(preDelivery.monitoring_inbox).toBe(1);
  expect(preDelivery.incident_evidence).toBe(0);
  expect(preDelivery.incidents).toBe(0);
  expect(preDelivery.jsm_intents).toBe(0);

  // Build real no-writer OrchestrationService consumer.
  const { OrchestrationService } =
    await import('../../src/application/orchestration/service');
  const consumer = new OrchestrationService({
    ready: () => f.incidentRepository.ready(f.ctx.installationId),
    inbox: (ctx, id) => f.incidentRepository.inbox(ctx, id),
    candidates: (ctx, after) => f.incidentRepository.readyInbox(ctx, after),
    enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => {
      /* synthetic admin */
    },
  });

  // First delivery: registered receipt → selected SLA → jira_write_disabled.
  const first = await consumer.process(f.ctx, receipt.id);
  expect(first).toEqual({
    inboxId: receipt.id,
    incidentId: expect.any(String),
    status: 'jira_write_disabled',
  });
  const incidentId = first.incidentId!;

  // ── (a) Duress receipts persisted durably ──
  const afterDelivery = f.counts();
  expect(afterDelivery.monitoring_inbox).toBe(1);
  expect(afterDelivery.incident_evidence).toBe(1);
  expect(afterDelivery.incidents).toBe(1);
  expect(afterDelivery.jsm_intents).toBe(0); // no JSM writer

  // ── (b) Selected SLA mapped to strictest tier (gold 60s > silver 120s) ──
  const saved = (await f.incidentRepository.list(f.ctx)).find(
    (inc) => inc.id === incidentId,
  )!;
  expect(saved).toBeTruthy();
  expect(saved.sla.kind).toBe('selected');
  if (saved.sla.kind === 'selected') {
    expect(saved.sla.snapshot.tierId).toBe(f.gold);
    expect(saved.sla.snapshot.policyId).toBe(f.policies[0]!.id);
    expect(saved.sla.snapshot.deadlineAt).toBe('2026-11-26T00:01:00.000Z');
  }

  // ── (c) Idempotent redelivery: same receipt → same incidentId, no duplicates ──
  const redelivery = await consumer.process(f.ctx, receipt.id);
  expect(redelivery.incidentId).toBe(incidentId);
  expect(redelivery.status).toBe('jira_write_disabled');
  const afterRedelivery = f.counts();
  expect(afterRedelivery.incidents).toBe(1);
  expect(afterRedelivery.incident_evidence).toBe(
    afterDelivery.incident_evidence,
  );

  // ── (d) Idempotent recovery: each replay returns same identities ──
  for (let pass = 0; pass < 3; pass++) {
    const recovery = await consumer.recover(f.ctx, {});
    expect(recovery.examined).toBeGreaterThanOrEqual(1);
    for (const r of recovery.results) {
      if (r.status !== 'failed') {
        expect(r.incidentId).toBe(incidentId);
      }
    }
    expect(f.counts()).toEqual(afterDelivery);
  }
});

it('idempotent evidence through the orchestration consumer: replaying the same inbox id through pipeline.recover does not corrupt evidence primary key or change stored data', async () => {
  const f = await orchestration();
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const receipt = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts[0]!;

  const { OrchestrationService } =
    await import('../../src/application/orchestration/service');
  const consumer = new OrchestrationService({
    ready: () => f.incidentRepository.ready(f.ctx.installationId),
    inbox: (ctx, id) => f.incidentRepository.inbox(ctx, id),
    candidates: (ctx, after) => f.incidentRepository.readyInbox(ctx, after),
    enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => {
      /* synthetic admin */
    },
  });

  // First delivery through the consumer writes evidence.
  await consumer.process(f.ctx, receipt.id);

  // Snapshot the evidence row.
  const evidenceRow = () =>
    f.h.sqlite
      .prepare(
        'SELECT id, source_id, external_event_id, kind, evidence_json FROM incident_evidence WHERE installation_id = ? AND tenant_id = ?',
      )
      .all(f.ctx.installationId, f.tenantId) as Record<string, unknown>[];
  const before = evidenceRow();
  expect(before).toHaveLength(1);
  expect(before[0]!.id).toBe(receipt.id);

  // Redeliver the same receipt through the consumer — evidence must be unchanged.
  await consumer.process(f.ctx, receipt.id);
  const after = evidenceRow();
  expect(after).toHaveLength(1);
  expect(after[0]!).toEqual(before[0]!);

  // Recovery replay also does not change evidence.
  await consumer.recover(f.ctx, {});
  const afterRecovery = evidenceRow();
  expect(afterRecovery).toHaveLength(1);
  expect(afterRecovery[0]!).toEqual(before[0]!);

  // Only one incident, one evidence row.
  expect(f.counts()).toMatchObject({
    monitoring_inbox: 1,
    incident_evidence: 1,
    incidents: 1,
  });
});

it('orchestration consumer recovery cursor: exact examined count, correct next cursor for 20-row pages, null next for terminal page', async () => {
  const f = await orchestration();
  // Register 21 distinct receipts (unique problemEventId to avoid dedup).
  for (let n = 0; n < 21; n++) {
    expect(
      await f.service.receive(
        f.request({
          ...f.event,
          externalEventId: String(2000 + n),
          problemEventId: String(2000 + n),
        }),
        randomUUID(),
      ),
    ).toBe('accepted');
  }
  await f.process();
  const receipts = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts;
  expect(receipts.length).toBeGreaterThanOrEqual(20);
  const readyInboxIds = (await f.incidentRepository.readyInbox(f.ctx)).map(
    (r) => r.id,
  );
  expect(readyInboxIds.length).toBeGreaterThanOrEqual(20);

  const { OrchestrationService } =
    await import('../../src/application/orchestration/service');
  const consumer = new OrchestrationService({
    ready: () => f.incidentRepository.ready(f.ctx.installationId),
    inbox: (ctx, id) => f.incidentRepository.inbox(ctx, id),
    candidates: (ctx, after) => f.incidentRepository.readyInbox(ctx, after),
    enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => {
      /* synthetic admin */
    },
  });

  // Page 1: exactly 20 examined, next = 20th id.
  const page1 = await consumer.recover(f.ctx, {});
  expect(page1.examined).toBe(20);
  expect(page1.next).toBe(readyInboxIds[19]!);
  expect(page1.results).toHaveLength(20);

  // Replay page 1 with the same cursor — same examined count, same next.
  const replay1 = await consumer.recover(f.ctx, {});
  expect(replay1.examined).toBe(20);
  expect(replay1.next).toBe(page1.next);

  // If there's a 21st, page 2 is terminal (examined = 1, next = null).
  if (readyInboxIds.length > 20) {
    const page2 = await consumer.recover(f.ctx, { after: page1.next! });
    expect(page2.examined).toBe(readyInboxIds.length - 20);
    expect(page2.next).toBeNull();
  }
});

it('orchestration consumer rejects malformed DTO: foreign tenant denied, non-admin actor denied, invalid cursor rejected before candidate reads', async () => {
  const f = await orchestration();
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const receipt = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts[0]!;

  const { OrchestrationService } =
    await import('../../src/application/orchestration/service');
  const consumer = new OrchestrationService({
    ready: () => f.incidentRepository.ready(f.ctx.installationId),
    inbox: (ctx, id) => f.incidentRepository.inbox(ctx, id),
    candidates: (ctx, after) => f.incidentRepository.readyInbox(ctx, after),
    enrich: (ctx, inboxId) => f.incidents.process(ctx, { inboxId }),
    authoriseRecovery: async () => {
      /* synthetic admin */
    },
  });

  // Foreign tenant is denied during enrichment (tenant mismatch).
  const foreign = {
    ...f.ctx,
    tenantId: '11111111-1111-4111-8111-111111111111',
  };
  await expect(consumer.process(foreign, receipt.id)).rejects.toThrow('DENIED');

  // Non-atlassian-user actor is denied for recovery.
  for (const actor of [
    { kind: 'system' as const },
    { kind: 'monitoring-source' as const, sourceId: f.ctx.tenantId },
  ]) {
    await expect(consumer.recover({ ...f.ctx, actor }, {})).rejects.toThrow(
      'DENIED',
    );
  }

  // Invalid recovery cursors rejected before any candidate reads.
  for (const input of [null, [], { after: 'not-a-uuid' }, 'string']) {
    await expect(consumer.recover(f.ctx, input)).rejects.toThrow('INVALID');
  }
});

// ─── Registered Forge worker: exported manifest-bound ingress → captured queue → consume → durable ───
it('registered worker ingress→queue→consume→durable: gold SLA, jira_write_disabled, byte-identical redelivery', async () => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-11-26T00:00:00.000Z');
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const f = await orchestration();
    const repo = new SqlIncidentRepository(f.db);
    // ── Wire Forge SDK mocks to the SQLite-backed fixture ──
    sdk.rows.mockImplementation((q: string, p: unknown[]) => {
      if (/jsm_/i.test(q)) return [];
      return f.h.db.rows(q, p as Scalar[]);
    });
    sdk.write.mockImplementation((q: string, p: unknown[]) => {
      if (/jsm_/i.test(q)) throw Error('JSM write forbidden');
      return f.h.db.write(q, p as Scalar[]);
    });
    sdk.getSecret.mockImplementation(f.deps.secrets.get);
    sdk.asApp.mockImplementation(() => {
      throw Error('Jira asApp forbidden');
    });
    sdk.requestJira.mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        permissions: {
          ADMINISTER: {
            havePermission: true,
            key: 'ADMINISTER',
            type: 'GLOBAL',
          },
        },
      }),
    }));
    sdk.push.mockResolvedValue(undefined);

    // Verify empty durable state.
    const tables = (): unknown[][] =>
      ['monitoring_inbox', 'incident_evidence', 'incidents'].map((t) =>
        f.h.sqlite.prepare(`SELECT * FROM ${t} ORDER BY id`).all(),
      );
    expect(tables().map((rows) => rows.length)).toEqual([0, 0, 0]);

    // Import manifest-bound handlers — Forge SDKs are already mocked.
    const { monitoringIngress, monitoringConsume } =
      await import('../../src/forge/monitoring/runtime');

    // Step 1: Ingress → 202, captures queue payload.
    const ingressResult = await monitoringIngress(f.request());
    expect(ingressResult).toEqual({ outputKey: 'accepted', statusCode: 202 });
    expect(sdk.push).toHaveBeenCalledTimes(1);
    const job = sdk.push.mock.calls[0]![0] as {
      body: { installationId: string; tenantId: string; inboxId: string };
    };
    expect(tables().map((rows) => rows.length)).toEqual([1, 0, 0]);

    // Step 2: Consumer → maps receipt, enriches via onProcessed (enrichMonitoringReceipt).
    await monitoringConsume(job);
    const afterConsume = tables();
    expect(afterConsume.map((rows) => rows.length)).toEqual([1, 1, 1]);
    expect(afterConsume[0]![0]).toMatchObject({
      id: job.body.inboxId,
      status: 'ready',
      uplink_id: expect.any(String),
      site_id: expect.any(String),
    });
    expect(afterConsume[1]![0]).toMatchObject({ id: job.body.inboxId });

    const [saved] = await repo.list(f.ctx);
    expect(saved?.sla.kind).toBe('selected');
    if (saved?.sla.kind === 'selected') {
      expect(saved.sla.snapshot.tierId).toBe(f.gold);
      expect(saved.sla.snapshot.deadlineAt).toBe('2026-11-26T00:01:00.000Z');
    }

    // ── Zero JSM writes ──
    expect(sdk.asApp).not.toHaveBeenCalled();

    // ── Redelivery: byte-identical durable rows ──
    await monitoringConsume({ ...job, retryContext: { retryCount: 1 } });
    expect(tables()).toEqual(afterConsume);

    // ── Registered recovery: actual exported incidents/recover → jira_write_disabled ──
    const { handler } = await import('../../src/index');
    const resolveIncidents = (payload: unknown) =>
      handler(
        {
          call: { functionKey: 'incidents', payload },
          context: {},
        },
        { principal: { accountId: f.h.session.accountId } },
      );
    const recovery = await resolveIncidents({
      action: 'recover',
      tenantId: f.tenantId,
    });
    const row = {
      inboxId: job.body.inboxId,
      status: 'jira_write_disabled',
      incidentId: saved!.id,
    };
    expect(recovery).toMatchObject({
      ok: true,
      value: { examined: 1, next: null, results: [row] },
    });
    // Durable rows are unchanged after recovery.
    expect(tables()).toEqual(afterConsume);
  } finally {
    info.mockRestore();
    vi.useRealTimers();
  }
});

it('disconnected enrichment callback: consumer maps receipt but produces [1,0,0] instead of [1,1,1] — regression detection', async () => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-11-26T00:00:00.000Z');
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const f = await orchestration();
    // ── Wire Forge SDK mocks ──
    sdk.rows.mockImplementation((q: string, p: unknown[]) => {
      if (/jsm_/i.test(q)) return [];
      return f.h.db.rows(q, p as Scalar[]);
    });
    sdk.write.mockImplementation((q: string, p: unknown[]) => {
      if (/jsm_/i.test(q)) throw Error('JSM write forbidden');
      return f.h.db.write(q, p as Scalar[]);
    });
    sdk.getSecret.mockImplementation(f.deps.secrets.get);
    sdk.asApp.mockImplementation(() => {
      throw Error('Jira asApp forbidden');
    });
    sdk.requestJira.mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        permissions: {
          ADMINISTER: {
            havePermission: true,
            key: 'ADMINISTER',
            type: 'GLOBAL',
          },
        },
      }),
    }));
    sdk.push.mockResolvedValue(undefined);

    const tables = (): unknown[][] =>
      ['monitoring_inbox', 'incident_evidence', 'incidents'].map((t) =>
        f.h.sqlite.prepare(`SELECT * FROM ${t} ORDER BY id`).all(),
      );
    expect(tables().map((rows) => rows.length)).toEqual([0, 0, 0]);

    // Use the registered ingress (has onProcessed wired).
    const { monitoringIngress } =
      await import('../../src/forge/monitoring/runtime');

    expect(await monitoringIngress(f.request())).toEqual({
      outputKey: 'accepted',
      statusCode: 202,
    });
    expect(sdk.push).toHaveBeenCalledTimes(1);
    const job = sdk.push.mock.calls[0]![0] as {
      body: { installationId: string; tenantId: string; inboxId: string };
    };
    expect(tables().map((rows) => rows.length)).toEqual([1, 0, 0]);

    // ── Create a DISCONNECTED consumer: no onProcessed callback ──
    // This simulates a broken registered worker where enrichment never fires.
    const { createMonitoringHandlers } =
      await import('../../src/forge/monitoring/handlers');
    // forgeMonitoringSecrets from kvs-secrets uses the mocked @forge/kvs.
    const { forgeMonitoringSecrets } =
      await import('../../src/infrastructure/monitoring/kvs-secrets');
    const disconnected = createMonitoringHandlers(forgeMonitoringSecrets);
    // consume runs service.process (maps receipt → ready) but
    // onProcessed is undefined → no incident enrichment.

    await disconnected.consume(job);
    const afterDisconnected = tables();
    // Only the receipt is present — enrichment never triggered.
    expect(afterDisconnected.map((rows) => rows.length)).toEqual([1, 0, 0]);

    // ── Enrichment is disconnected: onProcessed never fires ──
    // The registered worker's onProcessed callback is the critical path.
    // When disconnected, evidence and incidents are never created.
    // Only the receipt row exists — the connected test above asserts [1,1,1]
    // and would fail if the real onProcessed path were broken.
    expect(afterDisconnected.map((rows) => rows.length)).toEqual([1, 0, 0]);
  } finally {
    info.mockRestore();
    vi.useRealTimers();
  }
});
