// Mocked GraphQL/TTY boundaries only; no hosted usage or authentication evidence.
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
const { collectUsage, main, secretPrompt } = await import(
  /* @vite-ignore */ pathToFileURL(resolve('scripts/forge-usage-discovery.mjs'))
    .href
);
const development = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const config = {
  site: 'synthetic.atlassian.net',
  appId: 'ari:cloud:ecosystem::app/33333333-3333-4333-8333-333333333333',
  developmentEnvironmentId: development,
  developmentEnvironmentVerified: true,
  experimentalApi: 'SyntheticTestBeta', // Fixture only, never a claimed platform header value.
};
const credentials = {
  email: 'owner@example.com',
  token: 'private-secret-token',
};
const schema = {
  filters: {
    inputFields: ['resource', 'interval', 'page', 'contextAris'].map(
      (name) => ({ name, type: { kind: 'ENUM', name: 'SyntheticResource' } }),
    ),
  },
  groups: { enumValues: [{ name: 'ENVIRONMENT_ID' }] },
  flat: {
    fields: ['resourceUsage', 'pagination', 'error'].map((name) => ({ name })),
  },
  grouped: {
    fields: ['resourceUsage', 'pagination', 'error'].map((name) => ({ name })),
  },
};
function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status });
}
function bucket(grouped: boolean, value = '34.5344', unit = 'GB-seconds') {
  return {
    period: '2026-11-28',
    resolution: 'ONE_DAY',
    ...(grouped
      ? {
          groups: [
            {
              groupBy: 'ENVIRONMENT_ID',
              groupValue: development,
              tokensConsumed: value,
              tokenUnit: unit,
            },
            {
              groupBy: 'ENVIRONMENT_ID',
              groupValue: other,
              tokensConsumed: '1',
              tokenUnit: unit,
            },
          ],
        }
      : { tokensConsumed: value, tokenUnit: unit }),
  };
}
function usage(
  rows: unknown[],
  grouped: boolean,
  page: number,
  pageSize = 100,
) {
  return {
    ecosystem: {
      devConsole: {
        appResourceUsage: {
          __typename: grouped
            ? 'DevConsoleAppResourceUsageGroupedResponse'
            : 'DevConsoleAppResourceUsageFlatResponse',
          resourceUsage: rows,
          pagination: { page, pageSize },
          error: null,
        },
      },
    },
  };
}
type RequestBody = {
  query: string;
  variables: {
    filters?: { page: number; resource: string; contextAris?: string[] };
    hosts?: string[];
  };
};
function harness(
  override?: (request: RequestBody, n: number) => Response | undefined,
) {
  let time = Date.parse('2026-11-28T14:30:00Z');
  const sleep = vi.fn(async (ms: number) => {
    time += ms;
  });
  const starts: number[] = [];
  const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
    starts.push(time);
    const request = JSON.parse(String(options.body)) as RequestBody;
    const replacement = override?.(request, starts.length);
    if (replacement) return replacement;
    if (request.query.includes('query UsageSchema')) {
      const alias = (['filters', 'groups', 'flat', 'grouped'] as const).find(
        (key) => request.query.includes(`${key}: __type`),
      )!;
      return response({ data: { [alias]: schema[alias] } });
    }
    if (request.query.includes('query UsageResourceEnum'))
      return response({
        data: {
          resource: {
            enumValues: [
              { name: 'FUNCTION_COMPUTE' },
              { name: 'SYNTHETIC_SQL' },
            ],
          },
        },
      });
    if (request.query.includes('query UsageSite'))
      return response({ data: { tenantContexts: [{ cloudId: other }] } });
    const grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
    const page = request.variables.filters?.page ?? 1;
    return response({
      data: usage(page === 1 ? [bucket(grouped)] : [], grouped, page),
    });
  });
  return { fetcher, sleep, now: () => time, starts };
}
describe('owner-operated Forge resource discovery (mocked)', () => {
  it('collects exact decimal observations and owner-verified DEVELOPMENT grouping', async () => {
    const h = harness();
    const report = await collectUsage(config, credentials, h);
    expect(report.allEnvironments.functionsCompute.value).toBe('34.5344');
    expect(report.development.functionsCompute.value).toBe('34.5344');
    expect(report.interval.start).toBe('2026-11-01T00:00:00.000Z');
    expect(report.interval.end).toBe('2026-11-28T14:30:00.000Z');
    expect(report.status).toBe('INCOMPLETE'); // Other metric mappings are unverified.
    for (const field of [
      'meteringDataThrough',
      'pendingJobs',
      'pendingIntents',
      'durableReceipts',
      'outstandingReservations',
      'currentCharges',
      'forecastedCharges',
    ])
      expect(report[field]).toBe('UNKNOWN');
    expect(report.estimates).toEqual([]);
  });
  it('uses only the documented usage gateway with no redirects, fallback or mutations', async () => {
    const h = harness();
    await collectUsage(config, credentials, h);
    for (const [url, init] of h.fetcher.mock.calls) {
      expect(url).toBe('https://api.atlassian.com/graphql');
      expect(init.redirect).toBe('error');
      const request = JSON.parse(String(init.body));
      if (request.query.includes('__type('))
        expect((request.query.match(/__type\(/g) ?? []).length).toBe(1);
      if (request.variables.filters)
        expect(request.variables.appId).toBe(config.appId);
      expect(JSON.parse(String(init.body)).query).not.toMatch(/\bmutation\b/);
      expect(init.headers).toMatchObject({
        'X-ExperimentalAPI': 'SyntheticTestBeta',
      });
    }
  });
  it('discovers resource enums without issuing usage queries', async () => {
    const h = harness();
    const result = await collectUsage(
      { ...config, discoveryOnly: true },
      credentials,
      h,
    );
    expect(result.status).toBe('SCHEMA_DISCOVERED_USAGE_NOT_COLLECTED');
    expect(result.supportedResourceIdentifiers).toContain('FUNCTION_COMPUTE');
    expect(h.fetcher).toHaveBeenCalledTimes(5);
  });
  it('does not guess a missing experimental header', async () => {
    const h = harness();
    const result = await collectUsage(
      { ...config, experimentalApi: undefined },
      credentials,
      h,
    );
    expect(result.issues).toContainEqual({
      code: 'VERIFIED_EXPERIMENTAL_HEADER_REQUIRED',
    });
    expect(h.fetcher).toHaveBeenCalledTimes(5);
  });
  it('validates configured resource identifiers against the discovered enum', async () => {
    const h = harness();
    const result = await collectUsage(
      {
        ...config,
        resources: {
          sqlRequests: { resource: 'NOT_SUPPORTED', unit: 'requests' },
        },
      },
      credentials,
      h,
    );
    expect(result.allEnvironments.sqlRequests.value).toBe('UNKNOWN');
    expect(result.issues).toContainEqual({
      metric: 'sqlRequests',
      code: 'VERIFIED_RESOURCE_MAPPING_REQUIRED',
    });
  });
  it('retrieves a configured SQL metric with its exact required unit', async () => {
    const h = harness((request) => {
      if (request.variables.filters?.resource !== 'SYNTHETIC_SQL') return;
      const grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
      const page = request.variables.filters.page;
      return response({
        data: usage(
          page === 1 ? [bucket(grouped, '12', 'requests')] : [],
          grouped,
          page,
        ),
      });
    });
    const result = await collectUsage(
      {
        ...config,
        resources: {
          sqlRequests: { resource: 'SYNTHETIC_SQL', unit: 'requests' },
        },
      },
      credentials,
      h,
    );
    expect(result.allEnvironments.sqlRequests.value).toBe('12');
  });
  it('verifies site context and keeps site totals separate from all-site totals', async () => {
    const h = harness();
    const result = await collectUsage(
      { ...config, siteCloudId: other },
      credentials,
      h,
    );
    expect(result.siteAttribution).toBe('VERIFIED_SITE_CONTEXT_FILTER');
    expect(result.siteAllEnvironments.functionsCompute.value).toBe('35.5344');
    expect(result.siteDevelopment.functionsCompute.value).toBe('34.5344');
    const calls = h.fetcher.mock.calls.map(
      ([, init]) => JSON.parse(String(init.body)) as RequestBody,
    );
    expect(
      calls
        .filter((call) => call.variables.filters?.contextAris)
        .map((call) => call.variables.filters?.contextAris),
    ).toEqual([
      [`ari:cloud:jira::site/${other}`],
      [`ari:cloud:jira::site/${other}`],
    ]);
    expect(JSON.stringify(result)).not.toContain(other);
  });
  it('stops before site-filtered usage when the cloud ID does not match', async () => {
    const h = harness();
    const result = await collectUsage(
      { ...config, siteCloudId: development },
      credentials,
      h,
    );
    expect(result.issues).toContainEqual({ code: 'SITE_CONTEXT_NOT_VERIFIED' });
    expect(h.fetcher).toHaveBeenCalledTimes(6);
  });
  it('follows every page to an empty terminal page, including short pages', async () => {
    const h = harness((request) => {
      if (!request.variables.filters) return;
      const page = request.variables.filters.page,
        grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
      const row = { ...bucket(grouped, '0.1'), period: `2026-11-${25 + page}` };
      return response({ data: usage(page < 3 ? [row] : [], grouped, page) });
    });
    const result = await collectUsage(config, credentials, h);
    expect(result.allEnvironments.functionsCompute.value).toBe('0.2');
    expect(result.development.functionsCompute.value).toBe('0.2');
    expect(h.fetcher).toHaveBeenCalledTimes(11);
  });
  it('discards incomplete totals on page-budget exhaustion', async () => {
    const h = harness((request) => {
      if (!request.variables.filters) return;
      const page = request.variables.filters.page,
        grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
      return response({
        data: usage(
          [{ ...bucket(grouped), period: `2026-11-${20 + page}` }],
          grouped,
          page,
        ),
      });
    });
    const result = await collectUsage(config, credentials, h);
    expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
    expect(result.issues).toContainEqual({
      metric: 'functionsCompute',
      scope: 'all',
      code: 'PAGE_BUDGET_EXHAUSTED',
    });
  });
  it.each(['TB-seconds', 'GB', 'private-secret-token'])(
    'rejects unexpected units %s',
    async (unit) => {
      const h = harness((request) => {
        if (!request.variables.filters) return;
        const grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
        return response({
          data: usage([bucket(grouped, '1', unit)], grouped, 1),
        });
      });
      const result = await collectUsage(config, credentials, h);
      expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
      expect(result.issues).toContainEqual({
        metric: 'functionsCompute',
        scope: 'all',
        code: 'UNIT_MISMATCH',
      });
      expect(JSON.stringify(result)).not.toContain(credentials.token);
    },
  );
  it('never treats missing records or a missing DEVELOPMENT group as zero', async () => {
    const h = harness((request) => {
      if (!request.variables.filters) return;
      const grouped = request.query.includes('groupBy: ENVIRONMENT_ID'),
        page = request.variables.filters.page;
      return response({
        data: usage(
          grouped && page === 1
            ? [
                {
                  ...bucket(true),
                  groups: [
                    {
                      groupBy: 'ENVIRONMENT_ID',
                      groupValue: other,
                      tokensConsumed: '1',
                      tokenUnit: 'GB-seconds',
                    },
                  ],
                },
              ]
            : [],
          grouped,
          page,
        ),
      });
    });
    const result = await collectUsage(config, credentials, h);
    expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
    expect(result.development.functionsCompute.value).toBe('UNKNOWN');
  });
  it('preserves an explicitly observed zero', async () => {
    const h = harness((request) => {
      if (!request.variables.filters) return;
      const grouped = request.query.includes('groupBy: ENVIRONMENT_ID'),
        page = request.variables.filters.page;
      return response({
        data: usage(page === 1 ? [bucket(grouped, '0')] : [], grouped, page),
      });
    });
    const result = await collectUsage(config, credentials, h);
    expect(result.allEnvironments.functionsCompute.value).toBe('0');
  });
  it('paces all requests below five per rolling minute', async () => {
    const h = harness();
    await collectUsage(config, credentials, h);
    for (let i = 1; i < h.starts.length; i++)
      expect(h.starts[i]! - h.starts[i - 1]!).toBeGreaterThanOrEqual(12_100);
    for (const start of h.starts)
      expect(
        h.starts.filter((time) => time >= start && time < start + 60_000)
          .length,
      ).toBeLessThanOrEqual(5);
  });
  it.each([401, 403, 429, 500])(
    'stops without retry or server-body leakage on HTTP %i',
    async (status) => {
      const h = harness(() =>
        response(
          { message: credentials.token, email: credentials.email },
          status,
        ),
      );
      const result = await collectUsage(config, credentials, h);
      expect(h.fetcher).toHaveBeenCalledTimes(1);
      expect(result.lastHttpStatus).toBe(status);
      expect(result.issues[0].code).toBe(
        status === 429
          ? 'RATE_LIMITED_STOP'
          : status === 500
            ? 'HTTP_ERROR'
            : 'AUTHENTICATION_OR_ACCESS_DENIED',
      );
      expect(JSON.stringify(result)).not.toContain(credentials.token);
      expect(JSON.stringify(result)).not.toContain(credentials.email);
    },
  );
  it('rejects data accompanied by GraphQL errors without exposing them', async () => {
    const h = harness(() =>
      response({ data: schema, errors: [{ message: credentials.token }] }),
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.issues).toContainEqual({
      code: 'GRAPHQL_ERRORS_OR_PARTIAL_DATA',
    });
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it('fails safely without credentials and does not make a request', async () => {
    const h = harness();
    const result = await collectUsage(config, undefined, h);
    expect(result.issues).toContainEqual({
      code: 'OWNER_CREDENTIALS_REQUIRED',
    });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('rejects endpoint injection before using credentials', async () => {
    const h = harness();
    await collectUsage(
      { ...config, site: 'evil.example/path' },
      credentials,
      h,
    );
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('does not expose thrown transport errors', async () => {
    const h = harness();
    h.fetcher.mockRejectedValueOnce(new Error(credentials.token));
    const result = await collectUsage(config, credentials, h);
    expect(result.issues).toContainEqual({ code: 'TRANSPORT_OR_TIMEOUT' });
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it('rejects repeated pages rather than counting usage twice', async () => {
    const h = harness((request) => {
      if (!request.variables.filters) return;
      const grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
      return response({
        data: usage([bucket(grouped)], grouped, request.variables.filters.page),
      });
    });
    const result = await collectUsage(config, credentials, h);
    expect(result.issues).toContainEqual({
      metric: 'functionsCompute',
      scope: 'all',
      code: 'DUPLICATE_PERIOD',
    });
    expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
  });
  it('does not read credentials for help or credential arguments', async () => {
    const prompt = vi.fn();
    expect((await main(['--help'], { prompt })).help).toContain('--config');
    expect(
      await main(['--token', credentials.token], { prompt }),
    ).toMatchObject({ code: 'INVALID_ARGUMENTS' });
    expect(prompt).not.toHaveBeenCalled();
  });
  it('requires a real non-echoing TTY', async () => {
    await expect(
      secretPrompt('Token', { isTTY: false }, { isTTY: false }),
    ).rejects.toThrow('INTERACTIVE_OWNER_CREDENTIALS_REQUIRED');
  });
  it('hides credentials and restores terminal mode after success or cancellation', async () => {
    for (const suffix of ['\r', '\u0003']) {
      const input = Object.assign(new EventEmitter(), {
        isTTY: true,
        isRaw: false,
        setRawMode: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
      });
      const output = { isTTY: true, write: vi.fn() };
      const pending = secretPrompt('Token', input, output);
      // Attach rejection handler before emitting cancellation.
      const outcome = pending.catch((error: Error) => error.message);
      input.emit('data', Buffer.from(credentials.token + suffix));
      expect(await outcome).toBe(
        suffix === '\r' ? credentials.token : 'CREDENTIAL_INPUT_CANCELLED',
      );
      expect(input.setRawMode.mock.calls).toEqual([[true], [false]]);
      expect(output.write.mock.calls.flat().join('')).not.toContain(
        credentials.token,
      );
      expect(input.listenerCount('data')).toBe(0);
    }
  });
  it.each(['-1', 'NaN', '1e3', '1.1234567890123'])(
    'rejects invalid consumption %s',
    async (amount) => {
      const h = harness((request) => {
        if (!request.variables.filters) return;
        const grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
        return response({ data: usage([bucket(grouped, amount)], grouped, 1) });
      });
      const result = await collectUsage(config, credentials, h);
      expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
      expect(result.issues).toContainEqual({
        metric: 'functionsCompute',
        scope: 'all',
        code: 'INVALID_VALUE',
      });
    },
  );
  it('discards a usage page with GraphQL errors, even when data exists', async () => {
    const h = harness((request) => {
      if (!request.variables.filters) return;
      return response({
        data: usage([bucket(false)], false, 1),
        errors: [{ message: credentials.token }],
      });
    });
    const result = await collectUsage(config, credentials, h);
    expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
    expect(result.issues).toContainEqual({
      metric: 'functionsCompute',
      scope: 'all',
      code: 'GRAPHQL_ERRORS_OR_PARTIAL_DATA',
    });
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it('rejects unsupported schemas and does not issue usage queries', async () => {
    const h = harness(() =>
      response({ data: { ...schema, filters: { inputFields: [] } } }),
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.issues).toContainEqual({ code: 'UNSUPPORTED_SCHEMA' });
    expect(h.fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects schema identifiers reflecting a credential', async () => {
    const h = harness((request) =>
      request.query.includes('UsageResourceEnum')
        ? response({
            data: {
              resource: { enumValues: [{ name: 'PRIVATE_SECRET_TOKEN' }] },
            },
          })
        : undefined,
    );
    const result = await collectUsage(
      config,
      { ...credentials, token: 'PRIVATE_SECRET_TOKEN' },
      h,
    );
    expect(result.issues).toContainEqual({ code: 'UNSAFE_SCHEMA_RESPONSE' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SECRET_TOKEN');
  });
  it('enforces the response byte limit without printing response content', async () => {
    const h = harness(() =>
      response({ data: credentials.token.repeat(100_000) }),
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.issues).toContainEqual({ code: 'RESPONSE_TOO_LARGE' });
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it('bounds total requests across resources and scopes', async () => {
    const units = {
      sqlRequests: 'requests',
      sqlCompute: 'hours',
      sqlStorage: 'GB-hours',
      functionsCompute: 'GB-seconds',
      kvsRead: 'GB',
      kvsWrite: 'GB',
      logsWritten: 'GB',
    };
    const resources = Object.fromEntries(
      Object.entries(units).map(([metric, unit], index) => [
        metric,
        { resource: `SYNTHETIC_${index}`, unit },
      ]),
    );
    const h = harness((request) => {
      if (request.query.includes('UsageResourceEnum'))
        return response({
          data: {
            resource: {
              enumValues: Object.values(resources).map(({ resource }) => ({
                name: resource,
              })),
            },
          },
        });
      if (!request.variables.filters) return;
      const { page, resource } = request.variables.filters;
      const grouped = request.query.includes('groupBy: ENVIRONMENT_ID');
      const unit = Object.values(resources).find(
        (entry) => entry.resource === resource,
      )!.unit;
      return response({
        data: usage(
          page < 4
            ? [
                {
                  ...bucket(grouped, '1', unit),
                  period: `2026-11-${20 + page}`,
                },
              ]
            : [],
          grouped,
          page,
        ),
      });
    });
    const result = await collectUsage(
      { ...config, resources, siteCloudId: other },
      credentials,
      h,
    );
    expect(h.fetcher).toHaveBeenCalledTimes(48);
    expect(result.issues).toContainEqual({ code: 'REQUEST_BUDGET_EXHAUSTED' });
    expect(result.status).toBe('INCOMPLETE');
  });
  it('allows schema-only discovery before a DEVELOPMENT ID is known', async () => {
    const h = harness();
    const result = await collectUsage(
      { site: config.site, appId: config.appId, discoveryOnly: true },
      credentials,
      h,
    );
    expect(result.status).toBe('SCHEMA_DISCOVERED_USAGE_NOT_COLLECTED');
    expect(result.development.functionsCompute.value).toBe('UNKNOWN');
    expect(result.environmentAttribution).toBe(
      'OWNER_VERIFIED_DEVELOPMENT_ID_REQUIRED',
    );
  });
  it('fails closed for unit mappings that would relabel consumption', async () => {
    const h = harness();
    const result = await collectUsage(
      {
        ...config,
        resources: { sqlCompute: { resource: 'SYNTHETIC_SQL', unit: 'GB' } },
      },
      credentials,
      h,
    );
    expect(result.issues).toContainEqual({ code: 'INVALID_CONFIG' });
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('attaches a timeout signal to every request and sanitises timeout failure', async () => {
    const h = harness();
    h.fetcher.mockImplementationOnce(async (_url, options) => {
      expect(options.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException(credentials.token, 'TimeoutError');
    });
    const result = await collectUsage(config, credentials, h);
    expect(result.issues).toContainEqual({ code: 'TRANSPORT_OR_TIMEOUT' });
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it('does not start a request after the collection deadline elapses during pacing', async () => {
    const h = harness();
    let time = Date.parse('2026-11-28T14:30:00Z');
    const result = await collectUsage(config, credentials, {
      ...h,
      now: () => time,
      sleep: async () => {
        time += 900_001;
      },
    });
    expect(result.issues).toContainEqual({ code: 'REQUEST_BUDGET_EXHAUSTED' });
    expect(result.requests).toBe(0);
    expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('performs only an explicit bounded single-resource access probe without claiming usage completeness', async () => {
    const h = harness();
    const result = await collectUsage(
      { ...config, experimentalApi: undefined, accessProbe: true },
      credentials,
      h,
    );
    expect(result.status).toBe('ACCESS_PROBE_SUCCEEDED_USAGE_NOT_COLLECTED');
    expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
    expect(h.fetcher).toHaveBeenCalledTimes(6);
    const usageCalls = h.fetcher.mock.calls
      .map(([, init]) => JSON.parse(String(init.body)))
      .filter((call) => call.variables.filters);
    expect(usageCalls).toHaveLength(1);
    expect(usageCalls[0].variables.filters.resource).toBe('FUNCTION_COMPUTE');
    expect(usageCalls[0].variables.filters.page).toBe(1);
  });
  it('projects only an exact header hint from an error without retrying or printing the error', async () => {
    const h = harness((request) =>
      request.variables.filters
        ? response({
            errors: [
              {
                message: `Private ${credentials.token}; include X-ExperimentalAPI: VerifiedFixtureBeta.`,
              },
            ],
          })
        : undefined,
    );
    const result = await collectUsage(
      { ...config, experimentalApi: undefined, accessProbe: true },
      credentials,
      h,
    );
    expect(result.requiredExperimentalApi).toBe('VerifiedFixtureBeta');
    expect(result.status).toBe('INCOMPLETE');
    expect(h.fetcher).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it('never publishes a credential reflected as an experimental header hint', async () => {
    const h = harness(() =>
      response({
        errors: [{ message: 'X-ExperimentalAPI: ReflectedCredential' }],
      }),
    );
    const result = await collectUsage(
      config,
      { ...credentials, token: 'ReflectedCredential' },
      h,
    );
    expect(result.requiredExperimentalApi).toBe('UNKNOWN');
    expect(JSON.stringify(result)).not.toContain('ReflectedCredential');
  });
  it('does not expose an encoded credential reflected as a header program', async () => {
    const token = 'abcabcabc';
    const encoded = Buffer.from(token).toString('base64');
    const h = harness(() =>
      response({ errors: [{ message: `X-ExperimentalAPI: ${encoded}` }] }),
    );
    const result = await collectUsage(config, { ...credentials, token }, h);
    expect(result.requiredExperimentalApi).toBe('UNKNOWN');
    expect(JSON.stringify(result)).not.toContain(encoded);
  });
  it.each(['UNAUTHENTICATED', 'API_TOKEN', 'OAUTH'])(
    'retains a rejected auth category %s without claiming owner identity',
    async (category) => {
      const h = harness((request) =>
        request.variables.filters
          ? response({
              errors: [
                {
                  message: `Auth category: ${category} is not allowed in service dev_console_legacy_graphql`,
                  extensions: { classification: 'IncorrectAuthException' },
                  path: ['ecosystem', 'devConsole', 'appResourceUsage'],
                },
              ],
            })
          : undefined,
      );
      const result = await collectUsage(
        { ...config, accessProbe: true },
        credentials,
        h,
      );
      expect(result.appResourceAccess).toBe('REJECTED');
      expect(result.graphqlErrors).toContainEqual({
        classification: 'IncorrectAuthException',
        code: 'UNKNOWN',
        authCategory: category,
        reason: 'AUTH_CATEGORY_REJECTED',
        errorSource: 'UNKNOWN',
        upstreamStatusCode: 'UNKNOWN',
        path: ['ecosystem', 'devConsole', 'appResourceUsage'],
      });
      expect(result.lastHttpStatus).toBe(200);
      expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
      expect(h.fetcher).toHaveBeenCalledTimes(6);
      expect(JSON.stringify(result)).not.toContain('is not allowed in service');
    },
  );
  it('keeps query validation distinct from authentication', async () => {
    const h = harness(() =>
      response({
        errors: [
          {
            message: credentials.token,
            extensions: {
              classification: 'ValidationError',
              errorSource: 'GRAPHQL_GATEWAY',
            },
          },
        ],
      }),
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.appResourceAccess).toBe('UNVERIFIED');
    expect(result.graphqlErrors[0]).toMatchObject({
      classification: 'ValidationError',
      reason: 'QUERY_VALIDATION',
      errorSource: 'GRAPHQL_GATEWAY',
    });
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it.each([
    ['FORBIDDEN', 'AUTHORIZATION_DENIED'],
    ['UNAUTHENTICATED', 'AUTHENTICATION_REQUIRED'],
  ])('classifies explicit gateway code %s', async (code, reason) => {
    const h = harness(() =>
      response({ errors: [{ extensions: { code, statusCode: 403 } }] }),
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.graphqlErrors[0]).toMatchObject({
      code,
      reason,
      upstreamStatusCode: 403,
    });
    expect(result.appResourceAccess).toBe('REJECTED');
  });
  it('redacts credential-bearing metadata and unknown path components', async () => {
    const token = 'ReflectedCredential';
    const h = harness(() =>
      response({
        errors: [
          {
            message: `Auth category: ${token} is not allowed`,
            extensions: {
              classification: token,
              code: Buffer.from(token).toString('base64'),
              errorSource: token,
            },
            path: ['ecosystem', token, 'https://private.example/'],
          },
        ],
      }),
    );
    const result = await collectUsage(config, { ...credentials, token }, h);
    expect(result.graphqlErrors[0]).toMatchObject({
      classification: 'UNKNOWN',
      code: 'UNKNOWN',
      authCategory: 'UNKNOWN',
      errorSource: 'UNKNOWN',
      path: ['ecosystem', 'UNKNOWN', 'UNKNOWN'],
    });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain('private.example');
  });
  it('bounds projected errors and never exports raw messages', async () => {
    const h = harness(() =>
      response({
        errors: Array.from({ length: 30 }, () => ({
          message: credentials.token,
          extensions: { classification: 'DataFetchingException' },
        })),
      }),
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.graphqlErrors).toHaveLength(16);
    expect(result.appResourceAccess).toBe('UNVERIFIED');
    expect(JSON.stringify(result)).not.toContain(credentials.token);
  });
  it('extracts a quoted header program without retrying', async () => {
    const h = harness(() =>
      response({
        errors: [{ message: 'Supply X-ExperimentalAPI: "QuotedFixtureBeta"' }],
      }),
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.requiredExperimentalApi).toBe('QuotedFixtureBeta');
    expect(h.fetcher).toHaveBeenCalledTimes(1);
  });
  it('marks successful private query access separately from metering completeness', async () => {
    const h = harness();
    const result = await collectUsage(
      { ...config, accessProbe: true },
      credentials,
      h,
    );
    expect(result.appResourceAccess).toBe('ALLOWED_FOR_QUERY');
    expect(result.graphqlErrors).toEqual([]);
    expect(result.allEnvironments.functionsCompute.value).toBe('UNKNOWN');
  });
  it('halts all later metric requests after an explicit GraphQL auth rejection', async () => {
    const h = harness((request) =>
      request.variables.filters
        ? response({ errors: [{ extensions: { code: 'FORBIDDEN' } }] })
        : undefined,
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.appResourceAccess).toBe('REJECTED');
    expect(h.fetcher).toHaveBeenCalledTimes(6);
    expect(result.status).toBe('INCOMPLETE');
  });
  it('halts collection when error diagnostics exceed the projection bound', async () => {
    const h = harness((request) =>
      request.variables.filters
        ? response({
            errors: Array.from({ length: 17 }, () => ({
              extensions: { classification: 'DataFetchingException' },
            })),
          })
        : undefined,
    );
    const result = await collectUsage(config, credentials, h);
    expect(result.graphqlErrors).toHaveLength(16);
    expect(result.graphqlErrorsTruncated).toBe(true);
    expect(result.appResourceAccess).toBe('UNVERIFIED');
    expect(h.fetcher).toHaveBeenCalledTimes(6);
    expect(result.status).toBe('INCOMPLETE');
  });
});
