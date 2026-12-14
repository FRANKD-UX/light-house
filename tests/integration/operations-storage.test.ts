// Adapted SQLite + server-authority test port. Not Forge/TiDB/Jira native acceptance.
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { monitoringFixture } from '../support/monitoring';
import { migrateIncidents } from '../../src/infrastructure/sql/incident-migrations';
import { migrateJsm } from '../../src/infrastructure/sql/jsm-migrations';
import {
  migrateOperations,
  operationsMigrations,
} from '../../src/infrastructure/sql/operations-migrations';
import { SqlOperationsRepository } from '../../src/infrastructure/sql/operations-repository';
import { SqlIncidentRepository } from '../../src/infrastructure/sql/incident-repository';
import {
  gateTemplates,
  OperationService,
} from '../../src/application/operations/service';
import { SqlOperationAuthority } from '../../src/infrastructure/operations/authority';
import type { GateRecord } from '../../src/application/operations/contracts';
import type {
  Incident,
  IncidentEvidence,
} from '../../src/domain/incidents/model';
import type { SqlDriver } from '../../src/infrastructure/sql/driver';
import { installJsmSqliteClock } from '../support/sqlite';
import { InventoryError } from '../../src/domain/inventory/model';
async function fixture(migrate = true) {
  const f = await monitoringFixture();
  installJsmSqliteClock(f.h.sqlite, f.deps.now);
  let beforeWrite:
    ((...args: Parameters<SqlDriver['write']>) => Promise<void> | void) | null =
    null;
  let afterRead: ((query: string) => Promise<void>) | null = null;
  const db: SqlDriver = {
    async rows<T>(query: string, params: Parameters<SqlDriver['rows']>[1]) {
      const rows = await f.h.db.rows<T>(query, params);
      await afterRead?.(query);
      return rows;
    },
    write: async (query, params) => {
      await beforeWrite?.(query, params);
      return f.h.db.write(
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
      );
    },
  };
  const ddl = vi.fn(async (statement: string) =>
    f.h.sqlite.exec(
      statement
        .replace(/ CHARACTER SET utf8mb4 COLLATE utf8mb4_bin/g, '')
        .replace(/,\s*INDEX \w+ \([^)]*\)/g, '')
        .replace(/UNIQUE KEY \w+/g, 'UNIQUE'),
    ),
  );
  await migrateIncidents(db, ddl, f.ctx.installationId, f.deps.now);
  await migrateJsm(db, ddl, f.ctx.installationId, f.deps.now);
  const migrateV5 = () =>
    migrateOperations(db, ddl, f.ctx.installationId, f.deps.now);
  if (migrate) await migrateV5();
  const repo = new SqlOperationsRepository(db, f.deps.now),
    incidents = new SqlIncidentRepository(db),
    topology = await f.topology();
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
  const noc = await save('teams', {
      code: 'synthetic-noc',
      name: 'Synthetic NOC',
    }),
    department = await save('teams', {
      code: 'synthetic-department',
      name: 'Synthetic department',
    });
  const assignee = await save('assignees', {
    atlassian_account_id: f.h.session.accountId,
    display_alias: 'Synthetic engineer',
    mapping_method: 'manual',
  });
  const membership = await save('team_memberships', {
    team_id: noc,
    assignee_id: assignee,
    role: 'engineer',
    effective_until: null,
  });
  await save('team_memberships', {
    team_id: department,
    assignee_id: assignee,
    role: 'engineer',
    effective_until: null,
  });
  const tier = await save('sla_tiers', {
    code: 'operations',
    name: 'Synthetic operations SLA',
  });
  expect(await f.service.receive(f.request(), randomUUID())).toBe('accepted');
  await f.process();
  const receipt = (await f.service.overview({ tenantId: f.tenantId }))
    .receipts[0]!;
  const original = (await incidents.inbox(f.ctx, receipt.id))!;
  await incidents.recordEvidence(f.ctx, original);
  const incident: Incident = {
    id: randomUUID(),
    installationId: f.ctx.installationId,
    tenantId: f.tenantId,
    sourceId: original.sourceId,
    problemEventId: original.event.problemEventId,
    correlationId: randomUUID(),
    occurredAt: f.event.occurredAt,
    createdAt: f.event.occurredAt,
    version: 1,
    state: 'new',
    impact: {
      confidence: 'known',
      reason: 'COMPLETE',
      siteId: topology.siteId,
      uplinkId: topology.uplinkId,
      carrierId: randomUUID(),
      affectedCustomerIds: [],
      affectedServiceIds: [],
      potentiallyAffectedCustomerIds: [],
      potentiallyAffectedServiceIds: [],
      uncertainServiceIds: [],
      protectedServiceIds: [],
      tierIds: [tier],
    },
    sla: {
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
        startedAt: f.event.occurredAt,
        durationSeconds: 600,
        warningSeconds: 300,
        warningAt: '2026-11-26T00:05:00.000Z',
        deadlineAt: '2026-11-26T00:10:00.000Z',
      },
    },
  };
  await incidents.createIfAbsent(f.ctx, incident);
  let teamId = noc;
  const service = new OperationService({
    repository: repo,
    now: f.deps.now,
    id: randomUUID,
    digest: (canonical) => createHash('sha256').update(canonical).digest('hex'),
    authorise: async () => ({
      tenantId: f.tenantId,
      role: 'admin',
      assigneeId: assignee,
      teamId,
      nocTeamId: noc,
    }),
  });
  const command = (kind: string, expected: number, extra = {}) => ({
    commandId: randomUUID(),
    incidentId: incident.id,
    kind,
    expected,
    ...extra,
  });
  const initialise = async () => {
    expect(await repo.configure(f.ctx, { nocTeamId: noc, version: 1 }, 0)).toBe(
      true,
    );
    const cmd = command('initialise', 0);
    const result = await service.execute(f.ctx, cmd);
    return { cmd, result };
  };
  const gate = async (
    kind: GateRecord['kind'],
    gateFields: Record<string, unknown>,
  ) => {
    const current = (await repo.load(f.ctx, incident.id))!;
    const record: GateRecord = {
      installationId: f.ctx.installationId,
      tenantId: f.tenantId,
      incidentId: incident.id,
      id: randomUUID(),
      kind,
      template: gateTemplates[kind]!,
      templateVersion: 1,
      incidentVersion: current.incident.version,
      factsVersion: (await repo.facts(f.ctx, incident.id)).revision,
      evaluatedAt: f.deps.now(),
      validUntil: '2026-11-26T00:05:00.000Z',
      fields: gateFields,
    };
    return {
      record,
      saved: await repo.saveGate(f.ctx, record, {
        teamId,
        assigneeId: assignee,
      }),
    };
  };
  const appendEvidence = (
    overrides: Partial<IncidentEvidence> = {},
    eventOverrides: Partial<IncidentEvidence['event']> = {},
  ) => {
    const entry: IncidentEvidence = {
      ...original,
      ...overrides,
      inboxId: randomUUID(),
      event: {
        ...original.event,
        externalEventId: String(200 + f.h.statements.length),
        kind: 'update',
        ...eventOverrides,
      },
    };
    f.h.sqlite
      .prepare('INSERT INTO incident_evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        f.ctx.installationId,
        f.tenantId,
        entry.inboxId,
        entry.sourceId,
        entry.event.problemEventId,
        entry.event.externalEventId,
        entry.event.kind,
        JSON.stringify(entry),
      );
    return entry;
  };
  return {
    ...f,
    repo,
    db,
    ddl,
    migrateV5,
    service,
    incident,
    original,
    noc,
    department,
    assignee,
    membership,
    tier,
    command,
    initialise,
    gate,
    appendEvidence,
    setTeam: (id: string) => {
      teamId = id;
    },
    setBeforeWrite: (callback: typeof beforeWrite) => {
      beforeWrite = callback;
    },
    setAfterRead: (callback: typeof afterRead) => {
      afterRead = callback;
    },
  };
}
const operationalFields = {
  diagnosticFindings: 'Synthetic diagnosis',
  escalationJustification: 'Synthetic rationale',
  supportingEvidence: 'Synthetic evidence',
  receivingCapability: true,
  accountableEngineer: true,
  outstandingActions: 'None',
};

async function readyForWork() {
  const f = await fixture();
  await f.initialise();
  await f.service.execute(f.ctx, f.command('acknowledge', 1));
  await f.service.execute(f.ctx, f.command('triage', 2));
  await f.gate('start_work', operationalFields);
  return f;
}

describe('departmental mutation boundaries', () => {
  it('does not consume an already materialised command ID after a stale receipt read', async () => {
    const f = await readyForWork();
    const winner = f.command('start_work', 3);
    f.setAfterRead(async (query) => {
      if (!query.startsWith('SELECT r.fingerprint')) return;
      f.setAfterRead(null);
      await f.service.execute(f.ctx, winner);
      await f.gate('request_handoff', operationalFields);
    });
    await expect(
      f.service.execute(
        f.ctx,
        f.command('request_handoff', 4, {
          commandId: winner.commandId,
          targetTeamId: f.department,
        }),
      ),
    ).rejects.toThrow('CONFLICT');
    expect(await f.repo.load(f.ctx, f.incident.id)).toMatchObject({
      incident: { version: 4, ownerTeamId: f.noc, pendingHandoff: null },
      pending: null,
    });
    expect(await f.repo.history(f.ctx, f.incident.id)).toHaveLength(4);
  });

  it.each([
    'deleted',
    'changed checklist',
    'expired',
    'held',
    'actor expired',
  ] as const)(
    'blocks a handoff when its checklist or state becomes %s at the write',
    async (condition) => {
      const f = await readyForWork();
      await f.service.execute(f.ctx, f.command('start_work', 3));
      const { record } = await f.gate('request_handoff', operationalFields);
      const actorExpiresAt = '2026-11-26T00:00:10.000Z';
      if (condition === 'actor expired')
        f.h.sqlite
          .prepare(
            'UPDATE team_memberships SET effective_until = ? WHERE id = ?',
          )
          .run(actorExpiresAt, f.membership);
      f.setBeforeWrite((query) => {
        if (!query.startsWith('UPDATE operations_state SET version')) return;
        f.setBeforeWrite(null);
        if (condition === 'deleted')
          f.h.sqlite
            .prepare('DELETE FROM operations_gates WHERE id = ?')
            .run(record.id);
        if (condition === 'changed checklist')
          f.h.sqlite
            .prepare('UPDATE operations_gates SET gate_json = ? WHERE id = ?')
            .run(
              JSON.stringify({
                ...record,
                fields: { ...operationalFields, receivingCapability: false },
              }),
              record.id,
            );
        if (condition === 'expired') f.setNow(record.validUntil);
        if (condition === 'actor expired') f.setNow(actorExpiresAt);
        if (condition === 'held') {
          f.h.sqlite
            .prepare(
              'UPDATE operations_state SET aggregate_json = json_set(aggregate_json, ?, json(?)) WHERE incident_id = ?',
            )
            .run(
              '$.lease',
              JSON.stringify({ token: randomUUID(), until: record.validUntil }),
              f.incident.id,
            );
        }
      });
      await expect(
        f.service.execute(
          f.ctx,
          f.command('request_handoff', 4, { targetTeamId: f.department }),
        ),
      ).rejects.toThrow('CONFLICT');
      expect(await f.repo.load(f.ctx, f.incident.id)).toMatchObject({
        incident: { version: 4, ownerTeamId: f.noc, pendingHandoff: null },
        pending: null,
      });
      expect(await f.repo.history(f.ctx, f.incident.id)).toHaveLength(4);
    },
  );

  it('holds a different command after a committed write loses its response and repairs only the original intent', async () => {
    const f = await readyForWork();
    await f.service.execute(f.ctx, f.command('start_work', 3));
    await f.gate('request_handoff', operationalFields);
    const command = f.command('request_handoff', 4, {
      targetTeamId: f.department,
    });
    f.setBeforeWrite(async (query, params) => {
      if (!query.startsWith('UPDATE operations_state SET version')) return;
      f.setBeforeWrite(null);
      expect(await f.h.db.write(query, params)).toBe(1);
      throw new InventoryError('UNAVAILABLE');
    });
    await expect(f.service.execute(f.ctx, command)).rejects.toThrow(
      'UNAVAILABLE',
    );
    const held = (await f.repo.load(f.ctx, f.incident.id))!;
    expect(held.incident).toMatchObject({
      version: 5,
      ownerTeamId: f.noc,
      pendingHandoff: { targetTeamId: f.department },
    });
    expect(held.pending?.audit).toMatchObject({
      commandId: command.commandId,
      action: 'request_handoff',
      fromOwner: f.noc,
      toOwner: f.noc,
      assigneeId: f.assignee,
    });
    await expect(
      f.service.execute(
        f.ctx,
        f.command('request_handoff', 5, { targetTeamId: f.department }),
      ),
    ).rejects.toThrow('REPAIR_REQUIRED');
    expect(await f.service.execute(f.ctx, command)).toEqual(
      held.pending?.receipt.result,
    );
    expect(await f.repo.history(f.ctx, f.incident.id)).toHaveLength(5);
    expect(await f.repo.load(f.ctx, f.incident.id)).toMatchObject({
      incident: held.incident,
      pending: null,
    });
  });
  it('preserves a hold installed after projection repair read the pending intent', async () => {
    const f = await readyForWork();
    await f.service.execute(f.ctx, f.command('start_work', 3));
    await f.gate('request_handoff', operationalFields);
    f.h.failNext('INSERT INTO operations_audit');
    const command = f.command('request_handoff', 4, {
      targetTeamId: f.department,
    });
    expect(await f.service.execute(f.ctx, command)).toMatchObject({
      pendingMaterialisation: true,
    });
    const lease = { token: randomUUID(), until: '2026-11-26T00:01:00.000Z' };
    f.setBeforeWrite((query) => {
      if (!query.startsWith('UPDATE operations_state SET aggregate_json'))
        return;
      f.setBeforeWrite(null);
      f.h.sqlite
        .prepare(
          'UPDATE operations_state SET aggregate_json = json_set(aggregate_json, ?, json(?)) WHERE incident_id = ?',
        )
        .run('$.lease', JSON.stringify(lease), f.incident.id);
    });
    expect(
      await f.repo.materialise(f.ctx, f.incident.id, command.commandId),
    ).toBe(false);
    expect(await f.repo.load(f.ctx, f.incident.id)).toMatchObject({
      lease,
      pending: { receipt: { commandId: command.commandId } },
    });
    expect(
      await f.repo.receipt(f.ctx, f.incident.id, command.commandId),
    ).toBeNull();
    f.setNow(lease.until);
    await expect(f.service.execute(f.ctx, command)).rejects.toThrow(
      'REPAIR_REQUIRED',
    );
  });

  it('rejects checklist insertion when the exact receiving membership is revoked, even with another active team', async () => {
    const f = await readyForWork();
    await f.service.execute(f.ctx, f.command('start_work', 3));
    await f.gate('request_handoff', operationalFields);
    await f.service.execute(
      f.ctx,
      f.command('request_handoff', 4, { targetTeamId: f.department }),
    );
    f.setTeam(f.department);
    f.setBeforeWrite((query) => {
      if (!query.startsWith('INSERT INTO operations_gates')) return;
      f.setBeforeWrite(null);
      f.h.sqlite
        .prepare(
          'UPDATE team_memberships SET status = ? WHERE team_id = ? AND assignee_id = ?',
        )
        .run('revoked', f.department, f.assignee);
    });
    await expect(
      f.service.recordChecklist(f.ctx, {
        incidentId: f.incident.id,
        expected: 5,
        kind: 'accept_handoff',
        fields: operationalFields,
      }),
    ).rejects.toThrow('CONFLICT');
    const current = (await f.repo.load(f.ctx, f.incident.id))!;
    expect(await f.repo.gate(f.ctx, current, 'accept_handoff')).toBeNull();
  });
});

describe('operations durable SQL state and recovery simulation', () => {
  it('rejects a backwards server clock at the final command and checklist writes', async () => {
    const f = await fixture();
    await f.initialise();
    f.setNow('2026-11-26T00:01:00.000Z');
    await f.service.execute(f.ctx, f.command('acknowledge', 1));
    f.setNow('2026-11-26T00:00:30.000Z');
    await expect(
      f.service.execute(f.ctx, f.command('triage', 2)),
    ).rejects.toThrow('CONFLICT');
    expect((await f.repo.load(f.ctx, f.incident.id))!.incident.version).toBe(2);
    expect((await f.gate('start_work', operationalFields)).saved).toBe(false);
    expect(await f.repo.history(f.ctx, f.incident.id)).toHaveLength(2);
    f.setNow('2026-11-26T00:02:00.000Z');
    expect(
      await f.service.execute(f.ctx, f.command('triage', 2)),
    ).toMatchObject({ version: 3, state: 'triage' });
  });
  it('runs additive v005 only after v004 and resumes a failed checkpoint without touching old readiness', async () => {
    const f = await fixture(false);
    f.ddl.mockClear();
    f.h.sqlite.prepare('UPDATE jsm_schema_state SET ready = 0').run();
    await expect(f.migrateV5()).rejects.toThrow('NOT_READY');
    expect(f.ddl).not.toHaveBeenCalled();
    f.h.sqlite.prepare('UPDATE jsm_schema_state SET ready = 1').run();
    const original = f.ddl.getMockImplementation()!;
    let count = 0;
    f.ddl.mockImplementation(async (query) => {
      if (++count === 4) throw new Error('synthetic DDL fault');
      return original(query);
    });
    await expect(f.migrateV5()).rejects.toThrow('NOT_READY');
    expect(await f.repo.ready(f.ctx.installationId)).toBe(false);
    f.ddl.mockImplementation(original);
    f.ddl.mockClear();
    await f.migrateV5();
    expect(f.ddl.mock.calls.map(([q]) => q)).not.toContain(
      operationsMigrations[1]!.ddl,
    );
    expect(await f.repo.ready(f.ctx.installationId)).toBe(true);
    expect(
      f.h.sqlite
        .prepare('SELECT readiness, schema_version FROM installation_metadata')
        .get(),
    ).toMatchObject({ readiness: 'ready', schema_version: 1 });
    expect(
      f.h.sqlite
        .prepare('SELECT ready, schema_version FROM jsm_schema_state')
        .get(),
    ).toMatchObject({ ready: 1, schema_version: 4 });
    f.ddl.mockClear();
    await f.migrateV5();
    expect(f.ddl).toHaveBeenCalledTimes(1);
    f.h.sqlite
      .prepare('UPDATE operations_schema_state SET checkpoints = ?')
      .run('["unknown"]');
    await expect(f.migrateV5()).rejects.toThrow('NOT_READY');
  });
  it('initialises once, projects immutable audit/receipt and preserves source incident and SLA', async () => {
    const f = await fixture();
    const { cmd, result } = await f.initialise();
    expect(result).toMatchObject({
      version: 1,
      state: 'new',
      ownerTeamId: f.noc,
      pendingMaterialisation: false,
    });
    expect(await f.service.execute(f.ctx, cmd)).toEqual(result);
    const state = (await f.repo.load(f.ctx, f.incident.id))!;
    expect(state.pending).toBe(null);
    expect(state.nocTeamId).toBe(f.noc);
    expect(state.incident.sla).toEqual(
      f.incident.sla.kind === 'selected' ? f.incident.sla.snapshot : null,
    );
    expect(await f.repo.commandTeam(f.ctx, f.incident.id, cmd.commandId)).toBe(
      f.noc,
    );
    const audit = await f.repo.history(f.ctx, f.incident.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).not.toHaveProperty('accountId');
    expect(
      f.h.sqlite
        .prepare('SELECT COUNT(*) AS total FROM operations_receipts')
        .get(),
    ).toMatchObject({ total: 1 });
    expect(await f.repo.enriched(f.ctx, f.incident.id)).toEqual(f.incident);
    expect((await f.repo.list(f.ctx))[0]!.incident.id).toBe(f.incident.id);
  });
  it('keeps receipt hidden after partial projection and replays exact pending envelope after actor revocation', async () => {
    const f = await fixture();
    await f.repo.configure(f.ctx, { nocTeamId: f.noc, version: 1 }, 0);
    f.h.failNext('INSERT INTO operations_audit');
    const cmd = f.command('initialise', 0);
    expect(await f.service.execute(f.ctx, cmd)).toMatchObject({
      pendingMaterialisation: true,
    });
    expect(await f.repo.receipt(f.ctx, f.incident.id, cmd.commandId)).toBe(
      null,
    );
    expect(await f.repo.commandTeam(f.ctx, f.incident.id, cmd.commandId)).toBe(
      f.noc,
    );
    await expect(
      f.service.execute(f.ctx, f.command('acknowledge', 1)),
    ).rejects.toThrow('REPAIR_REQUIRED');
    const pending = (await f.repo.load(f.ctx, f.incident.id))!.pending;
    expect(pending?.receipt.commandId).toBe(cmd.commandId);
    f.h.sqlite
      .prepare('UPDATE tenant_memberships SET status = ? WHERE tenant_id = ?')
      .run('revoked', f.tenantId);
    // Projection repair is a separate trusted-administrator path, not a new transition.
    expect(await f.repo.materialise(f.ctx, f.incident.id, cmd.commandId)).toBe(
      true,
    );
    expect((await f.repo.load(f.ctx, f.incident.id))!.pending).toBe(null);
    expect(await f.repo.receipt(f.ctx, f.incident.id, cmd.commandId)).not.toBe(
      null,
    );
    expect(
      f.h.sqlite
        .prepare('SELECT COUNT(*) AS total FROM operations_audit')
        .get(),
    ).toMatchObject({ total: 1 });
  });
  it('uses exact CAS, rejects stale commands and refuses a new pending envelope', async () => {
    const f = await fixture();
    await f.initialise();
    const command = f.command('acknowledge', 1);
    const results = await Promise.allSettled([
      f.service.execute(f.ctx, command),
      f.service.execute(f.ctx, f.command('acknowledge', 1)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await f.repo.load(f.ctx, f.incident.id))!.incident.version).toBe(2);
    await expect(
      f.service.execute(f.ctx, f.command('triage', 1)),
    ).rejects.toThrow('CONFLICT');
  });
  it('retains handoff history and ownership until the target explicitly accepts', async () => {
    const f = await fixture();
    await f.initialise();
    await f.service.execute(f.ctx, f.command('acknowledge', 1));
    await f.service.execute(f.ctx, f.command('triage', 2));
    expect((await f.gate('start_work', operationalFields)).saved).toBe(true);
    await f.service.execute(f.ctx, f.command('start_work', 3));
    expect((await f.gate('request_handoff', operationalFields)).saved).toBe(
      true,
    );
    const requested = await f.service.execute(
      f.ctx,
      f.command('request_handoff', 4, { targetTeamId: f.department }),
    );
    expect(requested.ownerTeamId).toBe(f.noc);
    f.setTeam(f.department);
    expect((await f.gate('accept_handoff', operationalFields)).saved).toBe(
      true,
    );
    const accepted = await f.service.execute(
      f.ctx,
      f.command('accept_handoff', 5),
    );
    expect(accepted.ownerTeamId).toBe(f.department);
    expect(
      f.h.sqlite
        .prepare('SELECT COUNT(*) AS total FROM operations_handoff_history')
        .get(),
    ).toMatchObject({ total: 2 });
    const audit = await f.repo.history(f.ctx, f.incident.id);
    expect(
      audit.find((a) => a.action === 'request_handoff')?.targetTeamId,
    ).toBe(f.department);
  });
  it('counts all evidence revisions but only attributes recovery for the canonical original resource', async () => {
    const f = await fixture();
    expect(await f.repo.facts(f.ctx, f.incident.id)).toEqual({
      revision: 1,
      recoveryObservedAt: null,
    });
    f.appendEvidence(
      {},
      {
        kind: 'recovery',
        resourceId: 'synthetic:foreign',
        occurredAt: '2026-11-26T00:00:10.000Z',
      },
    );
    expect(await f.repo.facts(f.ctx, f.incident.id)).toEqual({
      revision: 2,
      recoveryObservedAt: null,
    });
    f.appendEvidence(
      {},
      { kind: 'recovery', occurredAt: '2026-11-26T00:00:20.000Z' },
    );
    expect(await f.repo.facts(f.ctx, f.incident.id)).toEqual({
      revision: 3,
      recoveryObservedAt: '2026-11-26T00:00:20.000Z',
    });
    f.h.sqlite
      .prepare('DELETE FROM incident_evidence WHERE kind = ?')
      .run('problem');
    await expect(f.repo.facts(f.ctx, f.incident.id)).rejects.toThrow(
      'NOT_READY',
    );
  });
  it('records recovery and explicit human validation without enabling resolve or close in the SQL composition', async () => {
    const f = await readyForWork();
    await f.service.execute(f.ctx, f.command('start_work', 3));
    f.appendEvidence({}, { kind: 'recovery', occurredAt: f.deps.now() });
    expect(await f.repo.facts(f.ctx, f.incident.id)).toMatchObject({
      recoveryObservedAt: f.deps.now(),
    });
    expect(await f.repo.load(f.ctx, f.incident.id)).toMatchObject({
      incident: { state: 'in_progress', version: 4, resolvedAt: null },
    });
    await f.gate('request_validation', {
      workCompleted: 'Synthetic recovery checks',
      supportingEvidence: 'Synthetic restoration',
      outstandingActions: 'None',
    });
    await f.service.execute(f.ctx, f.command('request_validation', 4));
    await f.gate('validate_restoration', {
      restorationEvidence: 'Synthetic restored service',
      impactReassessed: true,
      outstandingActions: 'None',
      validatorRecorded: true,
    });
    const validate = f.command('validate_restoration', 5);
    const validation = await f.service.execute(f.ctx, validate);
    expect(await f.service.execute(f.ctx, validate)).toEqual(validation);
    expect(validation).toMatchObject({
      state: 'restoration_validation',
      version: 6,
      pendingMaterialisation: false,
    });
    await f.gate('resolve', {
      closureEvidence: 'Synthetic operator review',
      outstandingActions: 'None',
      nativePermissionConfirmed: true,
    });
    await expect(
      f.service.execute(f.ctx, f.command('resolve', 6)),
    ).rejects.toThrow('NOT_READY');
    await expect(
      f.service.execute(f.ctx, f.command('close', 6)),
    ).rejects.toThrow('CONFLICT');
    const state = (await f.repo.load(f.ctx, f.incident.id))!;
    expect(state.incident).toMatchObject({
      state: 'restoration_validation',
      version: 6,
      recoveryObservedAt: f.deps.now(),
      restorationValidatedAt: f.deps.now(),
      resolvedAt: null,
    });
    expect(state.incident.sla).toEqual(
      f.incident.sla.kind === 'selected' && f.incident.sla.snapshot,
    );
    expect(await f.repo.history(f.ctx, f.incident.id)).toHaveLength(6);
  });
  it('atomically rejects evidence arriving between facts read and the state CAS', async () => {
    const f = await fixture();
    await f.initialise();
    let injected = false;
    f.setBeforeWrite((query) => {
      if (
        !injected &&
        query.startsWith('UPDATE operations_state SET version')
      ) {
        injected = true;
        f.appendEvidence({}, { resourceId: 'synthetic:conflicting-update' });
      }
    });
    await expect(
      f.service.execute(f.ctx, f.command('acknowledge', 1)),
    ).rejects.toThrow('CONFLICT');
    expect((await f.repo.load(f.ctx, f.incident.id))!.incident.version).toBe(1);
  });
  it.each(['tenant-membership', 'assignee', 'team-membership', 'team', 'tier'])(
    'rejects %s revocation at the final state write',
    async (kind) => {
      const f = await fixture();
      await f.initialise();
      let injected = false;
      f.setBeforeWrite((query) => {
        if (
          !injected &&
          query.startsWith('UPDATE operations_state SET version')
        ) {
          injected = true;
          if (kind === 'tenant-membership')
            f.h.sqlite
              .prepare(
                'UPDATE tenant_memberships SET status = ? WHERE tenant_id = ?',
              )
              .run('revoked', f.tenantId);
          else if (kind === 'assignee')
            f.h.sqlite
              .prepare('UPDATE assignees SET status = ? WHERE id = ?')
              .run('disabled', f.assignee);
          else if (kind === 'team-membership')
            f.h.sqlite
              .prepare('UPDATE team_memberships SET status = ? WHERE id = ?')
              .run('revoked', f.membership);
          else if (kind === 'team')
            f.h.sqlite
              .prepare('UPDATE teams SET status = ? WHERE id = ?')
              .run('retired', f.noc);
          else
            f.h.sqlite
              .prepare('UPDATE sla_tiers SET status = ? WHERE id = ?')
              .run('retired', f.tier);
        }
      });
      await expect(
        f.service.execute(f.ctx, f.command('acknowledge', 1)),
      ).rejects.toThrow('CONFLICT');
      expect((await f.repo.load(f.ctx, f.incident.id))!.incident.version).toBe(
        1,
      );
    },
  );
  it('binds stored gates to current facts/version and keeps actor attribution out of the gate DTO', async () => {
    const f = await fixture();
    await f.initialise();
    const current = (await f.repo.load(f.ctx, f.incident.id))!;
    const { record, saved } = await f.gate('start_work', operationalFields);
    const recorder = { teamId: f.noc, assigneeId: f.assignee };
    expect(saved).toBe(true);
    expect(await f.repo.gate(f.ctx, current, 'start_work')).toEqual(record);
    expect(await f.repo.gate(f.ctx, current, 'acknowledge')).toBe(null);
    expect(record).not.toHaveProperty('actor_id');
    expect(
      await f.repo.saveGate(
        f.ctx,
        {
          ...record,
          id: randomUUID(),
          incidentVersion: 2,
        },
        recorder,
      ),
    ).toBe(false);
    expect(
      await f.repo.saveGate(
        f.ctx,
        {
          ...record,
          id: randomUUID(),
          factsVersion: 2,
        },
        recorder,
      ),
    ).toBe(false);
    await expect(
      f.repo.saveGate(
        f.ctx,
        {
          ...record,
          id: randomUUID(),
          fields: { ...record.fields, extra: 'private' },
        },
        recorder,
      ),
    ).rejects.toThrow('INVALID');
    f.appendEvidence();
    expect(await f.repo.gate(f.ctx, current, 'start_work')).toBe(null);
    expect(
      await f.repo.nativeConfirmation(f.ctx, f.incident.id, 'resolve'),
    ).toBe(null);
  });
  it('denies wrong tenant/installation and prevents NOC configuration drift on existing incidents', async () => {
    const f = await fixture();
    await f.initialise();
    await expect(
      f.repo.load(
        { ...f.ctx, installationId: 'foreign-synthetic' },
        f.incident.id,
      ),
    ).rejects.toThrow('NOT_READY');
    const other = (
      await f.h.service.bootstrap({
        name: 'Synthetic second ISP',
        slug: 'synthetic-second',
      })
    ).tenantId;
    expect(
      await f.repo.load({ ...f.ctx, tenantId: other }, f.incident.id),
    ).toBe(null);
    expect(await f.repo.configuration({ ...f.ctx, tenantId: other })).toBe(
      null,
    );
    expect(
      await f.repo.configure(f.ctx, { nocTeamId: f.department, version: 2 }, 1),
    ).toBe(true);
    await expect(
      f.service.execute(f.ctx, f.command('acknowledge', 1)),
    ).rejects.toThrow('CONFLICT');
  });
});

async function assignmentFixture() {
  const f = await fixture();
  await f.initialise();
  await f.service.execute(f.ctx, f.command('acknowledge', 1));
  const mapped = async (
    accountId: string,
    code: string,
    teamRole: 'engineer' | 'lead',
    teamId = f.noc,
  ) => {
    await f.h.service.grant({
      tenantId: f.tenantId,
      accountId,
      role: 'operator',
      expiresAt: null,
      expected: null,
      status: 'active',
    });
    const assigneeId = (
      await f.h.service.save({
        tenantId: f.tenantId,
        entity: 'assignees',
        fields: {
          atlassian_account_id: accountId,
          display_alias: code,
          mapping_method: 'manual',
        },
        status: 'active',
      })
    ).id;
    const teamMembershipId = (
      await f.h.service.save({
        tenantId: f.tenantId,
        entity: 'team_memberships',
        fields: {
          team_id: teamId,
          assignee_id: assigneeId,
          role: teamRole,
          effective_until: null,
        },
        status: 'active',
      })
    ).id;
    return { assigneeId, teamMembershipId, accountId };
  };
  const target = await mapped(
    'synthetic-target-engineer',
    'Synthetic target',
    'engineer',
  );
  const lead = await mapped('synthetic-team-lead', 'Synthetic lead', 'lead');
  const authority = new SqlOperationAuthority(f.db, f.repo, f.deps.now);
  const operations = new OperationService({
    repository: f.repo,
    now: f.deps.now,
    id: randomUUID,
    digest: (canonical) => createHash('sha256').update(canonical).digest('hex'),
    authorise: (ctx, command) => authority.authorise(ctx, command),
  });
  const leadCtx = {
    ...f.ctx,
    actor: { kind: 'atlassian-user' as const, accountId: lead.accountId },
  };
  return {
    ...f,
    target,
    lead,
    leadCtx,
    operations,
    mapped,
    assign: (extra = {}) =>
      f.command('assign', 2, {
        targetAssigneeId: target.assigneeId,
        reason: 'Synthetic operational reassignment',
        ...extra,
      }),
  };
}

it('fences departmental decisions to freshly mapped origin and receiver across the full transfer and return', async () => {
  const f = await assignmentFixture();
  const receiver = await f.mapped(
    'synthetic-receiver',
    'Synthetic receiver',
    'engineer',
    f.department,
  );
  const receivingCtx = {
    ...f.ctx,
    actor: { kind: 'atlassian-user' as const, accountId: receiver.accountId },
  };
  await f.operations.execute(f.ctx, f.command('triage', 2));
  const checklist = (
    ctx: typeof f.ctx | typeof receivingCtx,
    kind: string,
    expected: number,
    fields: Record<string, unknown> = operationalFields,
  ) =>
    f.operations.recordChecklist(ctx, {
      incidentId: f.incident.id,
      kind,
      expected,
      fields,
    });
  await checklist(f.ctx, 'start_work', 3);
  await f.operations.execute(f.ctx, f.command('start_work', 3));
  const request = async (expected: number) => {
    await checklist(f.ctx, 'request_handoff', expected);
    return f.operations.execute(
      f.ctx,
      f.command('request_handoff', expected, { targetTeamId: f.department }),
    );
  };
  expect(await request(4)).toMatchObject({
    version: 5,
    ownerTeamId: f.noc,
    ownerAssigneeId: f.assignee,
  });
  await expect(
    f.operations.execute(f.leadCtx, f.command('accept_handoff', 5)),
  ).rejects.toThrow('DENIED');
  await expect(
    f.operations.execute(
      { ...receivingCtx, installationId: 'synthetic-foreign-installation' },
      f.command('accept_handoff', 5),
    ),
  ).rejects.toThrow('NOT_READY');
  const foreign = (
    await f.h.service.bootstrap({
      name: 'Synthetic foreign ISP',
      slug: 'foreign-operations',
    })
  ).tenantId;
  await expect(
    f.operations.execute(
      { ...receivingCtx, tenantId: foreign },
      f.command('accept_handoff', 5),
    ),
  ).rejects.toThrow('NOT_READY');
  const reject = f.command('reject_handoff', 5, {
    reason: 'Synthetic missing capacity',
  });
  expect(await f.operations.execute(receivingCtx, reject)).toMatchObject({
    version: 6,
    ownerTeamId: f.noc,
    ownerAssigneeId: f.assignee,
  });
  await request(6);
  const accept = f.command('accept_handoff', 7);
  await checklist(f.ctx, 'request_handoff', 7);
  await expect(f.operations.execute(receivingCtx, accept)).rejects.toThrow(
    'NOT_READY',
  );
  await checklist(receivingCtx, 'accept_handoff', 7);
  const competing = f.command('reject_handoff', 7, {
    reason: 'Synthetic alternate decision',
  });
  // Hold the rejection before its CAS until acceptance has committed.
  let release!: () => void;
  let waiting!: () => void;
  const rejectedAtCas = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const unblock = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.setBeforeWrite(async (query, params) => {
    if (
      !query.startsWith('UPDATE operations_state SET version') ||
      params[3] !== competing.commandId
    )
      return;
    waiting();
    await unblock;
  });
  const rejected = expect(
    f.operations.execute(receivingCtx, competing),
  ).rejects.toThrow('CONFLICT');
  await rejectedAtCas;
  try {
    const accepted = await f.operations.execute(receivingCtx, accept);
    expect(accepted).toMatchObject({
      version: 8,
      ownerTeamId: f.department,
      ownerAssigneeId: receiver.assigneeId,
    });
    expect(await f.operations.execute(receivingCtx, accept)).toEqual(accepted);
  } finally {
    release();
  }
  await rejected;
  f.setBeforeWrite(null);
  const remediation = {
    workCompleted: 'Synthetic repairs',
    supportingEvidence: 'Synthetic evidence',
    outstandingActions: 'None',
  };
  await checklist(receivingCtx, 'request_return', 8, remediation);
  expect(
    await f.operations.execute(receivingCtx, f.command('request_return', 8)),
  ).toMatchObject({
    version: 9,
    ownerTeamId: f.department,
    ownerAssigneeId: receiver.assigneeId,
  });
  expect(
    await f.operations.execute(
      f.ctx,
      f.command('reject_return', 9, { reason: 'Synthetic validation needed' }),
    ),
  ).toMatchObject({
    version: 10,
    ownerTeamId: f.department,
    ownerAssigneeId: receiver.assigneeId,
  });
  await checklist(receivingCtx, 'return_to_noc', 10, remediation);
  await f.operations.execute(receivingCtx, f.command('return_to_noc', 10));
  const acceptReturn = f.command('accept_return', 11);
  await checklist(receivingCtx, 'request_return', 11, remediation);
  await expect(f.operations.execute(f.ctx, acceptReturn)).rejects.toThrow(
    'NOT_READY',
  );
  await checklist(f.ctx, 'accept_return', 11, remediation);
  expect(await f.operations.execute(f.ctx, acceptReturn)).toMatchObject({
    version: 12,
    state: 'restoration_validation',
    ownerTeamId: f.noc,
    ownerAssigneeId: f.assignee,
  });
  const final = (await f.repo.load(f.ctx, f.incident.id))!;
  expect(final.incident.sla).toEqual(
    f.incident.sla.kind === 'selected' && f.incident.sla.snapshot,
  );
  expect(final.pending).toBeNull();
  const history = await f.repo.history(f.ctx, f.incident.id);
  expect(history.slice(4).map(({ action }) => action)).toEqual([
    'request_handoff',
    'reject_handoff',
    'request_handoff',
    'accept_handoff',
    'request_return',
    'reject_return',
    'return_to_noc',
    'accept_return',
  ]);
  expect(history[7]).toMatchObject({
    commandId: accept.commandId,
    assigneeId: receiver.assigneeId,
    fromOwner: f.noc,
    toOwner: f.department,
    fromAssigneeId: f.assignee,
    toAssigneeId: receiver.assigneeId,
  });
  expect(
    f.h.sqlite
      .prepare('SELECT COUNT(*) AS total FROM operations_handoff_history')
      .get(),
  ).toMatchObject({ total: 8 });
  f.h.sqlite
    .prepare(
      'UPDATE tenant_memberships SET status = ? WHERE tenant_id = ? AND account_id = ?',
    )
    .run('revoked', f.tenantId, receiver.accountId);
  await expect(f.operations.execute(receivingCtx, accept)).rejects.toThrow(
    'DENIED',
  );
  expect(await f.repo.load(f.ctx, f.incident.id)).toEqual(final);
});

describe('durable engineer reassignment with fresh stored authority', () => {
  it.each(['admin', 'lead'] as const)(
    'allows a mapped %s to reassign without changing team, state or SLA, and preserves idempotent replay',
    async (actor) => {
      const f = await assignmentFixture();
      const ctx = actor === 'admin' ? f.ctx : f.leadCtx;
      const before = (await f.repo.load(f.ctx, f.incident.id))!;
      const command = f.assign();
      const result = await f.operations.execute(ctx, command);
      expect(result).toMatchObject({
        ownerAssigneeId: f.target.assigneeId,
        ownerTeamId: f.noc,
        state: 'acknowledged',
        version: 3,
        pendingMaterialisation: false,
      });
      const after = (await f.repo.load(f.ctx, f.incident.id))!;
      expect(after.incident.sla).toEqual(before.incident.sla);
      expect(after.incident.state).toBe(before.incident.state);
      expect(after.incident.ownerTeamId).toBe(before.incident.ownerTeamId);
      expect(
        (await f.repo.history(f.ctx, f.incident.id)).find(
          (a) => a.action === 'assign',
        ),
      ).toMatchObject({
        targetAssigneeId: f.target.assigneeId,
        fromAssigneeId: f.assignee,
        toAssigneeId: f.target.assigneeId,
        reason: 'Synthetic operational reassignment',
      });
      f.h.sqlite
        .prepare('UPDATE assignees SET status = ? WHERE id = ?')
        .run('disabled', f.target.assigneeId);
      expect(await f.operations.execute(ctx, command)).toEqual(result);
      expect(
        f.h.sqlite
          .prepare(
            'SELECT COUNT(*) AS total FROM operations_audit WHERE command_id = ?',
          )
          .get(command.commandId),
      ).toMatchObject({ total: 1 });
    },
  );
  it('denies engineer self-elevation and stale/same-engineer commands', async () => {
    const f = await assignmentFixture();
    f.h.sqlite
      .prepare('UPDATE team_memberships SET role = ? WHERE id = ?')
      .run('engineer', f.lead.teamMembershipId);
    await expect(f.operations.execute(f.leadCtx, f.assign())).rejects.toThrow(
      'DENIED',
    );
    await expect(
      f.operations.execute(f.leadCtx, { ...f.assign(), teamRole: 'lead' }),
    ).rejects.toThrow('INVALID');
    await expect(
      f.operations.execute(f.ctx, f.assign({ expected: 1 })),
    ).rejects.toThrow('CONFLICT');
    await expect(
      f.operations.execute(f.ctx, f.assign({ targetAssigneeId: f.assignee })),
    ).rejects.toThrow('CONFLICT');
    expect((await f.repo.load(f.ctx, f.incident.id))!.incident.version).toBe(2);
  });
  it.each([
    'target-grant-expired',
    'target-grant-viewer',
    'target-disabled',
    'target-team-expired',
    'target-wrong-team',
  ] as const)('rejects %s before a new operation', async (condition) => {
    const f = await assignmentFixture();
    if (condition === 'target-grant-expired')
      f.h.sqlite
        .prepare(
          'UPDATE tenant_memberships SET expires_at = ? WHERE tenant_id = ? AND account_id = ?',
        )
        .run(f.deps.now(), f.tenantId, f.target.accountId);
    if (condition === 'target-grant-viewer')
      f.h.sqlite
        .prepare(
          'UPDATE tenant_memberships SET role = ? WHERE tenant_id = ? AND account_id = ?',
        )
        .run('viewer', f.tenantId, f.target.accountId);
    if (condition === 'target-disabled')
      f.h.sqlite
        .prepare('UPDATE assignees SET status = ? WHERE id = ?')
        .run('disabled', f.target.assigneeId);
    if (condition === 'target-team-expired')
      f.h.sqlite
        .prepare('UPDATE team_memberships SET effective_until = ? WHERE id = ?')
        .run(f.deps.now(), f.target.teamMembershipId);
    if (condition === 'target-wrong-team')
      f.h.sqlite
        .prepare('UPDATE team_memberships SET team_id = ? WHERE id = ?')
        .run(f.department, f.target.teamMembershipId);
    await expect(f.operations.execute(f.ctx, f.assign())).rejects.toThrow(
      'DENIED',
    );
    expect(
      (await f.repo.load(f.ctx, f.incident.id))!.incident.ownerAssigneeId,
    ).toBe(f.assignee);
  });
  it('denies a real foreign-tenant target even when its UUID and account mapping exist', async () => {
    const f = await assignmentFixture();
    const foreign = (
      await f.h.service.bootstrap({
        name: 'Synthetic foreign ISP',
        slug: 'foreign-assignment',
      })
    ).tenantId;
    const foreignAssignee = (
      await f.h.service.save({
        tenantId: foreign,
        entity: 'assignees',
        fields: {
          atlassian_account_id: 'synthetic-foreign',
          display_alias: 'Synthetic foreign engineer',
          mapping_method: 'manual',
        },
        status: 'active',
      })
    ).id;
    await expect(
      f.operations.execute(
        f.ctx,
        f.assign({ targetAssigneeId: foreignAssignee }),
      ),
    ).rejects.toThrow('DENIED');
    expect((await f.repo.load(f.ctx, f.incident.id))!.incident.version).toBe(2);
  });
  it.each([
    'lead-demoted',
    'lead-revoked',
    'target-grant-expired',
    'target-team-expired',
  ] as const)(
    'rejects %s racing immediately before the final SQL CAS',
    async (condition) => {
      const f = await assignmentFixture();
      let injected = false;
      f.setBeforeWrite((query) => {
        if (
          injected ||
          !query.startsWith('UPDATE operations_state SET version')
        )
          return;
        injected = true;
        if (condition === 'lead-demoted')
          f.h.sqlite
            .prepare('UPDATE team_memberships SET role = ? WHERE id = ?')
            .run('engineer', f.lead.teamMembershipId);
        if (condition === 'lead-revoked')
          f.h.sqlite
            .prepare(
              'UPDATE tenant_memberships SET status = ? WHERE tenant_id = ? AND account_id = ?',
            )
            .run('revoked', f.tenantId, f.lead.accountId);
        if (condition === 'target-grant-expired')
          f.h.sqlite
            .prepare(
              'UPDATE tenant_memberships SET expires_at = ? WHERE tenant_id = ? AND account_id = ?',
            )
            .run(f.deps.now(), f.tenantId, f.target.accountId);
        if (condition === 'target-team-expired')
          f.h.sqlite
            .prepare(
              'UPDATE team_memberships SET effective_until = ? WHERE id = ?',
            )
            .run(f.deps.now(), f.target.teamMembershipId);
      });
      await expect(f.operations.execute(f.leadCtx, f.assign())).rejects.toThrow(
        'CONFLICT',
      );
      expect(injected).toBe(true);
      const unchanged = (await f.repo.load(f.ctx, f.incident.id))!;
      expect(unchanged.incident.version).toBe(2);
      expect(unchanged.incident.ownerAssigneeId).toBe(f.assignee);
    },
  );
});
