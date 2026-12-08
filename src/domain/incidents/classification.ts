/** Public metadata only. Codes are monitoring severity, never SLA targets or Jira IDs. */
export const severities = {
  '0': { label: 'Not classified', colour: '#97AAB3' },
  '1': { label: 'Information', colour: '#7499FF' },
  '2': { label: 'Warning', colour: '#FFC859' },
  '3': { label: 'Average', colour: '#FFA059' },
  '4': { label: 'High', colour: '#E97659' },
  '5': { label: 'Disaster', colour: '#E45959' },
} as const;
export type Severity = keyof typeof severities;
export const descendingSeverities: readonly Severity[] = [
  '5',
  '4',
  '3',
  '2',
  '1',
  '0',
];
export function severityCode(input: unknown): Severity | null {
  return typeof input === 'string' && Object.hasOwn(severities, input)
    ? (input as Severity)
    : null;
}
export interface IncidentClassification {
  readonly formatVersion: 1;
  readonly rule: 'source-identity-v1';
  readonly sourceSeverity: Severity;
  readonly effectiveSeverity: Severity;
}
export function classification(input: unknown): IncidentClassification {
  if (!input || typeof input !== 'object')
    throw new Error('INVALID_CLASSIFICATION');
  const v = input as Record<string, unknown>;
  const source = severityCode(v.sourceSeverity);
  if (
    v.formatVersion !== 1 ||
    v.rule !== 'source-identity-v1' ||
    source === null ||
    v.effectiveSeverity !== source
  )
    throw new Error('INVALID_CLASSIFICATION');
  return {
    formatVersion: 1,
    rule: 'source-identity-v1',
    sourceSeverity: source,
    effectiveSeverity: source,
  };
}
export function sourceClassification(input: unknown): IncidentClassification {
  return classification({
    formatVersion: 1,
    rule: 'source-identity-v1',
    sourceSeverity: input,
    effectiveSeverity: input,
  });
}
export interface SeverityProjection {
  readonly formatVersion: 1;
  readonly source: Severity | null;
  readonly effective: Severity | null;
  readonly provenance: 'recorded' | 'legacy-source' | 'unavailable';
}
export function projectSeverity(
  incident: {
    readonly classification?: IncidentClassification;
    readonly sla: {
      readonly kind: string;
      readonly snapshot?: { readonly severity: string };
    };
  },
  originalSource?: unknown,
): SeverityProjection {
  if (incident.classification !== undefined) {
    const value = classification(incident.classification);
    if (
      incident.sla.kind === 'selected' &&
      value.sourceSeverity !== incident.sla.snapshot?.severity
    )
      throw new Error('INVALID_CLASSIFICATION');
    return {
      formatVersion: 1,
      source: value.sourceSeverity,
      effective: value.effectiveSeverity,
      provenance: 'recorded',
    };
  }
  const source = severityCode(
    incident.sla.kind === 'selected'
      ? incident.sla.snapshot?.severity
      : originalSource,
  );
  return {
    formatVersion: 1,
    source,
    effective: null,
    provenance: source === null ? 'unavailable' : 'legacy-source',
  };
}
export function severityProjection(input: unknown): SeverityProjection {
  if (!input || typeof input !== 'object')
    throw new Error('INVALID_CLASSIFICATION');
  const v = input as Record<string, unknown>;
  if (
    v.formatVersion !== 1 ||
    (v.source !== null && severityCode(v.source) === null) ||
    (v.effective !== null && severityCode(v.effective) === null) ||
    !['recorded', 'legacy-source', 'unavailable'].includes(
      v.provenance as string,
    ) ||
    (v.provenance === 'recorded'
      ? v.source === null || v.source !== v.effective
      : v.effective !== null) ||
    (v.provenance === 'legacy-source' && v.source === null) ||
    (v.provenance === 'unavailable' && v.source !== null)
  )
    throw new Error('INVALID_CLASSIFICATION');
  return {
    formatVersion: 1,
    source: v.source as Severity | null,
    effective: v.effective as Severity | null,
    provenance: v.provenance as SeverityProjection['provenance'],
  };
}
export function slaTargetLabel(key: string): string {
  return (
    (
      {
        P1: 'Contract target A',
        P2: 'Contract target B',
        P3: 'Contract target C',
      } as Record<string, string>
    )[key] ?? 'Manual review'
  );
}

export function readSeverity(
  incident: Parameters<typeof projectSeverity>[0],
  input: unknown,
): SeverityProjection {
  const expected = projectSeverity(incident);
  if (input === undefined) return expected;
  const value = severityProjection(input);
  if (
    incident.classification !== undefined ||
    incident.sla.kind === 'selected'
  ) {
    if (JSON.stringify(value) !== JSON.stringify(expected))
      throw new Error('INVALID_CLASSIFICATION');
  } else if (value.provenance === 'recorded')
    throw new Error('INVALID_CLASSIFICATION');
  return value;
}
