import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { database, installJsmSqliteClock } from './sqlite';
import { monitoringMigrations } from '../../src/infrastructure/sql/monitoring-migrations';
import { incidentMigrations } from '../../src/infrastructure/sql/incident-migrations';
import { migrateJsm } from '../../src/infrastructure/sql/jsm-migrations';
import { SqlJsmRepository } from '../../src/infrastructure/sql/jsm-repository';
import type { SqlDriver } from '../../src/infrastructure/sql/driver';
import type { TenantContext } from '../../src/application/ports/tenant-context';
import type {
  JsmConfiguration,
  JsmIntent,
} from '../../src/application/jsm/contracts';
import { request } from '../../src/application/jsm/validation';

export const at = '2026-11-27T00:00:00.000Z';
export const later = '2026-11-27T00:01:00.000Z';

export async function controlledFixture(migrate = true) {
  const h = database();
  const tenantId = await h.setup();
  const ctx: TenantContext = {
    installationId: h.session.installationId,
    tenantId,
    actor: { kind: 'atlassian-user', accountId: h.session.accountId },
  };
  const ddl = vi.fn(async (sql: string) => {
    h.sqlite.exec(
      sql
        .replace(/ CHARACTER SET utf8mb4 COLLATE utf8mb4_bin/g, '')
        .replace(/,\s*INDEX \w+ \([^)]*\)/g, '')
        .replace(/UNIQUE KEY \w+/g, 'UNIQUE'),
    );
  });
  for (const migration of [...monitoringMigrations, ...incidentMigrations])
    await ddl(migration.ddl);
  for (const [table, version] of [
    ['monitoring_schema_state', 2],
    ['incident_schema_state', 3],
  ] as const)
    h.sqlite
      .prepare(`INSERT INTO ${table} VALUES (?, ?, 1, '[]', ?)`)
      .run(ctx.installationId, version, at);
  const db: SqlDriver = {
    rows: h.db.rows,
    write: (q, p) =>
      h.db.write(
        q.replace(
          'ON DUPLICATE KEY UPDATE ready = 0',
          'ON CONFLICT (installation_id) DO UPDATE SET ready = 0',
        ),
        p,
      ),
  };
  let clock = at;
  installJsmSqliteClock(h.sqlite, () => clock);
  const repo = new SqlJsmRepository(db, () => clock);
  const runMigration = () =>
    migrateJsm(db, ddl, ctx.installationId, () => clock);
  if (migrate) await runMigration();
  const config = (context = ctx, version = 1): JsmConfiguration => ({
    installationId: context.installationId,
    tenantId: context.tenantId,
    version,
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
  });
  const policy = randomUUID();
  function addIncident(
    context = ctx,
    id: string = randomUUID(),
    classificationCode = '5',
  ): string {
    const classification =
      classificationCode !== undefined
        ? {
            formatVersion: 1,
            rule: 'source-identity-v1',
            sourceSeverity: classificationCode,
            effectiveSeverity: classificationCode,
          }
        : undefined;
    const snapshot: Record<string, unknown> = {
      id,
      installationId: context.installationId,
      tenantId: context.tenantId,
      occurredAt: at,
      impact: {
        siteId: randomUUID(),
        uplinkId: randomUUID(),
        carrierId: randomUUID(),
        confidence: 'known',
        reason: 'COMPLETE',
        affectedCustomerIds: [],
        potentiallyAffectedCustomerIds: [],
        affectedServiceIds: [],
        potentiallyAffectedServiceIds: [],
      },
      sla: {
        kind: 'selected',
        snapshot: {
          policyId: policy,
          policyVersion: 1,
          priority: 'P1',
          severity: classificationCode,
          warningAt: '2026-11-27T00:30:00.000Z',
          deadlineAt: '2026-11-27T01:00:00.000Z',
        },
      },
    };
    if (classification) snapshot.classification = classification;
    h.sqlite
      .prepare('INSERT INTO incidents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        context.installationId,
        context.tenantId,
        id,
        randomUUID(),
        '123',
        at,
        at,
        'new',
        1,
        JSON.stringify(snapshot),
      );
    return id;
  }
  async function intent(
    context = ctx,
    id: string = addIncident(context),
  ): Promise<JsmIntent> {
    const incident = (await repo.incident(context, id))!;
    const key = randomUUID(),
      marker = `light-house-${key}`;
    return {
      installationId: context.installationId,
      tenantId: context.tenantId,
      id: key,
      incidentId: id,
      marker,
      configuration: config(context),
      request: request(config(context), incident, marker),
      state: 'prepared',
      version: 1,
      attempts: 0,
      reconciliations: 0,
      dueAt: null,
      leaseUntil: null,
      issue: null,
      reason: null,
    };
  }
  return {
    ...h,
    ctx,
    repo,
    driver: db,
    now: () => clock,
    config,
    addIncident,
    intent,
    ddl,
    runMigration,
    setTime: (value: string) => {
      clock = value;
    },
  };
}
