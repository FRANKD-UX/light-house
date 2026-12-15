// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { APPLICATION_METADATA } from '../../src/domain/value-objects/application-metadata';
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@forge/bridge', () => ({ invoke }));
import { App } from '../../static/app/src/App';
const valid = {
  application: { ...APPLICATION_METADATA },
  backend: 'available',
  integrations: 'not-configured',
  correlationId: '12345678-1234-4234-8234-123456789abc',
};
const invalidResponses: [string, unknown][] = [
  ['null', null],
  ['array', []],
  ['string', 'private response'],
  ['undefined', undefined],
  ['missing properties', {}],
  ...Object.keys(valid).map((key): [string, unknown] => [
    `missing ${key}`,
    Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key)),
  ]),
  ...Object.keys(APPLICATION_METADATA).map((key): [string, unknown] => [
    `invalid metadata ${key}`,
    { ...valid, application: { ...valid.application, [key]: 'private data' } },
  ]),
  ['null metadata', { ...valid, application: null }],
  ['array metadata', { ...valid, application: [] }],
  ['invalid backend', { ...valid, backend: 'unavailable' }],
  ['invalid integration', { ...valid, integrations: 'ready' }],
  ['invalid correlation', { ...valid, correlationId: 'private data' }],
  ['numeric correlation', { ...valid, correlationId: 42 }],
  [
    'invalid UUID version',
    { ...valid, correlationId: '12345678-1234-0234-8234-123456789abc' },
  ],
  [
    'invalid UUID variant',
    { ...valid, correlationId: '12345678-1234-4234-1234-123456789abc' },
  ],
];
function runCheck() {
  if (!screen.queryByRole('button', { name: 'Run health check' })) {
    openAdministration();
    fireEvent.click(screen.getByText('Diagnostics and runtime health'));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Run health check' }));
}
function openAdministration() {
  fireEvent.click(screen.getByRole('button', { name: 'Administration' }));
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('monitoring webhook setup (mock Forge Bridge)', () => {
  const url =
    'https://11111111-1111-4111-8111-111111111111.webtrigger.atlassian.app/public/example_a';

  it('shows an administrator a copyable URL without sending a tenant or installation ID', async () => {
    invoke
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ready: false,
          development: false,
          canBootstrap: true,
          tenants: [],
        },
      })
      .mockResolvedValueOnce({ ok: true, value: { url } });
    render(<App />);
    openAdministration();
    expect(
      screen.queryByRole('button', { name: 'Get monitoring webhook URL' }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'Load tenants and schema status' }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Get monitoring webhook URL' }),
    );
    const input = await screen.findByRole<HTMLInputElement>('textbox', {
      name: 'Monitoring webhook URL',
    });
    expect(input.value).toBe(url);
    expect(input.readOnly).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith('inventory', {
      action: 'provisionMonitoringWebhook',
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Copy monitoring webhook URL' }),
    );
    await screen.findByText(
      'Copy the selected monitoring webhook URL manually.',
    );
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(url.length);
  });

  it('does not show the control to a non-administrator', async () => {
    invoke.mockResolvedValueOnce({
      ok: true,
      value: {
        ready: true,
        development: false,
        canBootstrap: false,
        tenants: [],
      },
    });
    render(<App />);
    openAdministration();
    fireEvent.click(
      screen.getByRole('button', { name: 'Load tenants and schema status' }),
    );
    await screen.findByText(/No authorised ISP memberships/);
    expect(
      screen.queryByRole('button', { name: 'Get monitoring webhook URL' }),
    ).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe('Light House diagnostics (mock Forge Bridge, not installed-runtime evidence)', () => {
  it('waits for a manual check, validates actual metadata and prevents overlapping requests', async () => {
    let resolve!: (value: unknown) => void;
    invoke.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    render(<App />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Operations overview',
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByText('Health check not run.')).toBeTruthy();
    runCheck();
    runCheck();
    expect(
      screen.getByRole('status', { name: 'Foundation health' }).textContent,
    ).toContain('Checking');
    expect(
      (
        screen.getByRole('button', {
          name: 'Run health check',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve({
        ...valid,
        secret: 'must-not-display',
        application: { ...valid.application, accountId: 'must-not-display' },
      });
    });
    expect(
      screen.getByRole('status', { name: 'Foundation health' }).textContent,
    ).toContain('Health check passed');
    expect(screen.getByText('Resolved')).toBeTruthy();
    expect(screen.getByText('available')).toBeTruthy();
    expect(screen.getByText('Valid')).toBeTruthy();
    expect(screen.getByText('not-configured')).toBeTruthy();
    expect(
      screen.getByText(`${valid.correlationId} (valid UUIDv4)`),
    ).toBeTruthy();
    expect(
      screen.getByText(/Light House \/ light-house \/ 0.1.0/),
    ).toBeTruthy();
    expect(
      screen.getByRole('heading', { name: 'Administration' }),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('must-not-display');
    expect(invoke).toHaveBeenCalledWith('getStatus');
  });
  it.each(invalidResponses)(
    'fails closed for %s and allows a successful manual retry',
    async (_, response) => {
      invoke.mockResolvedValueOnce(response).mockResolvedValueOnce(valid);
      render(<App />);
      runCheck();
      await screen.findByText(/Health check failed: invalid/);
      expect(screen.queryByText('available')).toBeNull();
      expect(screen.queryByText('Valid')).toBeNull();
      expect(screen.queryByText('not-configured')).toBeNull();
      expect(document.body.textContent).not.toContain('private data');
      expect(screen.getByText('Not verified')).toBeTruthy();
      expect(screen.getByText('Resolved')).toBeTruthy();
      runCheck();
      await screen.findByText(/Health check passed/);
      expect(invoke).toHaveBeenCalledTimes(2);
    },
  );
  it('sanitises rejected invocations, clears previous success and permits retry', async () => {
    invoke
      .mockResolvedValueOnce(valid)
      .mockRejectedValueOnce(new Error('secret raw backend error'))
      .mockResolvedValueOnce(valid);
    render(<App />);
    runCheck();
    await screen.findByText(/Health check passed/);
    runCheck();
    await screen.findByText(/Forge Bridge invocation rejected/);
    expect(screen.getByText('Rejected')).toBeTruthy();
    expect(document.body.textContent).not.toContain('secret');
    expect(document.body.textContent).not.toContain(valid.correlationId);
    runCheck();
    await screen.findByText(/Health check passed/);
  });
  it('handles synchronous bridge failure without leaking details', async () => {
    invoke.mockImplementation(() => {
      throw new Error('private');
    });
    render(<App />);
    runCheck();
    await screen.findByText(/Forge Bridge invocation rejected/);
    expect(document.body.textContent).not.toContain('private');
  });
  it('identifies a reported timeout without exposing the exception', async () => {
    invoke.mockRejectedValueOnce(
      new Error('request timed out: private payload'),
    );
    render(<App />);
    runCheck();
    await screen.findByText(/reported timeout/);
    expect(document.body.textContent).toContain(
      'Backend completion is unverified',
    );
    expect(document.body.textContent).not.toContain('private payload');
  });
  it.each(['resolve', 'reject'])(
    'ignores %s after unmount',
    async (outcome) => {
      let resolve!: (value: unknown) => void;
      let reject!: (error: Error) => void;
      invoke.mockReturnValue(
        new Promise((done, fail) => {
          resolve = done;
          reject = fail;
        }),
      );
      const app = render(<App />);
      runCheck();
      app.unmount();
      await act(async () => {
        if (outcome === 'resolve') resolve(valid);
        else reject(new Error('offline'));
      });
      expect(screen.queryByRole('main')).toBeNull();
    },
  );
});
