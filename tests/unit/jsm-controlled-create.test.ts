import { sourceClassification } from '../../src/domain/incidents/classification';
import { describe, expect, it, vi } from 'vitest';
import { ControlledJsmCreateService } from '../../src/application/jsm/controlled-create';
import { configuration, request } from '../../src/application/jsm/validation';
import {
  JsmError,
  controlledPolicy,
  type JsmConfiguration,
  type AdmissionIntent,
  type ControlledJsmRepository,
} from '../../src/application/jsm/contracts';
import type { ControlledJsmDependencies } from '../../src/application/jsm/controlled-create';
import type { TenantContext } from '../../src/application/ports/tenant-context';

const tenantId = '11111111-1111-4111-8111-111111111111';
const incidentId = '22222222-2222-4222-8222-222222222222';
const ctx: TenantContext = {
  installationId: 'synthetic-installation',
  tenantId,
  actor: { kind: 'system' },
};
const config: JsmConfiguration = {
  installationId: ctx.installationId,
  tenantId,
  version: 1,
  projectId: '10',
  serviceDeskId: '20',
  requestTypeId: '30',
  fields: {
    marker: 'customfield_101',
    deadline: 'customfield_102',
    warning: 'customfield_103',
    policy: 'customfield_104',
  },
  formatVersion: 2,
  priorityIds: { '5': '1', '4': '2', '3': '3', '2': '4', '1': '5' },
};
function setup() {
  let now = '2026-11-27T00:00:00.000Z';
  let sequence = 0;
  let row: AdmissionIntent | null = null;
  let token = '';
  let authorised = true;
  const incident = {
    installationId: ctx.installationId,
    tenantId,
    id: incidentId,
    summary: 'Synthetic outage',
    description: 'Synthetic uplink and aggregate impact only.',
    classification: sourceClassification('5'),
    priority: 'P1' as const,
    warningAt: '2026-11-27T00:45:00.000Z',
    deadlineAt: '2026-11-27T01:00:00.000Z',
    policyVersionId: '33333333-3333-4333-8333-333333333333',
  };
  const repository: ControlledJsmRepository = {
    incident: vi.fn(async () => incident),
    existingIntent: vi.fn(async () => row),
    configuration: vi.fn(async () => config),
    ensureAdmitted: vi.fn(
      async (_ctx, next) =>
        row ?? (row = { ...next, admission: controlledPolicy }),
    ),
    claimAdmitted: vi.fn(
      async (_ctx, expected, claimToken, at, until, mode) => {
        if (
          !row ||
          row.id !== expected.id ||
          row.incidentId !== expected.incidentId ||
          row.version !== expected.version ||
          (row.leaseUntil && row.leaseUntil > at)
        )
          return null;
        // Controlled lane: claim only from prepared with attempts=0 for create.
        if (
          mode === 'create' &&
          (row.state !== 'prepared' || row.attempts !== 0)
        )
          return null;
        token = claimToken;
        row = {
          ...row,
          state: mode === 'create' ? 'sending' : 'reconciling',
          version: row.version + 1,
          leaseUntil: until,
          attempts: row.attempts + (mode === 'create' ? 1 : 0),
          reconciliations: row.reconciliations + (mode === 'reconcile' ? 1 : 0),
        };
        return { intent: row, token };
      },
    ),
    liveClaim: vi.fn(async (_ctx, claim) =>
      row && row.version === claim.intent.version && token === claim.token
        ? row
        : null,
    ),
    exhaustAdmitted: vi.fn(async () => 'not-finalised' as const),
    settleAdmitted: vi.fn(async (_ctx, claim, value) => {
      if (!row || row.id !== claim.intent.id || token !== claim.token)
        return false;
      row = { ...row, ...value, version: row.version + 1, leaseUntil: null };
      return true;
    }),
  };
  const deps: ControlledJsmDependencies = {
    repository,
    gateway: {
      verifyConfiguration: vi.fn(async () => true),
      create: vi.fn(async () => ({
        kind: 'created' as const,
        issue: { id: '100', key: 'SYN-1' },
      })),
      find: vi.fn(async () => ({ complete: true, issues: [] })),
    },
    now: () => now,
    id: () =>
      `${String(++sequence).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
    authoriseCreate: vi.fn(async () => {
      if (!authorised) throw new JsmError('DENIED');
    }),
  };
  return {
    deps,
    repository,
    incident,
    service: new ControlledJsmCreateService(deps),
    get row() {
      return row;
    },
    set(value: Partial<AdmissionIntent>) {
      row = { ...row!, ...value };
    },
    advance() {
      now = '2026-11-27T02:00:00.000Z';
    },
    denyAuth() {
      authorised = false;
    },
    grantAuth() {
      authorised = true;
    },
  };
}

describe('controlled one-POST JSM creation — service with mocked repository', () => {
  it('requires explicit authorisation before any read or I/O', async () => {
    const s = setup();
    s.denyAuth();
    await expect(s.service.create(ctx, incidentId)).rejects.toThrow('DENIED');
    expect(s.deps.gateway.create).not.toHaveBeenCalled();
    expect(s.repository.ensureAdmitted).not.toHaveBeenCalled();
    expect(s.repository.incident).not.toHaveBeenCalled();
    s.grantAuth();
    expect((await s.service.create(ctx, incidentId)).state).toBe('linked');
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
  });

  it('persists intent before create, maps once and never creates a second POST', async () => {
    const s = setup();
    vi.mocked(s.deps.gateway.create).mockImplementation(async () => {
      expect(s.row?.state).toBe('sending');
      expect(s.row?.attempts).toBe(1);
      return { kind: 'created', issue: { id: '100', key: 'SYN-1' } };
    });
    expect((await s.service.create(ctx, incidentId)).state).toBe('linked');
    expect((await s.service.create(ctx, incidentId)).issue?.key).toBe('SYN-1');
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
  });

  it('suppresses concurrent duplicate POST through atomic claim fencing', async () => {
    const s = setup();
    const results = await Promise.all([
      s.service.create(ctx, incidentId),
      s.service.create(ctx, incidentId),
    ]);
    const states = results.map((r) => r.state);
    expect(states).toContain('linked');
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
  });

  it('first RATE_LIMITED enters manual_review — no retry_wait, no retryAfter fabrication', async () => {
    const s = setup();
    vi.mocked(s.deps.gateway.create).mockResolvedValue({
      kind: 'RATE_LIMITED',
      retryAfterSeconds: 10,
    });
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'manual_review',
    );
    expect(s.row?.dueAt).toBeNull();
    expect(s.row?.state).toBe('manual_review');
    // Replay stays manual_review.
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'manual_review',
    );
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
  });

  it('reconciles network loss without another POST and enters manual_review at limit', async () => {
    const s = setup();
    vi.mocked(s.deps.gateway.create).mockRejectedValue(
      new Error('private arbitrary message'),
    );
    // First call: POST throws → settle ambiguous.
    expect((await s.service.create(ctx, incidentId)).state).toBe('ambiguous');
    // Second call: lease inactive → reconcile → ambiguous.
    expect((await s.service.create(ctx, incidentId)).state).toBe('ambiguous');
    // Third call: reconcile → ambiguous.
    expect((await s.service.create(ctx, incidentId)).state).toBe('ambiguous');
    // Fourth call: replicas >= 3 → manual_review.
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'manual_review',
    );
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
    expect(s.deps.gateway.find).toHaveBeenCalledTimes(3);
  });

  it('links exactly one verified reconciliation candidate', async () => {
    const s = setup();
    vi.mocked(s.deps.gateway.create).mockResolvedValue({ kind: 'AMBIGUOUS' });
    await s.service.create(ctx, incidentId);
    vi.mocked(s.deps.gateway.find).mockResolvedValue({
      complete: true,
      issues: [{ id: '100', key: 'SYN-1' }],
    });
    expect((await s.service.create(ctx, incidentId)).state).toBe('linked');
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
    expect(s.deps.gateway.find).toHaveBeenCalledTimes(1);
  });

  it('multiple candidates require manual_review; incomplete/throwing search cannot link', async () => {
    const s = setup();
    vi.mocked(s.deps.gateway.create).mockResolvedValue({ kind: 'AMBIGUOUS' });
    await s.service.create(ctx, incidentId);
    vi.mocked(s.deps.gateway.find).mockRejectedValue(new Error('private'));
    expect((await s.service.create(ctx, incidentId)).state).toBe('ambiguous');
    vi.mocked(s.deps.gateway.find).mockResolvedValue({
      complete: false,
      issues: [{ id: '100', key: 'SYN-1' }],
    });
    expect((await s.service.create(ctx, incidentId)).state).toBe('ambiguous');
    vi.mocked(s.deps.gateway.find).mockResolvedValue({
      complete: true,
      issues: [
        { id: '100', key: 'SYN-1' },
        { id: '101', key: 'SYN-2' },
      ],
    });
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'manual_review',
    );
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
  });

  it('configuration drift stops before any POST and enters manual_review', async () => {
    const s = setup();
    vi.mocked(s.deps.gateway.verifyConfiguration).mockResolvedValue(false);
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'manual_review',
    );
    expect(s.deps.gateway.create).not.toHaveBeenCalled();
  });

  it('persists CONFIGURATION in manual_review without another POST on redelivery', async () => {
    const s = setup();
    vi.mocked(s.deps.gateway.create).mockResolvedValue({
      kind: 'CONFIGURATION',
    });
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'manual_review',
    );
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
    // Replay stays manual_review.
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'manual_review',
    );
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
    expect(s.row?.reason).toBe('CONFIGURATION');
  });

  it('fails closed on missing references and cross-tenant repository results', async () => {
    const s = setup();
    vi.mocked(s.repository.incident).mockResolvedValueOnce(null);
    await expect(s.service.create(ctx, incidentId)).rejects.toMatchObject({
      code: 'NOT_READY',
    });
    s.incident.tenantId = '44444444-4444-4444-8444-444444444444';
    await expect(s.service.create(ctx, incidentId)).rejects.toMatchObject({
      code: 'DENIED',
    });
    expect(s.deps.gateway.create).not.toHaveBeenCalled();
  });

  it('rejects foreign existing/claimed intent and lost claim', async () => {
    const s = setup();
    await s.service.create(ctx, incidentId);
    s.set({ tenantId: '44444444-4444-4444-8444-444444444444' });
    await expect(s.service.create(ctx, incidentId)).rejects.toMatchObject({
      code: 'DENIED',
    });
    s.set({ tenantId, incidentId: '44444444-4444-4444-8444-444444444444' });
    await expect(s.service.create(ctx, incidentId)).rejects.toMatchObject({
      code: 'DENIED',
    });
    s.set({ incidentId, state: 'prepared', leaseUntil: null, attempts: 0 });
    vi.mocked(s.repository.claimAdmitted).mockResolvedValueOnce(null);
    expect((await s.service.create(ctx, incidentId)).state).toBe('pending');
    vi.mocked(s.repository.claimAdmitted).mockResolvedValueOnce({
      token: '66666666-6666-4666-8666-666666666666',
      intent: {
        ...s.row!,
        id: '55555555-5555-4555-8555-555555555555',
      },
    });
    await expect(s.service.create(ctx, incidentId)).rejects.toMatchObject({
      code: 'DENIED',
    });
  });

  it('requires classification without creating an intent or performing I/O', async () => {
    const s = setup();
    s.incident.classification = sourceClassification('0');
    expect(await s.service.create(ctx, incidentId)).toEqual({
      state: 'classification_required',
      intentId: null,
      issue: null,
    });
    expect(s.repository.ensureAdmitted).not.toHaveBeenCalled();
    expect(s.deps.gateway.create).not.toHaveBeenCalled();
  });

  it('does not POST when configuration is missing or legacy format', async () => {
    const s = setup();
    vi.mocked(s.repository.configuration).mockResolvedValue(null);
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'configuration_required',
    );
    expect(s.repository.ensureAdmitted).not.toHaveBeenCalled();
    // Legacy configuration.
    const legacy: JsmConfiguration = {
      ...config,
      formatVersion: 1,
      priorityIds: { P1: '1', P2: '2', P3: '3' },
    };
    vi.mocked(s.repository.configuration).mockResolvedValue(legacy);
    expect((await s.service.create(ctx, incidentId)).state).toBe(
      'configuration_required',
    );
    expect(s.repository.ensureAdmitted).not.toHaveBeenCalled();
  });

  it('validates field IDs, metadata bindings and safe request values', () => {
    expect(configuration(ctx, config)).toEqual(config);
    expect(() => configuration(ctx, null)).toThrow('INVALID');
    expect(() =>
      configuration(ctx, { ...config, projectId: '1 OR 1=1' }),
    ).toThrow('INVALID');
    expect(() =>
      configuration(ctx, {
        ...config,
        fields: { ...config.fields, marker: 'summary' },
      }),
    ).toThrow('INVALID');
    expect(() =>
      configuration(ctx, {
        ...config,
        fields: { ...config.fields, marker: config.fields.policy },
      }),
    ).toThrow('INVALID');
    expect(() =>
      configuration(ctx, {
        ...config,
        tenantId: '44444444-4444-4444-8444-444444444444',
      }),
    ).toThrow('DENIED');
    const s = setup();
    const marker = 'light-house-55555555-5555-4555-8555-555555555555';
    expect(
      request(config, s.incident, marker).requestFieldValues.priority,
    ).toEqual({ id: '1' });
    expect(() => request(config, s.incident, 'unsafe')).toThrow('INVALID');
  });

  it('atomic ensure race winner is authoritative', async () => {
    const s = setup();
    await s.service.create(ctx, incidentId);
    const winner = { ...s.row!, state: 'ambiguous' as const, issue: null };
    s.set(winner);
    vi.mocked(s.repository.existingIntent).mockResolvedValueOnce(null);
    vi.mocked(s.repository.ensureAdmitted).mockResolvedValueOnce(winner);
    expect((await s.service.create(ctx, incidentId)).state).toBe('ambiguous');
    expect(s.deps.gateway.find).toHaveBeenLastCalledWith(
      winner.configuration,
      winner.marker,
    );
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
  });

  it('ambiguous receipt preserved on lost settlement — no second POST', async () => {
    const s = setup();
    vi.mocked(s.repository.settleAdmitted).mockResolvedValue(false);
    expect((await s.service.create(ctx, incidentId)).state).toBe('pending');
    expect((await s.service.create(ctx, incidentId)).state).toBe('pending');
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
    s.advance();
    await s.service.create(ctx, incidentId);
    expect(s.deps.gateway.find).toHaveBeenCalledTimes(1);
    expect(s.deps.gateway.create).toHaveBeenCalledTimes(1);
  });
});
