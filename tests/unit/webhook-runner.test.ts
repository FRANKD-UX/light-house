// No HTTP/network execution: injected synthetic Fetch responses only.
import { expect, it, vi } from 'vitest';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const runner = await import(
  /* @vite-ignore */ pathToFileURL(resolve('scripts/webhook-acceptance.mjs'))
    .href
);
const env = {
  LH_ACCEPTANCE_APPROVAL: 'approved-development-synthetic-session',
  LH_WEBTRIGGER_URL:
    'https://00000000-0000-4000-8000-000000000001.webtrigger.atlassian.app/public/synthetic',
  LH_SOURCE_KEY_ID: '00000000-0000-4000-8000-000000000002',
  LH_SOURCE_SECRET: 'a'.repeat(43),
};
it('requires approved private configuration and refuses redirects, credentials, query strings and arbitrary hosts', () => {
  expect(runner.config(env)).toMatchObject({ keyId: env.LH_SOURCE_KEY_ID });
  for (const override of [
    { LH_ACCEPTANCE_APPROVAL: '' },
    { LH_WEBTRIGGER_URL: 'https://example.invalid/' },
    { LH_WEBTRIGGER_URL: env.LH_WEBTRIGGER_URL + '?secret=bad' },
    { LH_SOURCE_SECRET: 'short' },
    { LH_REVOKED_KEY_ID: env.LH_SOURCE_KEY_ID },
  ])
    expect(() => runner.config({ ...env, ...override })).toThrow();
});
it('runs bounded auth/validation/duplicate checks while preserving timestamps and evidence gaps', async () => {
  const statuses = [401, 401, 400, 400, 400, 401, 202, 202, 202, 202, 409];
  let i = 0;
  const fetcher = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          outcome:
            statuses[i] === 202
              ? 'accepted'
              : statuses[i] === 409
                ? 'conflict'
                : statuses[i] === 400
                  ? 'invalid'
                  : 'unauthorised',
        }),
        { status: statuses[i++]! },
      ),
  );
  const settings = runner.config({
    ...env,
    LH_REVOKED_KEY_ID: env.LH_SOURCE_KEY_ID,
    LH_REVOKED_SECRET: 'b'.repeat(43),
  });
  const result = await runner.runAcceptance(settings, fetcher);
  expect(result).toMatchObject({
    requests: 11,
    stopped: false,
    processing: null,
  });
  expect(result.records.every((r: { passed: boolean }) => r.passed)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(env.LH_SOURCE_SECRET);
  expect(JSON.stringify(result)).not.toContain(env.LH_WEBTRIGGER_URL);
  expect(result.records[0].serverCorrelationId).toBeNull();
  expect(result.records[0].initiatedAt).toMatch(/Z$/);
  expect(fetcher.mock.calls).toHaveLength(11);
});
it('stops on unexpected status, rejects arbitrary/oversized bodies and never copies request failures into reports', async () => {
  for (const response of [
    new Response('private payload', { status: 500 }),
    new Response('x'.repeat(2000), { status: 401 }),
    new Response(null, { status: 401 }),
  ]) {
    const fetcher = vi.fn(async () => response);
    const result = await runner.runAcceptance(runner.config(env), fetcher);
    expect(result.stopped).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('private payload');
  }
  const result = await runner.runAcceptance(runner.config(env), async () => {
    throw new Error('secret endpoint');
  });
  expect(result.records[0].error).toBe('HTTP_REQUEST_FAILED');
  expect(JSON.stringify(result)).not.toContain('secret endpoint');
});

const normalResponses = [
  [401, 'unauthorised'],
  [401, 'unauthorised'],
  [400, 'invalid'],
  [400, 'invalid'],
  [400, 'invalid'],
  [202, 'accepted'],
  [202, 'accepted'],
  [202, 'accepted'],
  [202, 'accepted'],
  [409, 'conflict'],
] as const;

function syntheticResponse(status: number, outcome: string) {
  return new Response(JSON.stringify({ outcome }), { status });
}

it('completes exactly ten requests without a revoked credential', async () => {
  let call = 0;
  const fetcher = vi.fn(async () => {
    const [status, outcome] = normalResponses[call++]!;
    return syntheticResponse(status, outcome);
  });
  const result = await runner.runAcceptance(runner.config(env), fetcher);
  expect(result).toMatchObject({ requests: 10, stopped: false });
  expect(result.records.every((r: { passed: boolean }) => r.passed)).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(10);
});

it.each([
  ['missing-auth', 0, 'accepted'],
  ['malformed', 2, 'accepted'],
  ['valid-event', 5, 'conflict'],
  ['changed-duplicate', 9, 'accepted'],
] as const)(
  'rejects the right status with the wrong outcome for %s',
  async (name, index, wrongOutcome) => {
    let call = 0;
    const fetcher = vi.fn(async () => {
      const current = call++;
      const [status, outcome] = normalResponses[current]!;
      return syntheticResponse(
        status,
        current === index ? wrongOutcome : outcome,
      );
    });
    const result = await runner.runAcceptance(runner.config(env), fetcher);
    expect(result).toMatchObject({ requests: index + 1, stopped: true });
    expect(
      result.records
        .slice(0, index)
        .every((r: { passed: boolean }) => r.passed),
    ).toBe(true);
    expect(result.records.at(-1)).toMatchObject({
      name,
      httpStatus: normalResponses[index][0],
      body: { outcome: wrongOutcome },
      passed: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(index + 1);
  },
);

it('waits for both concurrent responses but skips changed duplicate after a semantic mismatch', async () => {
  let releaseSecond!: () => void;
  const secondResponse = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let startedSecond!: () => void;
  const secondStarted = new Promise<void>((resolve) => {
    startedSecond = resolve;
  });
  let call = 0;
  const fetcher = vi.fn(async () => {
    const current = call++;
    if (current === 7) return syntheticResponse(202, 'conflict');
    if (current === 8) {
      startedSecond();
      await secondResponse;
    }
    const [status, outcome] = normalResponses[current]!;
    return syntheticResponse(status, outcome);
  });
  let finished = false;
  const pending = runner
    .runAcceptance(runner.config(env), fetcher)
    .then((report: unknown) => {
      finished = true;
      return report;
    });
  await secondStarted;
  // Let already-ready fetch and body promises settle while the second call is held.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const finishedBeforeSecond = finished;
  releaseSecond();
  const result = await pending;
  expect(finishedBeforeSecond).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(9);
  expect(result).toMatchObject({
    requests: 9,
    stopped: true,
    records: expect.arrayContaining([
      expect.objectContaining({
        name: 'concurrent-duplicate-a',
        httpStatus: 202,
        passed: false,
      }),
      expect.objectContaining({
        name: 'concurrent-duplicate-b',
        httpStatus: 202,
        passed: true,
      }),
    ]),
  });
});
