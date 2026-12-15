// Synthetic pure-contract and jsdom presentation checks; not installed theme acceptance.
// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classification,
  sourceClassification,
  projectSeverity,
  readSeverity,
  severityCode,
  severityProjection,
  severities,
  descendingSeverities,
} from '../../src/domain/incidents/classification';
import { SeverityBadge } from '../../static/app/src/Severity';
afterEach(cleanup);
const luminance = (hex: string) => {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)!
    .map((x) => {
      const v = parseInt(x, 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
describe('six-level severity contract', () => {
  it.each(descendingSeverities)(
    'records source identity for %s with accessible text and black-on-fill legend contrast',
    (code) => {
      expect(sourceClassification(code)).toEqual({
        formatVersion: 1,
        rule: 'source-identity-v1',
        sourceSeverity: code,
        effectiveSeverity: code,
      });
      expect(
        (luminance(severities[code].colour) + 0.05) / 0.05,
      ).toBeGreaterThanOrEqual(4.5);
      for (const mode of ['light', 'dark']) {
        document.documentElement.dataset.colorMode = mode;
        const view = render(<SeverityBadge code={code} />);
        expect(
          screen
            .getByText(severities[code].label)
            .classList.contains('severity-badge'),
        ).toBe(true);
        view.unmount();
      }
    },
  );
  it('keeps missing/invalid severity distinct from Not classified', () => {
    for (const value of [
      undefined,
      null,
      0,
      5,
      '6',
      'P1',
      'High',
      '__proto__',
      '',
    ])
      expect(severityCode(value)).toBeNull();
    expect(severityCode('0')).toBe('0');
    render(<SeverityBadge code={null} />);
    expect(screen.getByText('Unavailable')).toBeTruthy();
  });
  it('rejects unapproved rules, escalation, malformed formats and source inconsistency', () => {
    for (const value of [
      null,
      {},
      { ...sourceClassification('4'), effectiveSeverity: '5' },
      { ...sourceClassification('4'), rule: 'escalate' },
      { ...sourceClassification('4'), formatVersion: 2 },
    ])
      expect(() => classification(value)).toThrow('INVALID_CLASSIFICATION');
    expect(() =>
      projectSeverity({
        classification: sourceClassification('4'),
        sla: { kind: 'selected', snapshot: { severity: '5' } },
      }),
    ).toThrow();
  });
  it('projects legacy original source without fabricating effective classification', () => {
    expect(
      projectSeverity({
        sla: { kind: 'selected', snapshot: { severity: '4' } },
      }),
    ).toEqual({
      formatVersion: 1,
      source: '4',
      effective: null,
      provenance: 'legacy-source',
    });
    expect(
      projectSeverity({ sla: { kind: 'manual_triage' } }, '0'),
    ).toMatchObject({
      source: '0',
      effective: null,
      provenance: 'legacy-source',
    });
    expect(projectSeverity({ sla: { kind: 'manual_triage' } })).toMatchObject({
      source: null,
      effective: null,
      provenance: 'unavailable',
    });
  });
  it('rejects spoofed or incomplete public projections', () => {
    for (const value of [
      null,
      {},
      {
        formatVersion: 1,
        source: 'P1',
        effective: null,
        provenance: 'legacy-source',
      },
      { formatVersion: 1, source: '4', effective: '5', provenance: 'recorded' },
      {
        formatVersion: 1,
        source: null,
        effective: null,
        provenance: 'legacy-source',
      },
      {
        formatVersion: 1,
        source: '4',
        effective: null,
        provenance: 'unavailable',
      },
    ])
      expect(() => severityProjection(value)).toThrow();
    const legacy = { sla: { kind: 'selected', snapshot: { severity: '4' } } };
    expect(readSeverity(legacy, undefined)).toEqual(projectSeverity(legacy));
    expect(readSeverity(legacy, projectSeverity(legacy))).toEqual(
      projectSeverity(legacy),
    );
    expect(() =>
      readSeverity(
        legacy,
        projectSeverity({
          sla: { kind: 'selected', snapshot: { severity: '5' } },
        }),
      ),
    ).toThrow();
    expect(() =>
      readSeverity(
        { sla: { kind: 'manual_triage' } },
        projectSeverity({
          classification: sourceClassification('4'),
          sla: { kind: 'manual_triage' },
        }),
      ),
    ).toThrow();
  });
});
