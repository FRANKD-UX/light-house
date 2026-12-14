// Adapted SQLite lifecycle tests with synthetic JSM gateway results only.
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { at, later, controlledFixture } from '../support/controlled-jsm';
import { ControlledJsmCreateService } from '../../src/application/jsm/controlled-create';
import {
  JsmError,
  type ControlledClaim,
  type JsmGateway,
} from '../../src/application/jsm/contracts';
import type { TenantContext } from '../../src/application/ports/tenant-context';
import { SqlJsmRepository } from '../../src/infrastructure/sql/jsm-repository';

const issue = { id: '100', key: 'LH-1' };
const linked = { state: 'linked', issue, reason: null } as const;

async function setup({ migrate = true, configure = true } = {}) {
  const f = await controlledFixture(migrate);
  const id = f.addIncident();
  if (configure) await f.repo.saveConfiguration(f.ctx, f.config(), 0);
  const gateway = {
    verifyConfiguration: vi
      .fn<JsmGateway['verifyConfiguration']>()
      .mockResolvedValue(true),
    create: vi
      .fn<JsmGateway['create']>()
      .mockResolvedValue({ kind: 'created', issue }),
    find: vi
      .fn<JsmGateway['find']>()
      .mockResolvedValue({ complete: true, issues: [] }),
  };
  const authoriseCreate = vi.fn(
    async (ctx: TenantContext, incidentId: string) => {
      if (
        ctx.actor.kind !== 'atlassian-user' ||
        ctx.actor.accountId !== f.session.accountId ||
        ctx.installationId !== f.ctx.installationId ||
        ctx.tenantId !== f.ctx.tenantId ||
        incidentId !== id
      )
        throw new JsmError('DENIED');
    },
  );
  const service = new ControlledJsmCreateService({
    repository: f.repo,
    gateway,
    now: f.now,
    id: randomUUID,
    authoriseCreate,
  });
  const row = () =>
    f.sqlite
      .prepare('SELECT * FROM jsm_intents WHERE incident_id = ?')
      .get(id)!;
  const incident = () =>
    f.sqlite.prepare('SELECT * FROM incidents WHERE id = ?').get(id);
  const run = () => service.create(f.ctx, id);
  const claimed = async (): Promise<ControlledClaim> => ({
    intent: (await f.repo.existingIntent(f.ctx, id))!,
    token: String(row().lease_token),
  });
  return {
    ...f,
    id,
    gateway,
    authoriseCreate,
    service,
    row,
    incident,
    run,
    claimed,
  };
}

it('authorises exact scope and incident before any controlled SQL or provider I/O', async () => {
  const f = await setup();
  const statements = f.statements.length;
  for (const [ctx, id] of [
    [{ ...f.ctx, installationId: 'foreign-installation' }, f.id],
    [{ ...f.ctx, tenantId: randomUUID() }, f.id],
    [f.ctx, randomUUID()],
  ] as const) {
    await expect(f.service.create(ctx, id)).rejects.toMatchObject({
      code: 'DENIED',
    });
    expect(f.authoriseCreate).toHaveBeenLastCalledWith(ctx, id);
  }
  expect(f.statements).toHaveLength(statements);
  expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.gateway.find).not.toHaveBeenCalled();
});

it('distinguishes unready schema from absent configuration after authorisation', async () => {
  const f = await setup({ migrate: false, configure: false });
  expect(await f.run()).toMatchObject({
    state: 'jsm_schema_not_ready',
    intentId: null,
  });
  await f.runMigration();
  expect(await f.run()).toMatchObject({
    state: 'configuration_required',
    intentId: null,
  });
  expect(f.authoriseCreate).toHaveBeenCalledTimes(2);
  expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
  expect(f.row()).toBeUndefined();
});

it('persists a consumed immutable intent before the POST and redelivery never changes the incident', async () => {
  const f = await setup();
  const incident = f.incident();
  f.gateway.create.mockImplementation(async (_config, req) => {
    expect(f.row()).toMatchObject({
      state: 'sending',
      attempts: 1,
      version: 2,
    });
    expect(req.requestFieldValues[f.config().fields.marker]).toBe(
      f.row().marker,
    );
    return { kind: 'created', issue };
  });
  const result = await f.run();
  expect(result).toEqual({ state: 'linked', intentId: f.row().id, issue });
  const done = f.row();
  expect(done).toMatchObject({
    attempts: 1,
    reconciliations: 0,
    issue_id: issue.id,
    issue_key: issue.key,
    lease_token: null,
  });
  expect(await f.run()).toEqual(result);
  expect(f.row()).toEqual(done);
  expect(f.incident()).toEqual(incident);
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
  expect(f.gateway.find).not.toHaveBeenCalled();
});

it.each([
  [
    'valid first 429',
    { kind: 'RATE_LIMITED', retryAfterSeconds: 17 },
    'RATE_LIMITED',
  ],
  [
    'invalid first 429',
    { kind: 'RATE_LIMITED', retryAfterSeconds: 0 },
    'CONFIGURATION',
  ],
  ['configuration rejection', { kind: 'CONFIGURATION' }, 'CONFIGURATION'],
] as const)(
  'records %s without retry_wait or a retry delay',
  async (_label, outcome, reason) => {
    const f = await setup();
    f.gateway.create.mockResolvedValue(outcome);
    expect((await f.run()).state).toBe('manual_review');
    expect((await f.run()).state).toBe('manual_review');
    expect(f.gateway.create).toHaveBeenCalledTimes(1);
    expect(f.gateway.find).not.toHaveBeenCalled();
    expect(f.row()).toMatchObject({
      attempts: 1,
      state: 'manual_review',
      due_at: null,
      reason,
      lease_token: null,
    });
  },
);

it.each(['drift', 'failure'])(
  'fails closed and records CONFIGURATION on preflight %s',
  async (kind) => {
    const f = await setup();
    if (kind === 'drift')
      f.gateway.verifyConfiguration.mockResolvedValue(false);
    else
      f.gateway.verifyConfiguration.mockRejectedValue(
        new Error('synthetic metadata failure'),
      );
    expect((await f.run()).state).toBe('manual_review');
    expect(f.gateway.create).not.toHaveBeenCalled();
    expect(f.row()).toMatchObject({
      attempts: 1,
      state: 'manual_review',
      reason: 'CONFIGURATION',
      lease_token: null,
    });
  },
);

it.each([
  'expiry',
  'token revoked',
  'tenant revoked',
  'authorisation revoked',
] as const)(
  'does not POST when %s occurs during awaited preflight',
  async (event) => {
    const f = await setup();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.gateway.verifyConfiguration.mockImplementation(async () => {
      enter();
      await resumed;
      return true;
    });
    const running = f.run();
    await entered;
    const old = await f.claimed();
    expect(old.intent).toMatchObject({
      state: 'sending',
      attempts: 1,
      leaseUntil: later,
    });
    if (event === 'expiry') f.setTime(later);
    if (event === 'token revoked')
      f.sqlite
        .prepare('UPDATE jsm_intents SET lease_token = ? WHERE id = ?')
        .run(randomUUID(), old.intent.id);
    if (event === 'tenant revoked')
      f.sqlite
        .prepare('UPDATE isp_tenants SET pending_mutation = ? WHERE id = ?')
        .run('{}', f.ctx.tenantId);
    if (event === 'authorisation revoked')
      f.authoriseCreate.mockRejectedValue(new JsmError('DENIED'));
    release();
    if (event === 'authorisation revoked') {
      await expect(running).rejects.toMatchObject({ code: 'DENIED' });
      await expect(f.run()).rejects.toMatchObject({ code: 'DENIED' });
    } else {
      expect(await running).toMatchObject({
        state: 'pending',
        intentId: old.intent.id,
      });
      if (event === 'tenant revoked') {
        await expect(
          f.repo.settleAdmitted(f.ctx, old, linked),
        ).rejects.toMatchObject({ code: 'NOT_READY' });
        f.sqlite
          .prepare(
            'UPDATE isp_tenants SET pending_mutation = NULL WHERE id = ?',
          )
          .run(f.ctx.tenantId);
      }
      if (event === 'token revoked') {
        expect(f.now()).toBe(at);
        expect(await f.repo.settleAdmitted(f.ctx, old, linked)).toBe(false);
      }
      f.setTime(later);
      expect(await f.repo.settleAdmitted(f.ctx, old, linked)).toBe(false);
      expect((await f.run()).state).toBe('ambiguous');
      expect(f.gateway.find).toHaveBeenCalledExactlyOnceWith(
        old.intent.configuration,
        old.intent.marker,
      );
    }
    expect(f.gateway.create).not.toHaveBeenCalled();
    expect(f.row()).toMatchObject({
      id: old.intent.id,
      marker: old.intent.marker,
      attempts: 1,
    });
  },
);

it('rechecks fresh time even if the repository returned a live claim', async () => {
  const f = await setup();
  const live = f.repo.liveClaim.bind(f.repo);
  const read = vi
    .spyOn(f.repo, 'liveClaim')
    .mockImplementationOnce(async (...args) => {
      const row = await live(...args);
      expect(row?.leaseUntil).toBe(later);
      expect(f.now()).toBe(at);
      f.setTime(later);
      return row;
    });
  expect((await f.run()).state).toBe('pending');
  expect(read).toHaveBeenCalledTimes(1);
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.row()).toMatchObject({
    state: 'sending',
    attempts: 1,
    lease_until: later,
  });
});

it('holds nonterminal legacy rows for review without changing bytes, even after lease expiry', async () => {
  const f = await setup();
  const legacy = await f.repo.ensure(f.ctx, await f.intent(f.ctx, f.id));
  const token = randomUUID();
  await f.repo.claim(f.ctx, legacy.id, 1, token, at, later, 'create');
  expect(
    await f.repo.settle(f.ctx, legacy.id, token, {
      state: 'retry_wait',
      issue: null,
      dueAt: later,
      reason: 'RATE_LIMITED',
    }),
  ).toBe(true);
  const initial = f.row();
  expect(initial).toMatchObject({ state: 'retry_wait', attempts: 1 });
  expect(await f.run()).toMatchObject({
    state: 'manual_review',
    intentId: legacy.id,
  });
  f.setTime(later);
  expect(await f.run()).toMatchObject({
    state: 'manual_review',
    intentId: legacy.id,
  });
  expect(f.row()).toEqual(initial);
  expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.gateway.find).not.toHaveBeenCalled();
});

it('authorises reconciliation before reads and links only a complete exact single match for the same marker', async () => {
  const f = await setup();
  const incident = f.incident();
  f.gateway.create.mockRejectedValue(new Error('synthetic response loss'));
  const first = await f.run();
  expect(first.state).toBe('ambiguous');
  const before = f.row();
  expect(before).toMatchObject({
    state: 'ambiguous',
    lease_until: null,
    lease_token: null,
    attempts: 1,
  });
  const marker = before.marker;
  f.authoriseCreate.mockRejectedValueOnce(new JsmError('DENIED'));
  const queries = f.statements.length;
  await expect(f.run()).rejects.toMatchObject({ code: 'DENIED' });
  expect(f.statements).toHaveLength(queries);
  expect(f.gateway.find).not.toHaveBeenCalled();
  f.gateway.find
    .mockResolvedValueOnce({ complete: false, issues: [issue] })
    .mockResolvedValueOnce({ complete: true, issues: [issue] });
  expect(await f.run()).toEqual(first);
  expect(await f.run()).toEqual({
    state: 'linked',
    intentId: first.intentId,
    issue,
  });
  expect(f.gateway.find.mock.calls).toEqual([
    [f.config(), marker],
    [f.config(), marker],
  ]);
  expect(
    f.gateway.create.mock.calls[0]?.[1].requestFieldValues[
      f.config().fields.marker
    ],
  ).toBe(marker);
  expect(f.row()).toMatchObject({
    id: first.intentId,
    request_json: before.request_json,
    issue_id: issue.id,
    attempts: 1,
    reconciliations: 2,
  });
  expect(f.incident()).toEqual(incident);
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
});

it('does at most three read reconciliations for zero results; final review is stable', async () => {
  const f = await setup();
  f.gateway.create.mockResolvedValue({ kind: 'AMBIGUOUS' });
  const first = await f.run();
  expect(first.state).toBe('ambiguous');
  expect(f.row()).toMatchObject({ lease_token: null, lease_until: null });
  expect(await f.run()).toEqual(first);
  expect(await f.run()).toEqual(first);
  const manual = await f.run();
  expect(manual).toMatchObject({
    state: 'manual_review',
    intentId: first.intentId,
  });
  expect(await f.run()).toEqual(manual);
  expect(f.gateway.find).toHaveBeenCalledTimes(3);
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
  expect(f.row()).toMatchObject({
    id: first.intentId,
    attempts: 1,
    reconciliations: 3,
    state: 'manual_review',
    reason: 'AMBIGUOUS',
  });
});

it('sends multiple candidates to immediate manual review instead of choosing an identity', async () => {
  const f = await setup();
  f.gateway.create.mockResolvedValue({ kind: 'AMBIGUOUS' });
  f.gateway.find.mockResolvedValue({
    complete: true,
    issues: [issue, { id: '200', key: 'LH-2' }],
  });
  const first = await f.run();
  expect(first.state).toBe('ambiguous');
  const manual = await f.run();
  expect(manual).toEqual({
    state: 'manual_review',
    intentId: first.intentId,
    issue: null,
  });
  expect(await f.run()).toEqual(manual);
  expect(f.row()).toMatchObject({
    attempts: 1,
    reconciliations: 1,
    issue_id: null,
    issue_key: null,
  });
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
  expect(f.gateway.find).toHaveBeenCalledTimes(1);
});

it('preserves the receipt and live token after a real settlement failure, then only reads the same marker', async () => {
  const f = await setup();
  f.gateway.create.mockImplementation(async () => {
    f.failNext('issue_id = ?');
    return { kind: 'created', issue };
  });
  const first = await f.run();
  expect(first).toMatchObject({ state: 'pending' });
  const before = f.row();
  const stale = await f.claimed();
  expect(before).toMatchObject({
    id: first.intentId,
    state: 'sending',
    attempts: 1,
    lease_token: stale.token,
    lease_until: later,
  });
  expect(
    await f.repo.settleAdmitted(
      f.ctx,
      { ...stale, token: randomUUID() },
      linked,
    ),
  ).toBe(false);
  expect(await f.run()).toEqual(first);
  expect(f.gateway.find).not.toHaveBeenCalled();
  f.setTime(later);
  expect(await f.repo.settleAdmitted(f.ctx, stale, linked)).toBe(false);
  expect(await f.run()).toMatchObject({
    state: 'ambiguous',
    intentId: first.intentId,
  });
  f.gateway.find.mockResolvedValue({ complete: true, issues: [issue] });
  expect(await f.run()).toEqual({
    state: 'linked',
    intentId: first.intentId,
    issue,
  });
  expect(f.gateway.find.mock.calls).toEqual([
    [f.config(), before.marker],
    [f.config(), before.marker],
  ]);
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
  expect(f.row()).toMatchObject({
    attempts: 1,
    issue_id: issue.id,
    request_json: before.request_json,
    configuration_json: before.configuration_json,
  });
});

it('recovers a crashed final-read settlement with no fourth claim or resend and stable manual review', async () => {
  const f = await setup();
  f.gateway.create.mockResolvedValue({ kind: 'AMBIGUOUS' });
  f.gateway.find
    .mockResolvedValueOnce({ complete: true, issues: [] })
    .mockResolvedValueOnce({ complete: false, issues: [] })
    .mockImplementationOnce(async () => {
      f.failNext('issue_id = ?');
      return { complete: true, issues: [] };
    });
  const first = await f.run();
  expect(first.state).toBe('ambiguous');
  expect(await f.run()).toEqual(first);
  expect(await f.run()).toEqual(first);
  expect(await f.run()).toMatchObject({
    state: 'pending',
    intentId: first.intentId,
  });
  const crashed = f.row();
  expect(crashed).toMatchObject({
    attempts: 1,
    reconciliations: 3,
    state: 'reconciling',
    lease_until: later,
  });
  expect((await f.run()).state).toBe('pending');
  // Even an app clock ahead of SQLite cannot finalise before the DB deadline.
  const early = new SqlJsmRepository(f.driver, () => later);
  const exhausted = (await f.repo.existingIntent(f.ctx, f.id))!;
  expect(await early.exhaustAdmitted(f.ctx, exhausted)).toBe('not-finalised');
  expect(f.row()).toEqual(crashed);
  f.setTime(later);
  f.failNext('issue_id = ?');
  await expect(f.run()).rejects.toMatchObject({
    code: 'UNAVAILABLE',
    message: 'UNAVAILABLE',
  });
  expect(f.row()).toEqual(crashed);
  const final = await f.run();
  expect(final).toEqual({
    state: 'manual_review',
    intentId: first.intentId,
    issue: null,
  });
  expect(f.row()).toMatchObject({
    request_json: crashed.request_json,
    marker: crashed.marker,
    attempts: 1,
    reconciliations: 3,
    state: 'manual_review',
    version: Number(crashed.version) + 1,
    lease_token: null,
    lease_until: null,
  });
  expect(await f.run()).toEqual(final);
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
  expect(f.gateway.find).toHaveBeenCalledTimes(3);
});

it('does not project malformed configuration or invalid state', async () => {
  const f = await setup();
  const saved = await f.repo.ensureAdmitted(f.ctx, await f.intent(f.ctx, f.id));
  const { configuration_json } = f.row();
  f.sqlite
    .prepare('UPDATE jsm_intents SET configuration_json = ? WHERE id = ?')
    .run('{invalid}', saved.id);
  await expect(f.run()).rejects.toMatchObject({ code: 'INVALID' });
  f.sqlite
    .prepare(
      'UPDATE jsm_intents SET configuration_json = ?, state = ? WHERE id = ?',
    )
    .run(String(configuration_json), 'foreign_state', saved.id);
  await expect(f.run()).rejects.toMatchObject({ code: 'INVALID' });
  expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
  expect(f.gateway.create).not.toHaveBeenCalled();
});

it.each(['{bad audit', '[{"at":"invalid","state":"linked","version":2}]'])(
  'does not grant provider work with malformed stored audit %s',
  async (audit) => {
    const f = await setup();
    const saved = await f.repo.ensureAdmitted(
      f.ctx,
      await f.intent(f.ctx, f.id),
    );
    const corrupt = () =>
      f.sqlite
        .prepare('UPDATE jsm_intents SET audit_json = ? WHERE id = ?')
        .run(audit, saved.id);
    corrupt();
    await expect(f.run()).rejects.toBeInstanceOf(JsmError);
    expect(f.row()).toMatchObject({
      state: 'prepared',
      attempts: 0,
      lease_token: null,
    });
    expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
    expect(f.gateway.create).not.toHaveBeenCalled();
    f.sqlite
      .prepare("UPDATE jsm_intents SET audit_json = '[]' WHERE id = ?")
      .run(saved.id);
    f.gateway.create.mockResolvedValue({ kind: 'AMBIGUOUS' });
    expect((await f.run()).state).toBe('ambiguous');
    corrupt();
    await expect(f.run()).rejects.toBeInstanceOf(JsmError);
    expect(f.gateway.find).not.toHaveBeenCalled();
    expect(f.row()).toMatchObject({
      attempts: 1,
      reconciliations: 0,
      lease_token: null,
    });
  },
);

it('shows stable manual review without changing a damaged exhausted receipt', async () => {
  const f = await setup();
  f.gateway.create.mockResolvedValue({ kind: 'AMBIGUOUS' });
  const first = await f.run();
  expect(first.state).toBe('ambiguous');
  expect(await f.run()).toEqual(first);
  expect(await f.run()).toEqual(first);
  f.gateway.find.mockImplementationOnce(async () => {
    f.failNext('issue_id = ?');
    return { complete: true, issues: [] };
  });
  expect((await f.run()).state).toBe('pending');
  f.sqlite
    .prepare('UPDATE jsm_intents SET audit_json = ? WHERE id = ?')
    .run('{corrupt', first.intentId);
  const damaged = f.row();
  expect(damaged).toMatchObject({
    state: 'reconciling',
    attempts: 1,
    reconciliations: 3,
  });
  const ahead = new ControlledJsmCreateService({
    repository: new SqlJsmRepository(f.driver, () => later),
    gateway: f.gateway,
    now: () => later,
    id: randomUUID,
    authoriseCreate: f.authoriseCreate,
  });
  f.setTime('2026-11-27T00:00:59.999Z');
  expect(await ahead.create(f.ctx, f.id)).toMatchObject({
    state: 'pending',
    intentId: first.intentId,
  });
  expect(f.row()).toEqual(damaged);
  f.setTime(later);
  const read = f.driver.rows.bind(f.driver);
  f.driver.rows = async (query, params) => {
    if (query.startsWith('SELECT 1 AS eligible')) {
      f.driver.rows = read;
      throw new Error('private synthetic expiry read failure');
    }
    return read(query, params);
  };
  await expect(f.run()).rejects.toMatchObject({
    code: 'UNAVAILABLE',
    message: 'UNAVAILABLE',
  });
  expect(f.row()).toEqual(damaged);
  const expected = {
    state: 'manual_review',
    intentId: first.intentId,
    issue: null,
  };
  expect(await f.run()).toEqual(expected);
  expect(await f.run()).toEqual(expected);
  expect(f.row()).toEqual(damaged);
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
  expect(f.gateway.find).toHaveBeenCalledTimes(3);
});

it('keeps a DB-live final read pending for a worker one millisecond ahead, then replays its linked result', async () => {
  const f = await setup();
  f.gateway.create.mockResolvedValue({ kind: 'AMBIGUOUS' });
  const first = await f.run();
  expect(first.state).toBe('ambiguous');
  expect(await f.run()).toEqual(first);
  expect(await f.run()).toEqual(first);
  let entered!: () => void;
  let release!: () => void;
  const finding = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.gateway.find.mockImplementationOnce(async () => {
    entered();
    await waiting;
    return { complete: true, issues: [issue] };
  });
  const inFlight = f.run();
  await finding;
  const receipt = f.row();
  expect(receipt).toMatchObject({
    state: 'reconciling',
    attempts: 1,
    reconciliations: 3,
    lease_until: later,
  });
  f.setTime('2026-11-27T00:00:59.999Z');
  const ahead = new ControlledJsmCreateService({
    repository: new SqlJsmRepository(f.driver, () => later),
    gateway: f.gateway,
    now: () => later,
    id: randomUUID,
    authoriseCreate: f.authoriseCreate,
  });
  let observed;
  try {
    observed = await ahead.create(f.ctx, f.id);
    expect(f.row()).toEqual(receipt);
  } finally {
    release();
  }
  const confirmed = await inFlight;
  expect(observed).toEqual({
    state: 'pending',
    intentId: first.intentId,
    issue: null,
  });
  expect(confirmed).toEqual({
    state: 'linked',
    intentId: first.intentId,
    issue,
  });
  expect(await ahead.create(f.ctx, f.id)).toEqual(confirmed);
  expect(f.gateway.find).toHaveBeenCalledTimes(3);
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
});

it('rejects live settlement that reaches the database exactly at lease expiry', async () => {
  const f = await setup();
  const saved = await f.repo.ensureAdmitted(f.ctx, await f.intent(f.ctx, f.id));
  const claimed = (await f.repo.claimAdmitted(
    f.ctx,
    saved,
    randomUUID(),
    at,
    later,
    'create',
  ))!;
  expect(claimed.intent.leaseUntil).toBe(later);
  const repo = new SqlJsmRepository(
    {
      ...f.driver,
      async write(query, params) {
        if (query.includes('issue_id = ?')) {
          await Promise.resolve();
          f.setTime(later);
        }
        return f.driver.write(query, params);
      },
    },
    f.now,
  );
  expect(await repo.settleAdmitted(f.ctx, claimed, linked)).toBe(false);
  expect(f.now()).toBe(later);
  expect(f.row()).toMatchObject({
    state: 'sending',
    attempts: 1,
    lease_token: claimed.token,
    issue_id: null,
    audit_json: '[]',
  });
});

it('projects only issue id/key on immediate and replayed linked results', async () => {
  const f = await setup();
  const returned = { ...issue, opaque: 'not a public result field' };
  f.gateway.create.mockResolvedValue({ kind: 'created', issue: returned });
  const immediate = await f.run();
  expect(immediate).toEqual({ state: 'linked', intentId: f.row().id, issue });
  expect(await f.run()).toEqual(immediate);
});

it('sanitises a SQL settlement read failure and keeps the receipt consumed', async () => {
  const f = await setup();
  const read = f.driver.rows.bind(f.driver);
  let failed = false;
  f.gateway.create.mockImplementationOnce(async () => {
    f.driver.rows = async (query, params) => {
      if (!failed && query.includes('AND lease_token = ? AND version = ?')) {
        failed = true;
        throw new Error('arbitrary private database driver text');
      }
      return read(query, params);
    };
    return { kind: 'created', issue };
  });
  const failure: unknown = await f.run().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(JsmError);
  expect(failure).toMatchObject({
    code: 'UNAVAILABLE',
    message: 'UNAVAILABLE',
  });
  expect(failed).toBe(true);
  expect(f.row()).toMatchObject({
    state: 'sending',
    attempts: 1,
    issue_id: null,
  });
  expect((await f.run()).state).toBe('pending');
  expect(f.gateway.create).toHaveBeenCalledTimes(1);
});

it('does not run preflight when tenant revocation wins between claim UPDATE and readback', async () => {
  const f = await setup();
  const write = f.driver.write.bind(f.driver);
  f.driver.write = async (query, params) => {
    const count = await write(query, params);
    if (query.includes('attempts = attempts +')) {
      expect(count).toBe(1);
      f.sqlite
        .prepare('UPDATE isp_tenants SET pending_mutation = ? WHERE id = ?')
        .run('{}', f.ctx.tenantId);
    }
    return count;
  };
  expect((await f.run()).state).toBe('pending');
  expect(f.row()).toMatchObject({ state: 'sending', attempts: 1 });
  expect(f.gateway.verifyConfiguration).not.toHaveBeenCalled();
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.gateway.find).not.toHaveBeenCalled();
});

it('does not POST if the audit becomes malformed during awaited preflight', async () => {
  const f = await setup();
  f.gateway.verifyConfiguration.mockImplementationOnce(async () => {
    await Promise.resolve();
    f.sqlite
      .prepare('UPDATE jsm_intents SET audit_json = ? WHERE incident_id = ?')
      .run('{corrupt', f.id);
    return true;
  });
  await expect(f.run()).rejects.toMatchObject({
    code: 'UNAVAILABLE',
    message: 'UNAVAILABLE',
  });
  expect(f.gateway.create).not.toHaveBeenCalled();
  expect(f.row()).toMatchObject({
    state: 'sending',
    attempts: 1,
    audit_json: '{corrupt',
  });
});
