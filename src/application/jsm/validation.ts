import {
  classification,
  severities,
  type Severity,
} from '../../domain/incidents/classification';
import { integer, object, text, utc, uuid } from '../../domain/inventory/model';
import type { TenantContext } from '../ports/tenant-context';
import {
  JsmError,
  type JsmConfiguration,
  type JsmIncident,
  type JsmRequest,
} from './contracts';
export function bound(
  ctx: TenantContext,
  value: { installationId: string; tenantId: string },
): void {
  if (
    value.installationId !== ctx.installationId ||
    value.tenantId !== ctx.tenantId
  )
    throw new JsmError('DENIED');
}
export function identifier(input: unknown): string {
  if (typeof input !== 'string' || !/^[1-9][0-9]{0,19}$/.test(input))
    throw new JsmError('INVALID');
  return input;
}
export function configuration(
  ctx: TenantContext,
  input: unknown,
): JsmConfiguration {
  try {
    const v = object(input);
    const fields = object(v.fields);
    const priority = object(v.priorityIds);
    const field = (value: unknown) => {
      const id = text(value, 40);
      if (!/^customfield_[1-9][0-9]{0,19}$/.test(id))
        throw new JsmError('INVALID');
      return id;
    };
    if (
      v.formatVersion !== undefined &&
      v.formatVersion !== 1 &&
      v.formatVersion !== 2
    )
      throw new JsmError('INVALID');
    const mapping =
      v.formatVersion === 2
        ? {
            formatVersion: 2 as const,
            priorityIds: {
              '1': identifier(priority['1']),
              '2': identifier(priority['2']),
              '3': identifier(priority['3']),
              '4': identifier(priority['4']),
              '5': identifier(priority['5']),
            },
          }
        : {
            ...(v.formatVersion === 1 ? { formatVersion: 1 as const } : {}),
            priorityIds: {
              P1: identifier(priority.P1),
              P2: identifier(priority.P2),
              P3: identifier(priority.P3),
            },
          };
    if (
      Object.keys(priority).some(
        (key) => !Object.hasOwn(mapping.priorityIds, key),
      )
    )
      throw new JsmError('INVALID');
    const result: JsmConfiguration = {
      installationId: text(v.installationId, 255),
      tenantId: uuid(v.tenantId),
      version: integer(v.version),
      projectId: identifier(v.projectId),
      serviceDeskId: identifier(v.serviceDeskId),
      requestTypeId: identifier(v.requestTypeId),
      fields: {
        marker: field(fields.marker),
        deadline: field(fields.deadline),
        warning: field(fields.warning),
        policy: field(fields.policy),
      },
      ...mapping,
    };
    bound(ctx, result);
    if (new Set(Object.values(result.fields)).size !== 4)
      throw new JsmError('INVALID');
    return result;
  } catch (error) {
    if (error instanceof JsmError) throw error;
    throw new JsmError('INVALID');
  }
}
export function request(
  config: JsmConfiguration,
  incident: JsmIncident,
  marker: string,
): JsmRequest {
  try {
    if (!/^light-house-[0-9a-f-]{36}$/.test(marker))
      throw new JsmError('INVALID');
    uuid(incident.id);
    uuid(incident.policyVersionId);
    const warning = utc(incident.warningAt);
    const deadline = utc(incident.deadlineAt);
    if (warning >= deadline || !['P1', 'P2', 'P3'].includes(incident.priority))
      throw new JsmError('INVALID');
    const value =
      incident.classification === undefined
        ? null
        : classification(incident.classification);
    if (
      config.formatVersion === 2 &&
      (!value || value.effectiveSeverity === '0')
    )
      throw new JsmError('NOT_READY');
    const priorityId =
      config.formatVersion === 2
        ? config.priorityIds[value!.effectiveSeverity as Exclude<Severity, '0'>]
        : config.priorityIds[incident.priority];
    const detail =
      config.formatVersion === 2
        ? `${incident.description} Source severity: ${severities[value!.sourceSeverity].label}. Effective severity: ${severities[value!.effectiveSeverity].label} (source-identity-v1).`
        : incident.description;
    return {
      serviceDeskId: config.serviceDeskId,
      requestTypeId: config.requestTypeId,
      requestFieldValues: {
        summary: text(incident.summary, 200),
        description: text(detail, 4000),
        priority: { id: priorityId },
        [config.fields.marker]: marker,
        [config.fields.deadline]: deadline,
        [config.fields.warning]: warning,
        [config.fields.policy]: incident.policyVersionId,
      },
    };
  } catch {
    throw new JsmError('INVALID');
  }
}
