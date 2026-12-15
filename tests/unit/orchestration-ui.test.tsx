// @vitest-environment jsdom
// Mocked Bridge/rendered local UI only; no Atlassian browser or native acceptance.
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { invoke } from '@forge/bridge';
import { Incidents } from '../../static/app/src/Incidents';
import { incidentRecovery } from '../../static/app/src/incident-contract';
vi.mock('@forge/bridge', () => ({ invoke: vi.fn() }));
const tenantId = randomUUID(),
  correlationId = randomUUID();
const response = (value: unknown) => ({ ok: true, value, correlationId });
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
async function admin(role: 'admin' | 'viewer' = 'admin') {
  vi.mocked(invoke).mockResolvedValueOnce(
    response({ tenants: [{ tenantId, name: 'Synthetic ISP', role }] }),
  );
  render(<Incidents />);
  fireEvent.click(
    screen.getByRole('button', { name: 'Load incident tenants' }),
  );
  await screen.findByRole('option', { name: `Synthetic ISP (${role})` });
  fireEvent.change(screen.getByLabelText('Incident tenant'), {
    target: { value: tenantId },
  });
}
it('renders each recovery outcome, clears stale results on failed requests and hides controls for viewers', async () => {
  await admin();
  const id = randomUUID();
  vi.mocked(invoke).mockResolvedValueOnce(
    response({
      examined: 1,
      next: null,
      results: [{ inboxId: id, status: 'failed', code: 'UNAVAILABLE' }],
    }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Scan up to 20 ready receipts' }),
  );
  await screen.findByText(`Receipt ${id}: failed (UNAVAILABLE).`);
  expect(invoke).toHaveBeenLastCalledWith('incidents', {
    action: 'recover',
    tenantId,
    after: '',
  });
  vi.mocked(invoke).mockRejectedValueOnce(new Error('private-network-error'));
  fireEvent.click(
    screen.getByRole('button', { name: 'Scan up to 20 ready receipts' }),
  );
  await waitFor(() =>
    expect(screen.queryByLabelText('Receipt recovery outcomes')).toBeNull(),
  );
  expect(screen.queryByText(/private-network-error/)).toBeNull();
  cleanup();
  vi.resetAllMocks();
  await admin('viewer');
  expect(
    screen.queryByRole('button', { name: 'Scan up to 20 ready receipts' }),
  ).toBeNull();
});
it('advances only an explicitly returned recovery cursor and distinguishes empty success from malformed output', async () => {
  await admin();
  const ids = Array.from({ length: 20 }, () => randomUUID()).sort();
  vi.mocked(invoke).mockResolvedValueOnce(
    response({
      examined: 20,
      next: ids[19],
      results: ids.map((inboxId) => ({
        inboxId,
        status: 'awaiting_problem',
        incidentId: null,
      })),
    }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Scan up to 20 ready receipts' }),
  );
  await screen.findByText(/Recovery examined 20 ready receipts/);
  vi.mocked(invoke).mockResolvedValueOnce(
    response({ examined: 0, next: null, results: [] }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Next recovery page' }));
  await screen.findByText(/Recovery examined 0 ready receipts/);
  expect(invoke).toHaveBeenLastCalledWith('incidents', {
    action: 'recover',
    tenantId,
    after: ids[19],
  });
  vi.mocked(invoke).mockResolvedValueOnce(
    response({
      examined: 1,
      next: null,
      results: [{ inboxId: randomUUID(), status: 'pending', incidentId: null }],
    }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Scan up to 20 ready receipts' }),
  );
  await screen.findByText(
    'Incident response contract failed. No result accepted.',
  );
  expect(screen.queryByLabelText('Receipt recovery outcomes')).toBeNull();
});
it('shows jira_write_disabled status in recovery results', async () => {
  await admin();
  const id = randomUUID();
  const incidentId = randomUUID();
  vi.mocked(invoke).mockResolvedValueOnce(
    response({
      examined: 1,
      next: null,
      results: [{ inboxId: id, status: 'jira_write_disabled', incidentId }],
    }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Scan up to 20 ready receipts' }),
  );
  await screen.findByText(
    `Receipt ${id}: jira_write_disabled; incident ${incidentId}.`,
  );
  expect(invoke).toHaveBeenLastCalledWith('incidents', {
    action: 'recover',
    tenantId,
    after: '',
  });
});

it('renders jsm_schema_not_ready recovery result with incident ID', async () => {
  await admin();
  const id = randomUUID();
  const incidentId = randomUUID();
  vi.mocked(invoke).mockResolvedValueOnce(
    response({
      examined: 1,
      next: null,
      results: [{ inboxId: id, status: 'jsm_schema_not_ready', incidentId }],
    }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Scan up to 20 ready receipts' }),
  );
  await screen.findByText(
    `Receipt ${id}: jsm_schema_not_ready; incident ${incidentId}.`,
  );
  expect(invoke).toHaveBeenLastCalledWith('incidents', {
    action: 'recover',
    tenantId,
    after: '',
  });
});
it('projects a bounded fixed response and rejects mismatched counts, cursors, IDs and arbitrary categories', () => {
  const id = randomUUID(),
    incidentId = randomUUID();
  expect(
    incidentRecovery({
      examined: 1,
      next: null,
      results: [
        {
          inboxId: id,
          status: 'manual_triage',
          incidentId,
          private: 'discard',
        },
      ],
    }),
  ).toEqual({
    examined: 1,
    next: null,
    results: [{ inboxId: id, status: 'manual_triage', incidentId, code: null }],
  });
  // jira_write_disabled is a valid status in recovery
  expect(
    incidentRecovery({
      examined: 1,
      next: null,
      results: [{ inboxId: id, status: 'jira_write_disabled', incidentId }],
    }),
  ).toEqual({
    examined: 1,
    next: null,
    results: [
      { inboxId: id, status: 'jira_write_disabled', incidentId, code: null },
    ],
  });
  const row = { inboxId: id, status: 'awaiting_problem', incidentId: null };
  // jsm_schema_not_ready decoding: requires incidentId, preserves it through round-trip
  expect(
    incidentRecovery({
      examined: 1,
      next: null,
      results: [{ inboxId: id, status: 'jsm_schema_not_ready', incidentId }],
    }),
  ).toEqual({
    examined: 1,
    next: null,
    results: [
      { inboxId: id, status: 'jsm_schema_not_ready', incidentId, code: null },
    ],
  });
  // jsm_schema_not_ready without incidentId is rejected
  expect(() =>
    incidentRecovery({
      examined: 1,
      next: null,
      results: [
        { inboxId: id, status: 'jsm_schema_not_ready', incidentId: null },
      ],
    }),
  ).toThrow();
  for (const value of [
    null,
    { examined: 0, next: null, results: [row] },
    { examined: 1, next: id, results: [row] },
    { examined: 1, next: null, results: [{ ...row, status: 'private-code' }] },
    {
      examined: 1,
      next: null,
      results: [{ ...row, status: 'failed', code: 'private-error' }],
    },
    { examined: 2, next: null, results: [row, row] },
    { examined: 21, next: null, results: Array(21).fill(row) },
  ])
    expect(() => incidentRecovery(value)).toThrow();
});
it('shows Jira disabled notice for admin tenants', async () => {
  await admin();
  expect(
    screen.getByText(/Jira write operations are disabled in this build/),
  ).toBeTruthy();
  // No JSM configuration form visible
  expect(screen.queryByText(/Configure Jira Service Management/)).toBeNull();
  // No save JSM config button
  expect(
    screen.queryByRole('button', { name: 'Save JSM configuration' }),
  ).toBeNull();
});

it('dashboard refresh after recovery reloads same persisted incident with no mutation invocations', async () => {
  await admin();
  const incidentId = randomUUID();
  const inboxId = randomUUID();
  // Step 1: Run recovery showing jira_write_disabled result.
  vi.mocked(invoke).mockResolvedValueOnce(
    response({
      examined: 1,
      next: null,
      results: [{ inboxId, status: 'jira_write_disabled', incidentId }],
    }),
  );
  fireEvent.click(
    screen.getByRole('button', { name: 'Scan up to 20 ready receipts' }),
  );
  await screen.findByText(
    `Receipt ${inboxId}: jira_write_disabled; incident ${incidentId}.`,
  );
  // Step 2: Refresh dashboard — load overview, same incident appears.
  vi.mocked(invoke).mockResolvedValueOnce(
    response({
      incidents: [
        {
          id: incidentId,
          tenantId,
          sourceId: randomUUID(),
          problemEventId: '100',
          correlationId: randomUUID(),
          createdAt: '2026-11-27T00:00:00.000Z',
          occurredAt: '2026-11-27T00:00:00.000Z',
          state: 'new',
          version: 1,
          impact: {
            confidence: 'known',
            reason: 'COMPLETE',
            siteId: randomUUID(),
            uplinkId: randomUUID(),
            carrierId: randomUUID(),
            affectedServiceIds: [],
            affectedCustomerIds: [],
            potentiallyAffectedCustomerIds: [],
            potentiallyAffectedServiceIds: [],
            protectedServiceIds: [],
            uncertainServiceIds: [],
            tierIds: [randomUUID()],
          },
          sla: {
            kind: 'selected',
            snapshot: {
              policyId: randomUUID(),
              policyVersion: 1,
              tierId: randomUUID(),
              consideredTierIds: [randomUUID()],
              priority: 'P1',
              severity: '4',
              confidence: 'known',
              reason: 'STRICTEST_AFFECTED_TIER',
              clock: 'elapsed-utc',
              startedAt: '2026-11-27T00:00:00.000Z',
              durationSeconds: 3600,
              warningSeconds: 1800,
              warningAt: '2026-11-27T00:30:00.000Z',
              deadlineAt: '2026-11-27T01:00:00.000Z',
            },
          },
        },
      ],
      policies: [],
      next: null,
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Load incidents' }));
  const incidentButton = await screen.findByRole('button', {
    name: /Monitoring alert ·/,
  });
  expect(incidentButton.id).toBe(`incident-select-${incidentId}`);
  expect(screen.getByText(/Incidents loaded/)).toBeTruthy();
  // Disabled notice still visible.
  expect(
    screen.getByText(/Jira write operations are disabled in this build/),
  ).toBeTruthy();
  // No mutation invocations were sent during dashboard refresh.
  const mutationCalls = vi.mocked(invoke).mock.calls.filter(([, payload]) => {
    const p = payload as Record<string, unknown>;
    return (
      p.action === 'createJsm' ||
      p.action === 'configureJsm' ||
      p.action === 'migrate'
    );
  });
  expect(mutationCalls).toHaveLength(0);
});
