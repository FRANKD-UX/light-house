import { getAppContext } from '@forge/api';
import sql from '@forge/sql';
import { Queue } from '@forge/events';
import { randomUUID } from 'node:crypto';
import { InventoryService } from '../../application/inventory/service';
import { IncidentService } from '../../application/incidents/service';
import { OrchestrationService } from '../../application/orchestration/service';
import { JsmError } from '../../application/jsm/contracts';
import type { TenantContext } from '../../application/ports/tenant-context';
import { projectSeverity } from '../../domain/incidents/classification';
import { IncidentError, type Incident } from '../../domain/incidents/model';
import { parseIncidentPolicy } from '../../domain/incidents/sla';
import {
  InventoryError,
  integer,
  object,
  text,
  uuid,
} from '../../domain/inventory/model';
import { SqlAccessRepository } from '../../infrastructure/sql/access-repository';
import { SqlInventoryRepository } from '../../infrastructure/sql/inventory-repository';
import {
  SqlIncidentInventory,
  SqlIncidentRepository,
} from '../../infrastructure/sql/incident-repository';
import { SqlOperationsRepository } from '../../infrastructure/sql/operations-repository';
import { migrateIncidents } from '../../infrastructure/sql/incident-migrations';
import { migrateJsm } from '../../infrastructure/sql/jsm-migrations';
import { migrateOperations } from '../../infrastructure/sql/operations-migrations';
import { forgeSql } from '../../infrastructure/sql/driver';
import { createStructuredLogger } from '../../infrastructure/observability/structured-logger';
import { isJiraAdmin } from '../inventory/boundary';
import {
  supportedInstallationEnvironment,
  type InstallationEnvironment,
} from '../../domain/inventory/environment';
import { jsmEnabled, releaseJsm, jsmDispatch } from './jsm-admission';

const publicIncident = (incident: Incident) => ({
  ...(incident.classification === undefined
    ? {}
    : { classification: incident.classification }),
  severity: incident.severity ?? projectSeverity(incident),
  id: incident.id,
  tenantId: incident.tenantId,
  sourceId: incident.sourceId,
  problemEventId: incident.problemEventId,
  correlationId: incident.correlationId,
  createdAt: incident.createdAt,
  occurredAt: incident.occurredAt,
  impact: incident.impact,
  sla: incident.sla,
  state: incident.state,
  version: incident.version,
});
function runtimeScope() {
  const runtime = getAppContext();
  if (!supportedInstallationEnvironment(runtime.environmentType))
    throw new InventoryError('DENIED');
  return {
    installationId: text(runtime.installationAri.toString(), 255),
    environment: runtime.environmentType,
  };
}
const now = () => new Date().toISOString();
function inventory(
  installationId: string,
  environment: InstallationEnvironment,
  context: unknown,
) {
  return new InventoryService(
    {
      inventory: new SqlInventoryRepository(forgeSql),
      access: new SqlAccessRepository(forgeSql, randomUUID, now),
      id: randomUUID,
      now,
      isJiraAdmin,
      migrate: async () => {
        throw new InventoryError('DENIED');
      },
    },
    {
      installationId,
      environment,
      accountId: text(object(context).accountId, 128),
    },
  );
}
/** Assembly without a Jira write gateway. Durable enrichment pipelines return jira_write_disabled. */
function services(
  environment: InstallationEnvironment,
  authoriseConfiguration: (ctx: TenantContext) => Promise<void>,
) {
  const repository = new SqlIncidentRepository(forgeSql, environment);
  const incident = new IncidentService({
    repository,
    inventory: new SqlIncidentInventory(repository),
    now,
    id: randomUUID,
  });
  return {
    repository,
    incident,
    pipeline: new OrchestrationService({
      ready: (ctx) => repository.ready(ctx.installationId),
      inbox: (ctx, id) => repository.inbox(ctx, id),
      candidates: (ctx, after) => repository.readyInbox(ctx, after),
      enrich: (ctx, inboxId) => incident.process(ctx, { inboxId }),
      authoriseRecovery: authoriseConfiguration,
    }),
  };
}
async function jsmReady(
  installationId: string,
  environment: InstallationEnvironment,
): Promise<boolean> {
  try {
    const rows = await forgeSql.rows<{ ready: number; schema_version: number }>(
      'SELECT j.ready, j.schema_version FROM jsm_schema_state j JOIN installation_metadata i ON i.installation_id = j.installation_id WHERE j.installation_id = ? AND i.environment = ? AND i.readiness = ? AND i.schema_version = 1',
      [installationId, environment, 'ready'],
    );
    return rows[0]?.ready === 1 && rows[0].schema_version === 4;
  } catch {
    return false;
  }
}
export function createIncidentHandlers() {
  return {
    async request(context: unknown, input: unknown) {
      const correlationId = randomUUID();
      const logger = createStructuredLogger(console);
      try {
        const { installationId, environment } = runtimeScope();
        const data = object(input);
        if (
          Object.keys(data).some(
            (key) =>
              ![
                'action',
                'tenantId',
                'after',
                'inboxId',
                'policy',
                'expected',
                'configuration',
                'incidentId',
              ].includes(key),
          )
        )
          throw new InventoryError('INVALID');
        const action = text(data.action, 32);
        const userInventory = inventory(installationId, environment, context);
        const ctx = await userInventory.context(
          data.tenantId,
          action === 'overview' ? 'read' : 'configure',
        );
        const current = services(environment, async (bound) => {
          if (
            bound.installationId !== installationId ||
            bound.tenantId !== ctx.tenantId
          )
            throw new InventoryError('DENIED');
          await userInventory.context(ctx.tenantId, 'configure');
          await userInventory.admin();
        });
        let value: unknown;
        if (action === 'migrate') {
          await userInventory.admin();
          await new Queue({ key: 'light-house-incident-schema' }).push({
            body: { installationId },
            concurrency: { key: 'light-house-incident-schema-v3', limit: 1 },
          });
          value = { queued: true };
        } else {
          // No resolver performs an outbound create. Dedicated actions need explicit opt-in.
          if (
            action === 'createJsm' ||
            action === 'configureJsm' ||
            ((action === 'saveJsmSetup' ||
              action === 'loadJsmSetup' ||
              action === 'queueJsmCreate' ||
              action === 'loadJsmReconciliation' ||
              action === 'queueJsmReconciliation') &&
              !jsmEnabled())
          )
            throw new InventoryError('DENIED');
          if (!(await current.repository.ready(installationId)))
            throw new IncidentError('NOT_READY');
          switch (action) {
            case 'overview': {
              const rows = await current.repository.list(
                ctx,
                data.after === undefined || data.after === ''
                  ? ''
                  : uuid(data.after),
              );
              const page = rows.slice(0, 20);
              const severities = await current.repository.severities(ctx, page);
              const operationRepository = new SqlOperationsRepository(
                forgeSql,
                now,
                environment,
              );
              const operationsReady =
                await operationRepository.ready(installationId);
              const operationRows = operationsReady
                ? await operationRepository.list(
                    ctx,
                    data.after === undefined || data.after === ''
                      ? ''
                      : uuid(data.after),
                  )
                : [];
              const pageIds = new Set(page.map((row) => row.id));
              const operations = operationRows
                .filter((row) => pageIds.has(row.incident.id))
                .map((row) => ({
                  incidentId: row.incident.id,
                  state: row.incident.state,
                  version: row.incident.version,
                  ownerTeamId: row.incident.ownerTeamId,
                  ownerAssigneeId: row.incident.ownerAssigneeId,
                  nocTeamId: row.nocTeamId,
                  pendingMaterialisation: row.pending !== null,
                  pendingHandoff: row.incident.pendingHandoff !== null,
                  pendingReturn: row.incident.pendingReturn !== null,
                  resolvedAt: row.incident.resolvedAt,
                }));
              const links =
                page.length && (await jsmReady(installationId, environment))
                  ? (
                      await forgeSql.rows<{
                        incidentId: string;
                        state: string;
                        issue_id: string | null;
                        issue_key: string | null;
                      }>(
                        `SELECT incident_id AS incidentId, state, issue_id, issue_key FROM jsm_intents WHERE installation_id = ? AND tenant_id = ? AND incident_id IN (${page.map(() => '?').join(', ')})`,
                        [
                          installationId,
                          ctx.tenantId,
                          ...page.map((row) => row.id),
                        ],
                      )
                    )
                      .filter(
                        (row) =>
                          row.state === 'linked' &&
                          typeof row.issue_id === 'string' &&
                          /^[1-9][0-9]{0,19}$/.test(row.issue_id) &&
                          typeof row.issue_key === 'string' &&
                          /^[A-Z][A-Z0-9_]{0,29}-[1-9][0-9]{0,19}$/.test(
                            row.issue_key,
                          ),
                      )
                      .map((row) => ({
                        incidentId: row.incidentId,
                        linked: true as const,
                      }))
                  : [];
              value = {
                incidents: page.map((incident) =>
                  publicIncident({
                    ...incident,
                    severity: severities.get(incident.id)!,
                  }),
                ),
                next: rows.length > 20 ? rows[19]!.id : null,
                policies: await current.repository.policies(ctx),
                jsmLinks: links,
                operations,
                operationsReady,
                ...(ctx.actor.kind === 'atlassian-user' && jsmEnabled()
                  ? { jsmSetupAvailable: true }
                  : {}),
              };
              break;
            }
            case 'process': {
              const result = await current.incident.process(ctx, {
                inboxId: data.inboxId,
              });
              value =
                result.kind === 'incident'
                  ? { ...result, incident: publicIncident(result.incident) }
                  : result;
              break;
            }
            case 'recover':
              value = await current.pipeline.recover(ctx, {
                after: data.after,
              });
              break;
            case 'saveJsmSetup':
            case 'loadJsmSetup':
            case 'loadJsmReconciliation':
            case 'queueJsmReconciliation':
            case 'queueJsmCreate': {
              const allowed = [
                'action',
                'tenantId',
                ...(action === 'saveJsmSetup'
                  ? ['configuration', 'expected']
                  : action === 'queueJsmCreate' ||
                      action === 'queueJsmReconciliation'
                    ? ['incidentId', 'expected']
                    : action === 'loadJsmReconciliation'
                      ? ['incidentId']
                      : []),
              ];
              if (Object.keys(data).some((key) => !allowed.includes(key)))
                throw new InventoryError('INVALID');
              await userInventory.admin();
              const jsm = releaseJsm(forgeSql, environment, now, randomUUID);
              if (action === 'loadJsmSetup') {
                value = await jsm.settings(ctx);
              } else if (action === 'loadJsmReconciliation') {
                value = await jsm.reconciliation(ctx, data.incidentId);
              } else if (action === 'saveJsmSetup') {
                await jsm.configure(ctx, data.configuration, data.expected);
                value = { saved: true };
              } else {
                const job =
                  action === 'queueJsmCreate'
                    ? await jsm.admit(ctx, data.incidentId, data.expected)
                    : await jsm.admitReconciliation(
                        ctx,
                        data.incidentId,
                        data.expected,
                      );
                if (job) {
                  await new Queue({ key: 'light-house-monitoring' }).push({
                    body: job,
                    concurrency: {
                      key: `light-house-jsm-${job.tenantId}-${job.incidentId}`,
                      limit: 1,
                    },
                  });
                }
                value = { queued: Boolean(job) };
              }
              break;
            }
            case 'publishPolicy': {
              // Publication identity is generated at the trusted boundary, preventing
              // a caller from reusing a UUID across independent tier timelines.
              const policy = parseIncidentPolicy(ctx.tenantId, {
                ...object(data.policy),
                id: randomUUID(),
              });
              if (
                !(await current.repository.publishPolicy(
                  ctx,
                  policy,
                  integer(data.expected, 1000, 0),
                ))
              )
                throw new IncidentError('CONFLICT');
              value = { saved: true };
              break;
            }
            default:
              throw new InventoryError('INVALID');
          }
        }
        logger.info({
          event: 'incident.control',
          correlationId,
          outcome: 'success',
        });
        return { ok: true, value, correlationId };
      } catch (error) {
        logger.error({
          event: 'processing.failed',
          correlationId,
          outcome: 'failure',
        });
        return {
          ok: false,
          code:
            error instanceof InventoryError ||
            error instanceof IncidentError ||
            error instanceof JsmError
              ? error.code
              : 'UNAVAILABLE',
          correlationId,
        };
      }
    },
    /** Called after mapped monitoring work, including a redelivery after a partial downstream failure. */
    async processReady(ctx: TenantContext, inboxId: string): Promise<void> {
      const { installationId, environment } = runtimeScope();
      if (ctx.installationId !== installationId)
        throw new InventoryError('DENIED');
      const current = services(environment, async () => {
        throw new InventoryError('DENIED');
      });
      const result = await current.pipeline.process(ctx, inboxId);
      if (
        result.status === 'incident_schema_not_ready' ||
        result.status === 'receipt_not_ready'
      )
        return;
      createStructuredLogger(console).info({
        event: 'incident.worker',
        correlationId: randomUUID(),
        outcome: 'success',
      });
    },
    async processJsm(input: unknown): Promise<void> {
      if (!jsmEnabled()) return;
      const { installationId, environment } = runtimeScope();
      const job = jsmDispatch(input, installationId, environment);
      await releaseJsm(forgeSql, environment, now, randomUUID).process(job);
    },
    async migrate(event: unknown): Promise<void> {
      const correlationId = randomUUID();
      try {
        const { installationId, environment } = runtimeScope();
        const data = object(event),
          body = object(data.body);
        if (
          Object.keys(body).length !== 1 ||
          body.installationId !== installationId
        )
          throw new InventoryError('DENIED');
        if (
          data.retryContext &&
          integer(object(data.retryContext).retryCount, 100, 0) >= 3
        )
          return;
        await migrateIncidents(
          forgeSql,
          (statement) => sql.executeDDL(statement),
          installationId,
          now,
          environment,
        );
        await migrateJsm(
          forgeSql,
          (statement) => sql.executeDDL(statement),
          installationId,
          now,
          environment,
        );
        await migrateOperations(
          forgeSql,
          (statement) => sql.executeDDL(statement),
          installationId,
          now,
          environment,
        );
        createStructuredLogger(console).info({
          event: 'incident.worker',
          correlationId,
          outcome: 'success',
        });
      } catch {
        createStructuredLogger(console).error({
          event: 'processing.failed',
          correlationId,
          outcome: 'failure',
        });
        throw new Error('INCIDENT_MIGRATION_UNAVAILABLE');
      }
    },
  };
}
const handlers = createIncidentHandlers();
export const incidentRequest = handlers.request;
export const enrichMonitoringReceipt = handlers.processReady;
export const processJsmAdmission = handlers.processJsm;
export const incidentMigrate = handlers.migrate;
