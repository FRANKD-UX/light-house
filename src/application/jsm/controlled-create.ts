import { classification } from '../../domain/incidents/classification';
import { uuid, utc } from '../../domain/inventory/model';
import type { TenantContext } from '../ports/tenant-context';
import {
  JsmError,
  controlledPolicy,
  maxControlledReconciliations,
  type AdmissionIntent,
  type ControlledClaim,
  type ControlledDispatchAuthority,
  type ControlledJsmRepository,
  type ControlledSettlement,
  type JsmGateway,
} from './contracts';
import { bound, configuration, request } from './validation';
import type { JsmResult } from './service';

/** Supplied by a trusted assembly; authorises the exact scoped incident. */
export type CreateAuthorizer = (
  ctx: TenantContext,
  incidentId: string,
) => Promise<void>;

export interface ControlledJsmDependencies {
  readonly repository: ControlledJsmRepository;
  readonly gateway: JsmGateway;
  now(): string;
  id(): string;
  authoriseCreate: CreateAuthorizer;
}

export interface ControlledJsmResult extends Omit<JsmResult, 'state'> {
  readonly state:
    Exclude<JsmResult['state'], 'retry_wait'> | 'jsm_schema_not_ready';
}

function result(
  state: ControlledJsmResult['state'],
  row?: AdmissionIntent,
): ControlledJsmResult {
  const issue = state === 'linked' ? row?.issue : null;
  return {
    state,
    intentId: row?.id ?? null,
    issue: issue ? { id: issue.id, key: issue.key } : null,
  };
}

const manualReview = (
  reason: Extract<ControlledSettlement, { state: 'manual_review' }>['reason'],
): ControlledSettlement => ({ state: 'manual_review', issue: null, reason });

/** Explicitly authorised one-POST lane. Preparation never calls Jira. */
export class ControlledJsmCreateService {
  constructor(private readonly deps: ControlledJsmDependencies) {}

  async create(
    ctx: TenantContext,
    incidentId: unknown,
  ): Promise<ControlledJsmResult> {
    const admitted = await this.admit(ctx, incidentId);
    return 'admission' in admitted ? this.runAdmitted(ctx, admitted) : admitted;
  }

  async prepare(
    ctx: TenantContext,
    incidentId: unknown,
    configurationVersion?: number,
  ): Promise<ControlledJsmResult> {
    const admitted = await this.admit(ctx, incidentId, configurationVersion);
    return 'admission' in admitted ? result('pending', admitted) : admitted;
  }

  private async admit(
    ctx: TenantContext,
    incidentId: unknown,
    configurationVersion?: number,
  ): Promise<AdmissionIntent | ControlledJsmResult> {
    const id = uuid(incidentId);
    await this.deps.authoriseCreate(ctx, id);
    let row: AdmissionIntent | null;
    try {
      // This read checks schema readiness even if there is no JSM configuration.
      row = await this.deps.repository.existingIntent(ctx, id);
    } catch (error) {
      if (error instanceof JsmError && error.code === 'NOT_READY')
        return result('jsm_schema_not_ready');
      throw error;
    }
    if (!row) {
      const incident = await this.deps.repository.incident(ctx, id);
      if (!incident) throw new JsmError('NOT_READY');
      bound(ctx, incident);
      if (incident.id !== id) throw new JsmError('DENIED');
      if (
        !incident.classification ||
        classification(incident.classification).effectiveSeverity === '0'
      )
        return result('classification_required');

      const rawConfig = await this.deps.repository.configuration(ctx);
      if (!rawConfig) return result('configuration_required');
      const config = configuration(ctx, rawConfig);
      if (config.formatVersion !== 2) return result('configuration_required');
      if (
        configurationVersion !== undefined &&
        config.version !== configurationVersion
      )
        throw new JsmError('CONFLICT');

      const idForIntent = uuid(this.deps.id());
      const marker = `light-house-${idForIntent}`;
      row = await this.deps.repository.ensureAdmitted(ctx, {
        installationId: ctx.installationId,
        tenantId: ctx.tenantId,
        id: idForIntent,
        incidentId: id,
        marker,
        configuration: config,
        request: request(config, incident, marker),
        state: 'prepared',
        version: 1,
        attempts: 0,
        reconciliations: 0,
        dueAt: null,
        leaseUntil: null,
        issue: null,
        reason: null,
      });
    }
    bound(ctx, row);
    bound(ctx, row.configuration);
    if (row.incidentId !== id) throw new JsmError('DENIED');
    if (
      configurationVersion !== undefined &&
      row.configuration.version !== configurationVersion
    )
      throw new JsmError('CONFLICT');
    if (row.state === 'linked' || row.state === 'manual_review')
      return result(row.state, row);
    if (row.admission !== controlledPolicy) return result('manual_review', row);
    return row;
  }

  async processAdmitted(
    ctx: TenantContext,
    incidentId: unknown,
    intentId: unknown,
    approval: {
      configurationVersion: number;
      intentVersion: number;
      mode: 'create' | 'reconcile';
      authority: ControlledDispatchAuthority;
    },
  ): Promise<ControlledJsmResult> {
    const id = uuid(incidentId);
    const admittedId = uuid(intentId);
    await this.deps.authoriseCreate(ctx, id);
    const row = await this.deps.repository.existingIntent(ctx, id);
    if (!row) throw new JsmError('NOT_READY');
    bound(ctx, row);
    bound(ctx, row.configuration);
    if (row.id !== admittedId || row.incidentId !== id)
      throw new JsmError('DENIED');
    if (row.configuration.version !== approval.configurationVersion)
      throw new JsmError('CONFLICT');
    if (row.state === 'linked' || row.state === 'manual_review')
      return result(row.state, row);
    if (row.admission !== controlledPolicy) return result('manual_review', row);
    // The claim CAS consumes this exact durable version. A redelivered create
    // approval can never change into authority for an observation.
    if (
      row.version !== approval.intentVersion ||
      (approval.mode === 'create'
        ? row.state !== 'prepared'
        : row.attempts !== 1 || row.state === 'prepared')
    )
      return result('pending', row);
    return this.runAdmitted(ctx, row, approval.authority);
  }

  private async runAdmitted(
    ctx: TenantContext,
    row: AdmissionIntent,
    authority?: ControlledDispatchAuthority,
  ): Promise<ControlledJsmResult> {
    const id = row.incidentId;
    const now = utc(this.deps.now());
    if (row.leaseUntil && row.leaseUntil > now) return result('pending', row);
    if (row.reconciliations >= maxControlledReconciliations) {
      // A crash on the last read must not require a fourth claim or invented lease.
      const exhaustion = await this.deps.repository.exhaustAdmitted(ctx, row);
      if (
        exhaustion === 'finalised' ||
        exhaustion === 'expired-audit-unreadable'
      )
        return result('manual_review', row);
      const latest = await this.deps.repository.existingIntent(ctx, id);
      if (
        latest?.id === row.id &&
        latest.incidentId === id &&
        latest.admission === controlledPolicy &&
        (latest.state === 'manual_review' || latest.state === 'linked')
      )
        return result(latest.state, latest);
      return result('pending', row);
    }

    const mode = row.state === 'prepared' ? 'create' : 'reconcile';
    const token = uuid(this.deps.id());
    const claim = await this.deps.repository.claimAdmitted(
      ctx,
      row,
      token,
      now,
      new Date(Date.parse(now) + 60_000).toISOString(),
      mode,
      authority,
    );
    if (!claim) return result('pending', row);
    bound(ctx, claim.intent);
    bound(ctx, claim.intent.configuration);
    if (claim.intent.id !== row.id || claim.intent.incidentId !== id)
      throw new JsmError('DENIED');
    if (
      claim.token !== token ||
      claim.intent.version !== row.version + 1 ||
      claim.intent.admission !== controlledPolicy ||
      claim.intent.attempts !== 1 ||
      claim.intent.state !== (mode === 'create' ? 'sending' : 'reconciling')
    )
      throw new JsmError('INVALID');
    if (
      !claim.intent.leaseUntil ||
      claim.intent.leaseUntil <= utc(this.deps.now())
    )
      return result('pending', row);
    return mode === 'create'
      ? this.send(ctx, claim, authority)
      : this.reconcile(ctx, claim, authority);
  }

  private async live(
    ctx: TenantContext,
    claim: ControlledClaim,
    authority?: ControlledDispatchAuthority,
  ): Promise<AdmissionIntent | null> {
    try {
      return await this.deps.repository.liveClaim(ctx, claim, authority);
    } catch (error) {
      if (error instanceof JsmError && error.code === 'NOT_READY') return null;
      throw error;
    }
  }

  private async send(
    ctx: TenantContext,
    claim: ControlledClaim,
    authority?: ControlledDispatchAuthority,
  ): Promise<ControlledJsmResult> {
    let configured = false;
    try {
      configured = await this.deps.gateway.verifyConfiguration(
        claim.intent.configuration,
      );
    } catch {
      // A failed preflight is a configuration blocker, not an ambiguous POST.
    }
    await this.deps.authoriseCreate(ctx, claim.intent.incidentId);
    const live = await this.live(ctx, claim, authority);
    if (!live || !live.leaseUntil || live.leaseUntil <= utc(this.deps.now()))
      return result('pending', claim.intent);
    if (!configured)
      return this.finish(ctx, claim, manualReview('CONFIGURATION'));

    let outcome;
    try {
      // No awaited work between the fresh expiry check above and invoking POST.
      outcome = await this.deps.gateway.create(
        live.configuration,
        live.request,
      );
    } catch {
      outcome = { kind: 'AMBIGUOUS' } as const;
    }
    if (outcome.kind === 'created')
      return this.finish(ctx, claim, {
        state: 'linked',
        issue: outcome.issue,
        reason: null,
      });
    if (outcome.kind === 'AMBIGUOUS')
      return this.finish(ctx, claim, {
        state: 'ambiguous',
        issue: null,
        reason: 'AMBIGUOUS',
      });
    const validDelay =
      outcome.kind === 'RATE_LIMITED' &&
      Number.isInteger(outcome.retryAfterSeconds) &&
      outcome.retryAfterSeconds >= 1 &&
      outcome.retryAfterSeconds <= 3600;
    return this.finish(
      ctx,
      claim,
      manualReview(validDelay ? 'RATE_LIMITED' : 'CONFIGURATION'),
    );
  }

  private async reconcile(
    ctx: TenantContext,
    claim: ControlledClaim,
    authority?: ControlledDispatchAuthority,
  ): Promise<ControlledJsmResult> {
    const live = await this.live(ctx, claim, authority);
    if (!live || !live.leaseUntil || live.leaseUntil <= utc(this.deps.now()))
      return result('pending', claim.intent);
    let found;
    try {
      found = await this.deps.gateway.find(live.configuration, live.marker);
    } catch {
      found = { complete: false, issues: [] };
    }
    const issue = found.issues[0];
    if (found.complete && found.issues.length === 1 && issue)
      return this.finish(ctx, claim, { state: 'linked', issue, reason: null });
    if (
      found.issues.length > 1 ||
      live.reconciliations >= maxControlledReconciliations
    )
      return this.finish(ctx, claim, manualReview('AMBIGUOUS'));
    return this.finish(ctx, claim, {
      state: 'ambiguous',
      issue: null,
      reason: 'AMBIGUOUS',
    });
  }

  private async finish(
    ctx: TenantContext,
    claim: ControlledClaim,
    settlement: ControlledSettlement,
  ): Promise<ControlledJsmResult> {
    if (await this.deps.repository.settleAdmitted(ctx, claim, settlement))
      return result(settlement.state, {
        ...claim.intent,
        issue: settlement.issue,
      });
    // Lost/fenced settlement cannot create another attempt. Replay reads the same receipt.
    return result('pending', claim.intent);
  }
}
