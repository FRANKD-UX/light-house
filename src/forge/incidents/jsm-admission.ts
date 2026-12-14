import { ControlledJsmCreateService } from '../../application/jsm/controlled-create';
import { JsmCreationService } from '../../application/jsm/service';
import { controlledPolicy, JsmError } from '../../application/jsm/contracts';
import type { TenantContext } from '../../application/ports/tenant-context';
import type { InstallationEnvironment } from '../../domain/inventory/environment';
import { integer, object, text, utc, uuid } from '../../domain/inventory/model';
import { ForgeJsmGateway } from '../../infrastructure/jsm/forge-gateway';
import type { SqlDriver } from '../../infrastructure/sql/driver';
import { SqlJsmRepository } from '../../infrastructure/sql/jsm-repository';

const jobLifetimeMs = 900_000;
export const jsmEnabled = () =>
  process.env.LIGHT_HOUSE_JSM_CREATE === 'enabled';

export function jsmDispatch(
  input: unknown,
  installationId: string,
  environment: InstallationEnvironment,
) {
  const job = object(input);
  if (
    job.kind !== 'create-jsm' ||
    (job.mode !== 'create' && job.mode !== 'reconcile') ||
    job.installationId !== installationId ||
    job.environment !== environment ||
    Object.keys(job).some(
      (key) =>
        ![
          'kind',
          'mode',
          'installationId',
          'environment',
          'tenantId',
          'accountId',
          'grantVersion',
          'incidentId',
          'intentId',
          'intentVersion',
          'sourceId',
          'configurationVersion',
          'issuedAt',
        ].includes(key),
    )
  )
    throw new JsmError('DENIED');
  return {
    kind: 'create-jsm' as const,
    mode: job.mode,
    installationId,
    environment,
    tenantId: uuid(job.tenantId),
    accountId: text(job.accountId, 128),
    grantVersion: integer(job.grantVersion),
    incidentId: uuid(job.incidentId),
    intentId: uuid(job.intentId),
    intentVersion: integer(job.intentVersion),
    sourceId: uuid(job.sourceId),
    configurationVersion: integer(job.configurationVersion),
    issuedAt: utc(job.issuedAt),
  } as const;
}

export function releaseJsm(
  db: SqlDriver,
  environment: InstallationEnvironment,
  now: () => string,
  id: () => string,
) {
  const repository = new SqlJsmRepository(db, now, environment);
  const gateway = new ForgeJsmGateway();

  async function admin(ctx: TenantContext): Promise<number> {
    if (!jsmEnabled() || ctx.actor.kind !== 'atlassian-user')
      throw new JsmError('DENIED');
    const rows = await db.rows<{ version: number }>(
      "SELECT m.version FROM tenant_memberships m JOIN isp_tenants t ON t.id = m.tenant_id JOIN installation_metadata i ON i.installation_id = t.installation_id WHERE t.installation_id = ? AND t.id = ? AND t.status = 'active' AND t.pending_mutation IS NULL AND i.environment = ? AND i.readiness = 'ready' AND i.schema_version = 1 AND m.account_id = ? AND m.status = 'active' AND m.role = 'admin' AND (m.expires_at IS NULL OR STR_TO_DATE(m.expires_at, '%Y-%m-%dT%H:%i:%s.%fZ') > UTC_TIMESTAMP(3))",
      [ctx.installationId, ctx.tenantId, environment, ctx.actor.accountId],
    );
    if (rows.length !== 1) throw new JsmError('DENIED');
    return integer(rows[0]!.version);
  }

  async function activeIncident(ctx: TenantContext, incidentId: string) {
    const rows = await db.rows<{ id: string; source_id: string }>(
      "SELECT i.id, i.source_id FROM incidents i JOIN monitoring_sources s ON s.installation_id = i.installation_id AND s.tenant_id = i.tenant_id AND s.id = i.source_id WHERE i.installation_id = ? AND i.tenant_id = ? AND i.id = ? AND s.status = 'active'",
      [ctx.installationId, ctx.tenantId, incidentId],
    );
    if (rows.length !== 1 || rows[0]!.id !== incidentId)
      throw new JsmError('DENIED');
    return uuid(rows[0]!.source_id);
  }

  function dispatch(
    ctx: TenantContext,
    intent: NonNullable<Awaited<ReturnType<typeof repository.existingIntent>>>,
    mode: 'create' | 'reconcile',
    grantVersion: number,
    sourceId: string,
  ) {
    if (ctx.actor.kind !== 'atlassian-user') throw new JsmError('DENIED');
    return {
      kind: 'create-jsm' as const,
      mode,
      installationId: ctx.installationId,
      environment,
      tenantId: ctx.tenantId,
      accountId: ctx.actor.accountId,
      grantVersion,
      incidentId: intent.incidentId,
      intentId: intent.id,
      intentVersion: intent.version,
      sourceId,
      configurationVersion: intent.configuration.version,
      issuedAt: utc(now()),
    };
  }

  async function uncertainIntent(ctx: TenantContext, incidentId: string) {
    const intent = await repository.existingIntent(ctx, incidentId);
    if (
      intent?.incidentId !== incidentId ||
      intent.admission !== controlledPolicy ||
      intent.attempts !== 1 ||
      !['sending', 'reconciling', 'ambiguous'].includes(intent.state)
    )
      return null;
    return intent;
  }

  return {
    async settings(ctx: TenantContext) {
      await admin(ctx);
      const config = await repository.configuration(ctx);
      return config
        ? {
            version: config.version,
            projectId: config.projectId,
            serviceDeskId: config.serviceDeskId,
            requestTypeId: config.requestTypeId,
          }
        : null;
    },
    async reconciliation(ctx: TenantContext, input: unknown) {
      await admin(ctx);
      const incidentId = uuid(input);
      const intent = await uncertainIntent(ctx, incidentId);
      if (!intent) return null;
      const { projectId, serviceDeskId, requestTypeId } = intent.configuration;
      return {
        version: intent.version,
        projectId,
        serviceDeskId,
        requestTypeId,
      };
    },
    async configure(ctx: TenantContext, input: unknown, rawExpected: unknown) {
      const configured = object(input);
      if (
        Object.keys(configured).some(
          (key) =>
            ![
              'projectId',
              'serviceDeskId',
              'requestTypeId',
              'fields',
              'priorityIds',
            ].includes(key),
        )
      )
        throw new JsmError('INVALID');
      const expected = integer(rawExpected, 2147483646, 0);
      const service = new JsmCreationService({
        repository,
        gateway,
        now,
        id,
        authoriseConfiguration: async (ctx) => {
          await admin(ctx);
        },
      });
      await service.configure(
        ctx,
        {
          ...configured,
          installationId: ctx.installationId,
          tenantId: ctx.tenantId,
          formatVersion: 2,
          version: expected + 1,
        },
        expected,
        true,
      );
    },
    async admit(ctx: TenantContext, input: unknown, expected: unknown) {
      if (ctx.actor.kind !== 'atlassian-user') throw new JsmError('DENIED');
      const incidentId = uuid(input);
      const expectedVersion = integer(expected);
      const grantVersion = await admin(ctx);
      const sourceId = await activeIncident(ctx, incidentId);
      const service = new ControlledJsmCreateService({
        repository,
        gateway,
        now,
        id,
        authoriseCreate: async (scope, target) => {
          if ((await admin(scope)) !== grantVersion)
            throw new JsmError('DENIED');
          if ((await activeIncident(scope, target)) !== sourceId)
            throw new JsmError('DENIED');
          if (
            (await repository.configuration(scope))?.version !== expectedVersion
          )
            throw new JsmError('CONFLICT');
        },
      });
      const result = await service.prepare(ctx, incidentId, expectedVersion);
      if (result.state === 'linked') return null;
      if (result.state !== 'pending' || !result.intentId)
        throw new JsmError('NOT_READY');
      const intent = await repository.existingIntent(ctx, incidentId);
      const configuration = await repository.configuration(ctx);
      if (
        !intent ||
        intent.id !== result.intentId ||
        intent.state !== 'prepared' ||
        intent.attempts !== 0 ||
        configuration?.version !== intent.configuration.version
      )
        throw new JsmError('CONFLICT');
      return dispatch(ctx, intent, 'create', grantVersion, sourceId);
    },
    async admitReconciliation(
      ctx: TenantContext,
      input: unknown,
      expected: unknown,
    ) {
      const incidentId = uuid(input);
      const expectedVersion = integer(expected);
      const grantVersion = await admin(ctx);
      const sourceId = await activeIncident(ctx, incidentId);
      const intent = await uncertainIntent(ctx, incidentId);
      if (!intent || intent.version !== expectedVersion)
        throw new JsmError('CONFLICT');
      return dispatch(ctx, intent, 'reconcile', grantVersion, sourceId);
    },
    async process(job: ReturnType<typeof jsmDispatch>) {
      const ctx: TenantContext = {
        installationId: job.installationId,
        tenantId: job.tenantId,
        actor: { kind: 'atlassian-user', accountId: job.accountId },
      };
      const service = new ControlledJsmCreateService({
        repository,
        gateway,
        now,
        id,
        authoriseCreate: async (scope, incidentId) => {
          const age = Date.parse(utc(now())) - Date.parse(job.issuedAt);
          if (
            age < 0 ||
            age >= jobLifetimeMs ||
            (await admin(scope)) !== job.grantVersion
          )
            throw new JsmError('DENIED');
          if ((await activeIncident(scope, incidentId)) !== job.sourceId)
            throw new JsmError('DENIED');
          if (
            job.mode === 'create' &&
            (await repository.configuration(scope))?.version !==
              job.configurationVersion
          )
            throw new JsmError('CONFLICT');
        },
      });
      return service.processAdmitted(ctx, job.incidentId, job.intentId, {
        configurationVersion: job.configurationVersion,
        intentVersion: job.intentVersion,
        mode: job.mode,
        authority: {
          sourceId: job.sourceId,
          grantVersion: job.grantVersion,
          expiresAt: new Date(
            Date.parse(job.issuedAt) + jobLifetimeMs,
          ).toISOString(),
        },
      });
    },
  };
}
