import {
  projectSeverity,
  severities,
  descendingSeverities,
  type Severity,
  type SeverityProjection,
} from '../../../src/domain/incidents/classification';
import type { PublicIncident } from './incident-contract';
export function displayedSeverity(
  incident: PublicIncident,
): SeverityProjection {
  return incident.severity ?? projectSeverity(incident);
}
export function SeverityBadge({
  code,
  legend = false,
}: {
  code: Severity | null;
  legend?: boolean;
}) {
  if (code === null) return <span>Unavailable</span>;
  return (
    <span
      className={`severity-badge ${code === '5' ? 'danger' : code === '4' ? 'warning' : code === '1' ? 'info' : 'neutral'}`}
      style={
        legend
          ? { backgroundColor: severities[code].colour, color: '#000' }
          : undefined
      }
    >
      {severities[code].label}
    </span>
  );
}
export function IncidentSeverity({ incident }: { incident: PublicIncident }) {
  const value = displayedSeverity(incident);
  return (
    <dl className="incident-severity">
      <dt>Source severity</dt>
      <dd>
        <SeverityBadge code={value.source} />
      </dd>
      <dt>Effective severity</dt>
      <dd>
        {value.provenance === 'recorded' ? (
          <SeverityBadge code={value.effective} />
        ) : (
          'Not separately recorded'
        )}
      </dd>
    </dl>
  );
}
export function SeverityLegend() {
  return (
    <details>
      <summary>Severity legend</summary>
      <ul aria-label="Severity legend">
        {descendingSeverities.map((code) => (
          <li key={code}>
            <SeverityBadge code={code} legend /> ({code})
          </li>
        ))}
      </ul>
      <p>
        Severity, contractual SLA status and incident lifecycle are separate.
        Legacy incidents retain source severity where available; no effective
        classification is recalculated.
      </p>
    </details>
  );
}
