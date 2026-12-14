// Adapted SQLite and mocked Forge Jira gateway. No hosted operations.
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { controlledFixture } from '../support/controlled-jsm';
import {
  jsmDispatch,
  releaseJsm,
} from '../../src/forge/incidents/jsm-admission';
import { ForgeJsmGateway } from '../../src/infrastructure/jsm/forge-gateway';
import { SqlJsmRepository } from '../../src/infrastructure/sql/jsm-repository';
import { SqlAccessRepository } from '../../src/infrastructure/sql/access-repository';
import { SqlMonitoringRepository } from '../../src/infrastructure/sql/monitoring-repository';
import { SqlIncidentRepository } from '../../src/infrastructure/sql/incident-repository';
import { SqlOperationsRepository } from '../../src/infrastructure/sql/operations-repository';
import { migrateIncidents } from '../../src/infrastructure/sql/incident-migrations';
import { migrateJsm } from '../../src/infrastructure/sql/jsm-migrations';
import { migrateOperations } from '../../src/infrastructure/sql/operations-migrations';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function fixture(
  environment: 'PRODUCTION' | 'DEVELOPMENT' = 'PRODUCTION',
) {
  const f = await controlledFixture();
  f.sqlite
    .prepare('UPDATE installation_metadata SET environment = ?')
    .run(environment);
  const repo = new SqlJsmRepository(f.driver, f.now, environment);
  const jsm = releaseJsm(f.driver, environment, f.now, randomUUID);
  const incident = f.addIncident();
  const source = randomUUID();
  f.sqlite
    .prepare('UPDATE incidents SET source_id = ? WHERE id = ?')
    .run(source, incident);
  f.sqlite
    .prepare(
      'INSERT INTO monitoring_sources VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 0)',
    )
    .run(
      f.ctx.tenantId,
      source,
      f.ctx.installationId,
      'Synthetic source',
      'zabbix',
      'active',
      1,
    );
  const config = f.config();
  const { projectId, serviceDeskId, requestTypeId, fields, priorityIds } =
    config;
  const setup = {
    projectId,
    serviceDeskId,
    requestTypeId,
    fields,
    priorityIds,
  };
  const verify = vi
    .spyOn(ForgeJsmGateway.prototype, 'verifyConfiguration')
    .mockResolvedValue(true);
  const create = vi
    .spyOn(ForgeJsmGateway.prototype, 'create')
    .mockResolvedValue({
      kind: 'created',
      issue: { id: '30001', key: 'EXAMPLE-1' },
    });
  const find = vi
    .spyOn(ForgeJsmGateway.prototype, 'find')
    .mockResolvedValue({ complete: true, issues: [] });
  return {
    ...f,
    environment,
    repo,
    jsm,
    setup,
    incident,
    source,
    verify,
    create,
    find,
  };
}

it('keeps production off by default, then prepares one exact incident and processes concurrent delivery exactly once', async () => {
  vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', undefined);
  const f = await fixture();
  await expect(f.jsm.configure(f.ctx, f.setup, 0)).rejects.toThrow('DENIED');
  await expect(f.jsm.admit(f.ctx, f.incident, 1)).rejects.toThrow('DENIED');
  expect(f.verify).not.toHaveBeenCalled();

  vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
  await f.jsm.configure(f.ctx, f.setup, 0);
  expect(await f.jsm.settings(f.ctx)).toEqual({
    version: 1,
    projectId: '10000',
    serviceDeskId: '1',
    requestTypeId: '2',
  });
  await expect(f.jsm.admit(f.ctx, f.incident, 2)).rejects.toThrow('CONFLICT');
  const job = (await f.jsm.admit(f.ctx, f.incident, 1))!;
  expect(f.create).not.toHaveBeenCalled();
  expect(await f.repo.existingIntent(f.ctx, f.incident)).toMatchObject({
    id: job.intentId,
    state: 'prepared',
    attempts: 0,
  });
  expect(() => jsmDispatch(job, f.ctx.installationId, 'DEVELOPMENT')).toThrow(
    'DENIED',
  );
  expect(() =>
    jsmDispatch(job, 'different-synthetic-installation', 'PRODUCTION'),
  ).toThrow('DENIED');
  expect(() =>
    jsmDispatch({ ...job, projectId: '5' }, f.ctx.installationId, 'PRODUCTION'),
  ).toThrow('DENIED');
  const parsed = jsmDispatch(job, f.ctx.installationId, 'PRODUCTION');
  await expect(
    f.jsm.process({ ...parsed, intentId: randomUUID() }),
  ).rejects.toThrow('DENIED');
  await expect(
    f.jsm.process({ ...parsed, tenantId: randomUUID() }),
  ).rejects.toThrow('DENIED');
  expect(f.create).not.toHaveBeenCalled();
  const results = await Promise.all([
    f.jsm.process(parsed),
    f.jsm.process(parsed),
  ]);
  expect(results.some((value) => value.state === 'linked')).toBe(true);
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(
    f.create.mock.calls[0]?.[1].requestFieldValues[f.setup.fields.marker],
  ).toBe(`light-house-${job.intentId}`);
  expect(await f.jsm.admit(f.ctx, f.incident, 1)).toBeNull();
});

it.each(['grant', 'source', 'environment', 'expiry', 'switch'] as const)(
  'holds the prepared intent when %s changes before the worker',
  async (cause) => {
    vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
    const f = await fixture();
    await f.jsm.configure(f.ctx, f.setup, 0);
    const job = (await f.jsm.admit(f.ctx, f.incident, 1))!;
    if (cause === 'grant')
      f.sqlite
        .prepare('UPDATE tenant_memberships SET version = version + 1')
        .run();
    if (cause === 'source')
      f.sqlite
        .prepare(
          "UPDATE monitoring_sources SET status = 'disabled' WHERE id = ?",
        )
        .run(f.source);
    if (cause === 'environment')
      f.sqlite
        .prepare("UPDATE installation_metadata SET environment = 'DEVELOPMENT'")
        .run();
    if (cause === 'expiry')
      f.setTime(new Date(Date.parse(job.issuedAt) + 900_000).toISOString());
    if (cause === 'switch') vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'disabled');
    await expect(f.jsm.process(job)).rejects.toThrow('DENIED');
    expect(f.create).not.toHaveBeenCalled();
    expect(
      f.sqlite.prepare('SELECT state, attempts FROM jsm_intents').get(),
    ).toMatchObject({ state: 'prepared', attempts: 0 });
  },
);

it('rejects replacement when a durable create is admitted during the target preflight, then allows replacement after its original job runs', async () => {
  vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
  const f = await fixture();
  await f.jsm.configure(f.ctx, f.setup, 0);
  f.verify.mockImplementationOnce(async () => {
    expect(await f.jsm.admit(f.ctx, f.incident, 1)).not.toBeNull();
    return true;
  });
  await expect(
    f.jsm.configure(f.ctx, { ...f.setup, projectId: '20000' }, 1),
  ).rejects.toThrow('CONFLICT');
  expect(await f.jsm.settings(f.ctx)).toMatchObject({
    projectId: '10000',
    version: 1,
  });
  const job = (await f.jsm.admit(f.ctx, f.incident, 1))!;
  expect(await f.jsm.process(job)).toMatchObject({ state: 'linked' });
  await f.jsm.configure(f.ctx, { ...f.setup, projectId: '20000' }, 1);
  expect(await f.jsm.settings(f.ctx)).toMatchObject({
    projectId: '20000',
    version: 2,
  });
  expect(f.create).toHaveBeenCalledTimes(1);
});

it('reconciles only a separately admitted read of the original intent after replacing the target', async () => {
  vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
  const f = await fixture('DEVELOPMENT');
  f.create.mockResolvedValueOnce({ kind: 'AMBIGUOUS' });
  await f.jsm.configure(f.ctx, f.setup, 0);
  const job = (await f.jsm.admit(f.ctx, f.incident, 1))!;
  expect(await f.jsm.process(job)).toMatchObject({ state: 'ambiguous' });
  await f.jsm.process(job);
  expect(f.find).not.toHaveBeenCalled();
  await expect(f.jsm.admit(f.ctx, f.incident, 1)).rejects.toThrow('CONFLICT');
  await f.jsm.configure(f.ctx, { ...f.setup, projectId: '20000' }, 1);
  const saved = (await f.jsm.reconciliation(f.ctx, f.incident))!;
  expect(saved.projectId).toBe('10000');
  const reconciliation = await f.jsm.admitReconciliation(
    f.ctx,
    f.incident,
    saved.version,
  );
  expect(reconciliation.intentId).toBe(job.intentId);
  f.find.mockResolvedValueOnce({
    complete: true,
    issues: [{ id: '30001', key: 'EXAMPLE-1' }],
  });
  expect(await f.jsm.process(reconciliation)).toMatchObject({
    state: 'linked',
  });
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.find).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: '10000' }),
    `light-house-${job.intentId}`,
  );
  await f.jsm.process(reconciliation);
  expect(f.find).toHaveBeenCalledTimes(1);
});

it.each(['configuration', 'source', 'grant'] as const)(
  'fences a concurrent %s change at the final lease read',
  async (change) => {
    vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
    const f = await fixture();
    await f.jsm.configure(f.ctx, f.setup, 0);
    const job = (await f.jsm.admit(f.ctx, f.incident, 1))!;
    let preflight = false;
    let raced = false;
    f.verify.mockImplementationOnce(async () => {
      preflight = true;
      return true;
    });
    const originalRows = f.driver.rows;
    vi.spyOn(f.driver, 'rows').mockImplementation(async (query, params) => {
      if (
        preflight &&
        !raced &&
        query.startsWith('SELECT * FROM jsm_intents') &&
        query.includes('lease_token = ?')
      ) {
        raced = true;
        if (change === 'configuration')
          f.sqlite
            .prepare(
              'UPDATE jsm_configuration SET version = ?, configuration_json = ?',
            )
            .run(
              2,
              JSON.stringify({ ...f.config(f.ctx, 2), projectId: '20000' }),
            );
        if (change === 'grant')
          f.sqlite
            .prepare('UPDATE tenant_memberships SET version = version + 1')
            .run();
        if (change === 'source')
          f.sqlite
            .prepare("UPDATE monitoring_sources SET status = 'disabled'")
            .run();
      }
      return originalRows(query, params);
    });
    await expect(f.jsm.process(job)).resolves.toMatchObject({
      state: 'pending',
    });
    expect(raced).toBe(true);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.find).not.toHaveBeenCalled();
  },
);

it('rechecks the grant after JSM metadata preflight before allowing the single outbound create', async () => {
  vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
  const f = await fixture();
  await f.jsm.configure(f.ctx, f.setup, 0);
  const job = (await f.jsm.admit(f.ctx, f.incident, 1))!;
  f.verify.mockImplementationOnce(async () => {
    f.sqlite
      .prepare(
        "UPDATE tenant_memberships SET role = 'viewer', version = version + 1",
      )
      .run();
    return true;
  });
  await expect(f.jsm.process(job)).rejects.toThrow('DENIED');
  expect(f.create).not.toHaveBeenCalled();
  expect(await f.repo.existingIntent(f.ctx, f.incident)).toMatchObject({
    state: 'sending',
    id: job.intentId,
    attempts: 1,
  });
});

it('scopes production readiness and JSM setup to a second logical installation with the same actor', async () => {
  vi.stubEnv('LIGHT_HOUSE_JSM_CREATE', 'enabled');
  const f = await fixture();
  await f.jsm.configure(f.ctx, f.setup, 0);
  const session = {
    installationId: 'second-synthetic-installation',
    accountId: f.session.accountId,
    environment: 'PRODUCTION',
  };
  f.sqlite
    .prepare('INSERT INTO installation_metadata VALUES (?, ?, 1, ?, ?)')
    .run(session.installationId, session.environment, 'ready', f.now());
  const access = new SqlAccessRepository(f.driver, randomUUID, f.now);
  const tenantId = await access.bootstrap(
    session,
    'Synthetic second ISP',
    'synthetic-second',
  );
  const second = { ...f.ctx, tenantId, installationId: session.installationId };
  f.sqlite
    .prepare('INSERT INTO monitoring_schema_state VALUES (?, 2, 1, ?, ?)')
    .run(second.installationId, '[]', f.now());
  expect(
    await new SqlMonitoringRepository(f.driver, 'PRODUCTION').ready(
      second.installationId,
    ),
  ).toBe(true);
  expect(
    await new SqlMonitoringRepository(f.driver).ready(second.installationId),
  ).toBe(false);
  await expect(
    migrateIncidents(f.driver, f.ddl, second.installationId, f.now),
  ).rejects.toThrow('NOT_READY');
  await migrateIncidents(
    f.driver,
    f.ddl,
    second.installationId,
    f.now,
    'PRODUCTION',
  );
  await migrateJsm(f.driver, f.ddl, second.installationId, f.now, 'PRODUCTION');
  await migrateOperations(
    f.driver,
    f.ddl,
    second.installationId,
    f.now,
    'PRODUCTION',
  );
  expect(
    await new SqlIncidentRepository(f.driver, 'PRODUCTION').ready(
      second.installationId,
    ),
  ).toBe(true);
  expect(
    await new SqlOperationsRepository(f.driver, f.now, 'PRODUCTION').ready(
      second.installationId,
    ),
  ).toBe(true);
  expect(await f.jsm.settings(second)).toBeNull();
  await expect(
    f.jsm.settings({ ...second, tenantId: f.ctx.tenantId }),
  ).rejects.toThrow('DENIED');
  await expect(f.jsm.admit(second, f.incident, 1)).rejects.toThrow('DENIED');
  expect(f.create).not.toHaveBeenCalled();
});
