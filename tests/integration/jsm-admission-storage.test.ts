// Adapted SQLite; no physical Forge SQL or native acceptance claims.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { at, later, controlledFixture } from '../support/controlled-jsm';
import { SqlJsmRepository } from '../../src/infrastructure/sql/jsm-repository';
import {
  JsmError,
  controlledPolicy,
} from '../../src/application/jsm/contracts';

const linked = {
  state: 'linked',
  issue: { id: '100', key: 'LH-1' },
  reason: null,
} as const;
const prepared = {
  state: 'prepared',
  attempts: 0,
  reconciliations: 0,
  version: 1,
  lease_token: null,
  lease_until: null,
};

async function admitted() {
  const f = await controlledFixture();
  await f.repo.saveConfiguration(f.ctx, f.config(), 0);
  const input = await f.intent();
  const saved = await f.repo.ensureAdmitted(f.ctx, input);
  const row = () =>
    f.sqlite.prepare('SELECT * FROM jsm_intents WHERE id = ?').get(saved.id)!;
  const claim = (token = randomUUID()) =>
    f.repo.claimAdmitted(f.ctx, saved, token, at, later, 'create');
  return { ...f, saved, input, row, claim };
}

it('stores the closed bounded envelope and claims exactly that prepared row', async () => {
  const f = await admitted();
  const raw = f.row();
  expect(raw).toMatchObject(prepared);
  expect(typeof raw.request_json).toBe('string');
  const requestJson = String(raw.request_json);
  expect(JSON.parse(requestJson)).toEqual({
    policy: controlledPolicy,
    installationId: f.ctx.installationId,
    tenantId: f.ctx.tenantId,
    incidentId: f.saved.incidentId,
    intentId: f.saved.id,
    marker: f.saved.marker,
    configuration: f.saved.configuration,
    request: f.saved.request,
  });
  expect(Buffer.byteLength(requestJson, 'utf8')).toBeLessThanOrEqual(8192);
  const token = randomUUID();
  const claim = await f.claim(token);
  expect(claim).toMatchObject({
    token,
    intent: {
      id: f.saved.id,
      incidentId: f.saved.incidentId,
      state: 'sending',
      attempts: 1,
      version: 2,
      leaseUntil: later,
    },
  });
  expect(f.row()).toMatchObject({
    state: 'sending',
    attempts: 1,
    version: 2,
    lease_token: token,
    lease_until: later,
    request_json: requestJson,
  });
});

it('rejects a forged canonical request or an oversized complete UTF-8 envelope before insertion', async () => {
  const f = await controlledFixture();
  await f.repo.saveConfiguration(f.ctx, f.config(), 0);
  const intent = await f.intent();
  for (const [description, code] of [
    ['not the canonical incident', 'CONFLICT'],
    ['界'.repeat(2700), 'INVALID'],
  ] as const) {
    await expect(
      f.repo.ensureAdmitted(f.ctx, {
        ...intent,
        request: {
          ...intent.request,
          requestFieldValues: {
            ...intent.request.requestFieldValues,
            description,
          },
        },
      }),
    ).rejects.toMatchObject({ code });
  }
  expect(
    f.sqlite.prepare('SELECT COUNT(*) AS n FROM jsm_intents').get(),
  ).toMatchObject({ n: 0 });
});

it('races two independent repository instances at the UPDATE: one immutable ensure and one exact CAS winner', async () => {
  const f = await controlledFixture();
  await f.repo.saveConfiguration(f.ctx, f.config(), 0);
  const first = await f.intent();
  const second = await f.intent(f.ctx, first.incidentId);
  let arrivals = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  const driver = {
    ...f.driver,
    async write(query: string, params: Parameters<typeof f.driver.write>[1]) {
      if (
        query.startsWith('UPDATE jsm_intents SET state') &&
        query.includes('attempts = attempts')
      ) {
        if (++arrivals === 2) release();
        await both;
      }
      return f.driver.write(query, params);
    },
  };
  const one = new SqlJsmRepository(driver, f.now);
  const two = new SqlJsmRepository(driver, f.now);
  const [a, b] = await Promise.all([
    one.ensureAdmitted(f.ctx, first),
    two.ensureAdmitted(f.ctx, second),
  ]);
  expect(a).toEqual(b);
  expect([first.id, second.id]).toContain(a.id);
  const before = f.sqlite
    .prepare('SELECT request_json, configuration_json FROM jsm_intents')
    .get();
  expect(
    f.sqlite.prepare('SELECT COUNT(*) AS n FROM jsm_intents').get(),
  ).toMatchObject({ n: 1 });
  expect(
    await f.repo.saveConfiguration(
      f.ctx,
      { ...f.config(), version: 2, projectId: '99999' },
      1,
    ),
  ).toBe(true);
  expect(await f.repo.ensureAdmitted(f.ctx, second)).toEqual(a);
  const [left, right] = [randomUUID(), randomUUID()];
  const wins = (
    await Promise.all([
      one.claimAdmitted(f.ctx, a, left, at, later, 'create'),
      two.claimAdmitted(f.ctx, b, right, at, later, 'create'),
    ])
  ).filter((value) => value !== null);
  expect(arrivals).toBe(2);
  expect(wins).toHaveLength(1);
  expect(wins[0]!.intent).toMatchObject({
    id: a.id,
    marker: a.marker,
    version: 2,
    attempts: 1,
    configuration: a.configuration,
  });
  expect(f.sqlite.prepare('SELECT * FROM jsm_intents').get()).toMatchObject({
    ...before,
    attempts: 1,
    version: 2,
    lease_token: wins[0]!.token,
  });
  expect(
    await f.repo.claimAdmitted(
      f.ctx,
      wins[0]!.intent,
      randomUUID(),
      later,
      '2026-11-27T00:02:00.000Z',
      'create',
    ),
  ).toBeNull();
});

it('rejects wrong installation, tenant, incident, intent and stale expected version without consuming the attempt', async () => {
  const f = await admitted();
  for (const ctx of [
    { ...f.ctx, installationId: 'foreign-installation' },
    { ...f.ctx, tenantId: randomUUID() },
  ]) {
    await expect(
      f.repo.claimAdmitted(ctx, f.saved, randomUUID(), at, later, 'create'),
    ).rejects.toMatchObject({ code: 'NOT_READY' });
  }
  for (const ref of [
    { ...f.saved, incidentId: randomUUID() },
    { ...f.saved, id: randomUUID() },
    { ...f.saved, version: f.saved.version + 1 },
  ])
    expect(
      await f.repo.claimAdmitted(f.ctx, ref, randomUUID(), at, later, 'create'),
    ).toBeNull();
  expect(f.row()).toMatchObject(prepared);
  const claim = (await f.claim())!;
  expect(
    await f.repo.settleAdmitted(
      f.ctx,
      { ...claim, token: randomUUID() },
      linked,
    ),
  ).toBe(false);
  expect(
    await f.repo.settleAdmitted(
      f.ctx,
      {
        ...claim,
        intent: { ...claim.intent, version: claim.intent.version + 1 },
      },
      linked,
    ),
  ).toBe(false);
  expect(f.row()).toMatchObject({
    state: 'sending',
    attempts: 1,
    lease_token: claim.token,
  });
  expect(await f.repo.settleAdmitted(f.ctx, claim, linked)).toBe(true);
  expect(f.row()).toMatchObject({
    state: 'linked',
    issue_key: 'LH-1',
    lease_token: null,
    attempts: 1,
  });
});

it('cannot claim through an unrelated active tenant or installation with ready schemas', async () => {
  const f = await admitted();
  const foreign = 'foreign-installation';
  f.sqlite
    .prepare(
      'INSERT INTO installation_metadata SELECT ?, environment, schema_version, readiness, updated_at FROM installation_metadata WHERE installation_id = ?',
    )
    .run(foreign, f.ctx.installationId);
  for (const table of [
    'monitoring_schema_state',
    'incident_schema_state',
    'jsm_schema_state',
  ]) {
    f.sqlite
      .prepare(
        `INSERT INTO ${table} SELECT ?, schema_version, ready, checkpoints, updated_at FROM ${table} WHERE installation_id = ?`,
      )
      .run(foreign, f.ctx.installationId);
  }
  for (const [installationId, slug] of [
    [f.ctx.installationId, 'other-tenant'],
    [foreign, 'other-installation'],
  ] as const) {
    const tenantId = randomUUID();
    f.sqlite
      .prepare(
        'INSERT INTO isp_tenants SELECT ?, ?, name, ?, unknown_impact_policy, NULL, status, version, created_at, updated_at FROM isp_tenants WHERE id = ?',
      )
      .run(tenantId, installationId, slug, f.ctx.tenantId);
    const ctx = { ...f.ctx, installationId, tenantId };
    expect(
      await f.repo.claimAdmitted(
        ctx,
        f.saved,
        randomUUID(),
        at,
        later,
        'create',
      ),
    ).toBeNull();
  }
  expect(f.row()).toMatchObject(prepared);
});

it.each([
  'inactive tenant',
  'pending tenant',
  'mis-scoped incident',
  'removed incident',
])(
  'atomically guards the selected claim against a changing parent: %s',
  async (parent) => {
    const f = await admitted();
    const driver = {
      ...f.driver,
      write(query: string, params: Parameters<typeof f.driver.write>[1]) {
        if (parent === 'inactive tenant')
          f.sqlite
            .prepare('UPDATE isp_tenants SET status = ? WHERE id = ?')
            .run('inactive', f.ctx.tenantId);
        if (parent === 'pending tenant')
          f.sqlite
            .prepare('UPDATE isp_tenants SET pending_mutation = ? WHERE id = ?')
            .run('{}', f.ctx.tenantId);
        if (parent === 'mis-scoped incident')
          f.sqlite
            .prepare('UPDATE incidents SET installation_id = ? WHERE id = ?')
            .run('foreign-installation', f.saved.incidentId);
        if (parent === 'removed incident')
          f.sqlite
            .prepare('DELETE FROM incidents WHERE id = ?')
            .run(f.saved.incidentId);
        return f.driver.write(query, params);
      },
    };
    const repo = new SqlJsmRepository(driver, f.now);
    expect(
      await repo.claimAdmitted(
        f.ctx,
        f.saved,
        randomUUID(),
        at,
        later,
        'create',
      ),
    ).toBeNull();
    expect(f.row()).toMatchObject(prepared);
  },
);

it.each(['request_json', 'configuration_json', 'audit_json'] as const)(
  'rejects even a byte-only change to validated %s between SELECT and UPDATE',
  async (column) => {
    const f = await admitted();
    const repo = new SqlJsmRepository(
      {
        ...f.driver,
        write(query, params) {
          f.sqlite
            .prepare(`UPDATE jsm_intents SET ${column} = ? WHERE id = ?`)
            .run(String(f.row()[column]) + ' ', f.saved.id);
          return f.driver.write(query, params);
        },
      },
      f.now,
    );
    expect(
      await repo.claimAdmitted(
        f.ctx,
        f.saved,
        randomUUID(),
        at,
        later,
        'create',
      ),
    ).toBeNull();
    expect(f.row()).toMatchObject(prepared);
    expect(String(f.row()[column])).toMatch(/ $/);
  },
);

it('refuses claim readback with a different version despite the newly issued token', async () => {
  const f = await admitted();
  const repo = new SqlJsmRepository(
    {
      ...f.driver,
      async write(query, params) {
        const n = await f.driver.write(query, params);
        f.sqlite
          .prepare('UPDATE jsm_intents SET version = version + 1 WHERE id = ?')
          .run(f.saved.id);
        return n;
      },
    },
    f.now,
  );
  const token = randomUUID();
  expect(
    await repo.claimAdmitted(f.ctx, f.saved, token, at, later, 'create'),
  ).toBeNull();
  expect(f.row()).toMatchObject({
    state: 'sending',
    attempts: 1,
    lease_token: token,
    version: 3,
  });
});

it('does not equate a concurrent empty lease token with the validated NULL token', async () => {
  const f = await admitted();
  const repo = new SqlJsmRepository(
    {
      ...f.driver,
      write(query, params) {
        f.sqlite
          .prepare('UPDATE jsm_intents SET lease_token = ? WHERE id = ?')
          .run('', f.saved.id);
        return f.driver.write(query, params);
      },
    },
    f.now,
  );
  expect(
    await repo.claimAdmitted(f.ctx, f.saved, randomUUID(), at, later, 'create'),
  ).toBeNull();
  expect(f.row()).toMatchObject({ ...prepared, lease_token: '' });
});

it('rejects malformed, extra, unknown and unbound persisted values before either lane can claim', async () => {
  const f = await admitted();
  const stored = JSON.parse(String(f.row().request_json)) as Record<
    string,
    unknown
  >;
  for (const raw of [
    '{bad json',
    JSON.stringify({ ...stored, policy: 'controlled-once-v2' }),
    JSON.stringify({ ...stored, extra: 'value' }),
    JSON.stringify({ ...stored, installationId: 'foreign-installation' }),
    JSON.stringify({ ...stored, tenantId: randomUUID() }),
    JSON.stringify({ ...stored, incidentId: randomUUID() }),
    JSON.stringify({ ...stored, intentId: randomUUID() }),
    JSON.stringify({ ...stored, marker: `light-house-${randomUUID()}` }),
    JSON.stringify({
      ...stored,
      configuration: { ...f.saved.configuration, version: 2 },
    }),
    JSON.stringify({ ...f.saved.request, untrusted: 'extra' }),
  ]) {
    f.sqlite
      .prepare('UPDATE jsm_intents SET request_json = ? WHERE id = ?')
      .run(raw, f.saved.id);
    await expect(
      f.repo.existingIntent(f.ctx, f.saved.incidentId),
    ).rejects.toMatchObject({ code: 'INVALID' });
    await expect(f.claim()).rejects.toBeInstanceOf(JsmError);
    await expect(
      f.repo.claim(f.ctx, f.saved.id, 1, randomUUID(), at, later, 'create'),
    ).rejects.toMatchObject({ code: 'INVALID' });
    expect(f.row()).toMatchObject(prepared);
  }
});

it.each([
  { state: 'retry_wait', attempts: 1, reconciliations: 0 },
  { state: 'prepared', attempts: 1, reconciliations: 0 },
  { state: 'prepared', attempts: 0, reconciliations: 1 },
  { state: 'sending', attempts: 1, reconciliations: 0 },
])(
  'rejects impossible controlled state or counters: %j',
  async ({ state, attempts, reconciliations }) => {
    const f = await admitted();
    f.sqlite
      .prepare(
        'UPDATE jsm_intents SET state = ?, attempts = ?, reconciliations = ? WHERE id = ?',
      )
      .run(state, attempts, reconciliations, f.saved.id);
    await expect(f.claim()).rejects.toMatchObject({ code: 'INVALID' });
    expect(f.row()).toMatchObject({
      state,
      attempts,
      reconciliations,
      lease_token: null,
      version: 1,
    });
  },
);

it('both lane-specific claims and settlements refuse the other lane without overwriting its snapshot', async () => {
  const f = await admitted();
  const legacyResult = { ...linked, dueAt: null };
  const controlledBefore = f.row();
  expect(
    await f.repo.ensure(f.ctx, await f.intent(f.ctx, f.saved.incidentId)),
  ).toMatchObject({ id: f.saved.id });
  expect(
    await f.repo.claim(f.ctx, f.saved.id, 1, randomUUID(), at, later, 'create'),
  ).toBeNull();
  expect(f.row()).toEqual(controlledBefore);
  const controlled = (await f.claim())!;
  expect(
    await f.repo.settle(f.ctx, f.saved.id, controlled.token, legacyResult),
  ).toBe(false);
  expect(f.row()).toMatchObject({
    state: 'sending',
    lease_token: controlled.token,
  });
  expect(
    await f.repo.claim(
      f.ctx,
      f.saved.id,
      2,
      randomUUID(),
      later,
      '2026-11-27T00:02:00.000Z',
      'reconcile',
    ),
  ).toBeNull();

  const legacy = await f.repo.ensure(f.ctx, await f.intent());
  const legacyRow = () =>
    f.sqlite.prepare('SELECT * FROM jsm_intents WHERE id = ?').get(legacy.id);
  const legacyBefore = legacyRow();
  expect(
    await f.repo.ensureAdmitted(
      f.ctx,
      await f.intent(f.ctx, legacy.incidentId),
    ),
  ).toMatchObject({ id: legacy.id, admission: 'legacy' });
  expect(
    await f.repo.claimAdmitted(
      f.ctx,
      legacy,
      randomUUID(),
      at,
      later,
      'create',
    ),
  ).toBeNull();
  expect(legacyRow()).toEqual(legacyBefore);
  const token = randomUUID();
  const sending = (await f.repo.claim(
    f.ctx,
    legacy.id,
    1,
    token,
    at,
    later,
    'create',
  ))!;
  expect(
    await f.repo.settleAdmitted(
      f.ctx,
      { token, intent: { ...sending, admission: controlledPolicy } },
      linked,
    ),
  ).toBe(false);
  expect(
    await f.repo.claimAdmitted(
      f.ctx,
      sending,
      randomUUID(),
      later,
      '2026-11-27T00:02:00.000Z',
      'reconcile',
    ),
  ).toBeNull();
  expect(legacyRow()).toMatchObject({
    state: 'sending',
    attempts: 1,
    lease_token: token,
  });
  expect(await f.repo.settle(f.ctx, legacy.id, token, legacyResult)).toBe(true);
  expect(legacyRow()).toMatchObject({ state: 'linked', issue_key: 'LH-1' });
});

it('rejects impossible prepared counters even for the legacy lane', async () => {
  const f = await controlledFixture();
  const legacy = await f.repo.ensure(f.ctx, await f.intent());
  f.sqlite
    .prepare('UPDATE jsm_intents SET attempts = 1 WHERE id = ?')
    .run(legacy.id);
  await expect(
    f.repo.claim(f.ctx, legacy.id, 1, randomUUID(), at, later, 'create'),
  ).rejects.toMatchObject({ code: 'INVALID' });
  expect(
    f.sqlite
      .prepare(
        'SELECT state, version, lease_token FROM jsm_intents WHERE id = ?',
      )
      .get(legacy.id),
  ).toMatchObject({ state: 'prepared', version: 1, lease_token: null });
});
