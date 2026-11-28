// Owner-operated external diagnostics only. No Forge runtime imports or mutations.
// Official API/schema assumptions and unresolved details: docs/operations/forge-usage-discovery.md.
/* global AbortSignal */
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const UNKNOWN = 'UNKNOWN';
const MAX_REQUESTS = 48;
const MAX_PAGES = 4;
const SPACING_MS = 12_100;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const NAME = /^[A-Z][A-Z0-9_]{0,99}$/;
export const METRICS = Object.freeze({
  sqlRequests: 'requests',
  sqlCompute: 'hours',
  sqlStorage: 'GB-hours',
  functionsCompute: 'GB-seconds',
  kvsRead: 'GB',
  kvsWrite: 'GB',
  logsWritten: 'GB',
});
class UsageError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const fail = (code) => {
  throw new UsageError(code);
};
const typeRef = 'kind name ofType { kind name ofType { kind name } }';
const SCHEMA = [
  `query UsageSchema { filters: __type(name: "DevConsoleAppResourceUsageFiltersInput") {
    inputFields { name type { ${typeRef} } }
  } }`,
  'query UsageSchema { groups: __type(name: "DevConsoleGroupBy") { enumValues { name } } }',
  'query UsageSchema { flat: __type(name: "DevConsoleAppResourceUsageFlatResponse") { fields { name } } }',
  'query UsageSchema { grouped: __type(name: "DevConsoleAppResourceUsageGroupedResponse") { fields { name } } }',
];
// Project only bounded protocol metadata, never remote messages or identities.
function graphqlDiagnostic(error, credentials) {
  const secrets = [
    credentials.token,
    credentials.email,
    Buffer.from(credentials.token).toString('base64'),
    Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64'),
  ];
  const identifier = (value) =>
    typeof value === 'string' &&
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) &&
    !secrets.some((secret) => value.includes(secret))
      ? value
      : UNKNOWN;
  const extensions = error?.extensions;
  const message = typeof error?.message === 'string' ? error.message : '';
  const classification = identifier(extensions?.classification);
  const code = identifier(extensions?.code);
  const authCategory = identifier(
    message.match(
      /\bAuth category:\s*([A-Z][A-Z0-9_]{0,63})\s+is not allowed\b/,
    )?.[1],
  );
  let reason = 'UNCLASSIFIED';
  if (classification === 'IncorrectAuthException' && authCategory !== UNKNOWN)
    reason = 'AUTH_CATEGORY_REJECTED';
  else if (['UNAUTHENTICATED', 'UNAUTHORIZED'].includes(code))
    reason = 'AUTHENTICATION_REQUIRED';
  else if (['FORBIDDEN', 'ACCESS_DENIED'].includes(code))
    reason = 'AUTHORIZATION_DENIED';
  else if (
    ['ValidationError', 'BadFaithIntrospection'].includes(classification)
  )
    reason = 'QUERY_VALIDATION';
  const knownPath = new Set([
    'ecosystem',
    'devConsole',
    'appResourceUsage',
    'resourceUsage',
    'pagination',
    'error',
    'period',
    'resolution',
    'tokensConsumed',
    'tokenUnit',
    'groups',
    'groupBy',
    'groupValue',
  ]);
  return {
    classification,
    code,
    authCategory,
    reason,
    errorSource: identifier(extensions?.errorSource),
    upstreamStatusCode:
      Number.isInteger(extensions?.statusCode) &&
      extensions.statusCode >= 100 &&
      extensions.statusCode <= 599
        ? extensions.statusCode
        : UNKNOWN,
    path: Array.isArray(error?.path)
      ? error.path
          .slice(0, 12)
          .map((part) =>
            knownPath.has(part)
              ? part
              : Number.isInteger(part) && part >= 0 && part <= 1000
                ? part
                : UNKNOWN,
          )
      : [],
  };
}

function usageQuery(grouped) {
  return `query LightHouseUsage($appId: ID!, $filters: DevConsoleAppResourceUsageFiltersInput!) {
 ecosystem { devConsole { appResourceUsage(appId: $appId, filters: $filters${grouped ? ', groupBy: ENVIRONMENT_ID' : ''}) {
 __typename
 ... on ${grouped ? 'DevConsoleAppResourceUsageGroupedResponse' : 'DevConsoleAppResourceUsageFlatResponse'} {
 resourceUsage { period resolution ${grouped ? 'groups { groupBy groupValue tokensConsumed tokenUnit }' : 'tokensConsumed tokenUnit'} }
 pagination { page pageSize }
 error { identifier }
 } } } } }`;
}
async function jsonBody(response) {
  if (!response.body) fail('INVALID_RESPONSE');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 1_048_576) fail('RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(chunk.value));
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      fail('INVALID_RESPONSE');
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function names(values) {
  if (!Array.isArray(values) || values.length > 200) fail('UNSUPPORTED_SCHEMA');
  const result = values.map((item) => item?.name);
  if (
    result.some((name) => typeof name !== 'string' || !NAME.test(name)) ||
    new Set(result).size !== result.length
  )
    fail('UNSUPPORTED_SCHEMA');
  return result;
}
function decimal(value) {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9]\d{0,14})(\.\d{1,12})?$/.test(value)
  )
    fail('INVALID_VALUE');
  return (
    BigInt(value.split('.')[0]) * 1_000_000_000_000n +
    BigInt((value.split('.')[1] ?? '').padEnd(12, '0'))
  );
}
function decimalText(value) {
  const fraction = (value % 1_000_000_000_000n)
    .toString()
    .padStart(12, '0')
    .replace(/0+$/, '');
  return `${value / 1_000_000_000_000n}${fraction ? `.${fraction}` : ''}`;
}
function validate(config) {
  if (
    !config ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/.test(
      config.site ?? '',
    ) ||
    !UUID.test(
      typeof config.appId === 'string'
        ? config.appId.replace(/^ari:cloud:ecosystem::app\//, '')
        : '',
    ) ||
    (config.discoveryOnly !== true &&
      (!UUID.test(config.developmentEnvironmentId ?? '') ||
        config.developmentEnvironmentVerified !== true)) ||
    (config.siteCloudId !== undefined && !UUID.test(config.siteCloudId))
  )
    fail('INVALID_CONFIG');
  if (
    config.experimentalApi !== undefined &&
    !/^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(config.experimentalApi)
  )
    fail('INVALID_CONFIG');
  for (const [metric, mapping] of Object.entries(config.resources ?? {})) {
    if (
      !Object.hasOwn(METRICS, metric) ||
      !NAME.test(mapping?.resource ?? '') ||
      mapping.unit !== METRICS[metric]
    )
      fail('INVALID_CONFIG');
  }
  const resources = Object.values(config.resources ?? {}).map(
    (mapping) => mapping.resource,
  );
  if (new Set(resources).size !== resources.length) fail('INVALID_CONFIG');
}

export async function collectUsage(
  config,
  credentials,
  { fetcher = globalThis.fetch, now = () => Date.now(), sleep = delay } = {},
) {
  const captured = new Date(now());
  const interval = {
    start: new Date(
      Date.UTC(captured.getUTCFullYear(), captured.getUTCMonth(), 1),
    ).toISOString(),
    end: captured.toISOString(),
  };
  const blank = () => ({
    value: UNKNOWN,
    unit: UNKNOWN,
    completeness: 'UNAVAILABLE',
  });
  const scope = () =>
    Object.fromEntries(Object.keys(METRICS).map((metric) => [metric, blank()]));
  const report = {
    capturedAtUtc: captured.toISOString(),
    interval,
    completedAtUtc: UNKNOWN,
    status: 'INCOMPLETE',
    requests: 0,
    lastHttpStatus: UNKNOWN,
    requiredExperimentalApi: UNKNOWN,
    appResourceAccess: 'UNVERIFIED',
    graphqlErrors: [],
    graphqlErrorsTruncated: false,
    supportedResourceIdentifiers: [],
    environmentAttribution: 'OWNER_VERIFIED_DEVELOPMENT_ID_REQUIRED',
    siteAttribution: 'ALL_SITES',
    meteringDataThrough: UNKNOWN,
    allEnvironments: scope(),
    development: scope(),
    siteAllEnvironments: scope(),
    siteDevelopment: scope(),
    currentCharges: UNKNOWN,
    forecastedCharges: UNKNOWN,
    estimates: [],
    pendingJobs: UNKNOWN,
    pendingIntents: UNKNOWN,
    durableReceipts: UNKNOWN,
    outstandingReservations: UNKNOWN,
    approvedSqlReservation: 'NONE',
    issues: [],
  };
  const started = now();
  let lastRequest = started + 48_000; // Initial quiet interval; exclusive use of the account collector is required.
  let halted = false;
  async function request(query, variables = {}) {
    if (halted) fail('COLLECTION_HALTED');
    if (report.requests >= MAX_REQUESTS || now() - started > 900_000)
      fail('REQUEST_BUDGET_EXHAUSTED');
    const wait = Math.max(0, lastRequest + SPACING_MS - now());
    if (wait) await sleep(wait);
    if (now() - started > 900_000) fail('REQUEST_BUDGET_EXHAUSTED');
    lastRequest = now();
    report.requests++;
    try {
      const response = await fetcher('https://api.atlassian.com/graphql', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'ForgeMetricsExportServer/1.0.0',
          Authorization: `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64')}`,
          ...(config.experimentalApi
            ? { 'X-ExperimentalAPI': config.experimentalApi }
            : {}),
        },
        body: JSON.stringify({ query, variables }),
      });
      report.lastHttpStatus = response.status;
      if ([401, 403].includes(response.status))
        report.appResourceAccess = 'HTTP_AUTHENTICATION_OR_ACCESS_DENIED';
      if (!response.ok) {
        if ([401, 403, 429].includes(response.status) || response.status >= 500)
          halted = true;
        fail(
          response.status === 429
            ? 'RATE_LIMITED_STOP'
            : [401, 403].includes(response.status)
              ? 'AUTHENTICATION_OR_ACCESS_DENIED'
              : 'HTTP_ERROR',
        );
      }
      const data = await jsonBody(response);
      if (Array.isArray(data.errors)) {
        if (report.graphqlErrors.length + data.errors.length > 16) {
          report.graphqlErrorsTruncated = true;
          halted = true;
        }
        for (const error of data.errors.slice(0, 16)) {
          const diagnostic = graphqlDiagnostic(error, credentials);
          if (report.graphqlErrors.length < 16)
            report.graphqlErrors.push(diagnostic);
          if (
            [
              'AUTH_CATEGORY_REJECTED',
              'AUTHENTICATION_REQUIRED',
              'AUTHORIZATION_DENIED',
            ].includes(diagnostic.reason)
          ) {
            report.appResourceAccess = 'REJECTED';
            halted = true;
          }
          const hint =
            typeof error?.message === 'string'
              ? error.message.match(
                  /\bX-ExperimentalAPI\s*:\s*["'`]?([A-Za-z][A-Za-z0-9_-]{0,99})(?=[\s"'`.,;)]|$)/i,
                )?.[1]
              : undefined;
          if (
            hint &&
            ![
              credentials.token,
              credentials.email,
              Buffer.from(credentials.token).toString('base64'),
              Buffer.from(`${credentials.email}:${credentials.token}`).toString(
                'base64',
              ),
            ].some((secret) => hint.includes(secret))
          )
            report.requiredExperimentalApi = hint;
        }
      }
      if (
        data.errors !== undefined &&
        (!Array.isArray(data.errors) || data.errors.length)
      )
        fail('GRAPHQL_ERRORS_OR_PARTIAL_DATA');
      if (!data.data || typeof data.data !== 'object') fail('INVALID_RESPONSE');
      return data.data;
    } catch (error) {
      if (error instanceof UsageError) throw error;
      halted = true;
      fail('TRANSPORT_OR_TIMEOUT');
    }
  }
  async function series(resource, unit, grouped, context) {
    const seen = new Set();
    let total = 0n,
      dev = 0n,
      count = 0,
      devCount = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const filters = {
        resource,
        interval,
        page,
        ...(context ? { contextAris: [context] } : {}),
      };
      const result = await request(usageQuery(grouped), {
        appId: config.appId,
        filters,
      });
      const value = result.ecosystem?.devConsole?.appResourceUsage;
      if (
        value?.error !== null ||
        value.__typename !==
          (grouped
            ? 'DevConsoleAppResourceUsageGroupedResponse'
            : 'DevConsoleAppResourceUsageFlatResponse')
      )
        fail('API_ERROR_OR_UNEXPECTED_SHAPE');
      report.appResourceAccess = 'ALLOWED_FOR_QUERY';
      const rows = value.resourceUsage,
        pagination = value.pagination;
      if (
        !Array.isArray(rows) ||
        !Number.isInteger(pagination?.pageSize) ||
        pagination.pageSize < 1 ||
        pagination.pageSize > 1000 ||
        pagination.page !== page ||
        rows.length > pagination.pageSize
      )
        fail('INVALID_PAGINATION');
      for (const row of rows) {
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(row?.period ?? '') ||
          !Number.isFinite(Date.parse(row.period)) ||
          new Date(row.period).toISOString().slice(0, 10) !== row.period ||
          row.period < interval.start.slice(0, 10) ||
          row.period > interval.end.slice(0, 10) ||
          row.resolution !== 'ONE_DAY'
        )
          fail('UNSUPPORTED_PERIOD');
        // Daily buckets must not repeat across pages, including grouped responses.
        if (seen.has(row.period)) fail('DUPLICATE_PERIOD');
        seen.add(row.period);
        const values = grouped ? row.groups : [row];
        if (!Array.isArray(values) || values.length > 1000)
          fail('INVALID_RESPONSE');
        const environments = new Set();
        for (const item of values) {
          if (item?.tokenUnit !== unit) fail('UNIT_MISMATCH');
          if (
            grouped &&
            (item.groupBy !== 'ENVIRONMENT_ID' ||
              !UUID.test(item.groupValue ?? '') ||
              environments.has(item.groupValue))
          )
            fail('INVALID_ENVIRONMENT_GROUP');
          environments.add(item.groupValue);
          const amount = decimal(item.tokensConsumed);
          total += amount;
          count++;
          if (grouped && item.groupValue === config.developmentEnvironmentId) {
            dev += amount;
            devCount++;
          }
        }
      }
      // Do not infer exhaustion from a short page: require an explicit empty next page.
      if (rows.length === 0)
        return {
          total: count
            ? {
                value: decimalText(total),
                unit,
                completeness: 'PAGINATION_EXHAUSTED',
                basis: 'SUM_OF_RETURNED_OBSERVATIONS',
              }
            : blank(),
          development: devCount
            ? {
                value: decimalText(dev),
                unit,
                completeness: 'PAGINATION_EXHAUSTED',
                basis: 'SUM_OF_RETURNED_OBSERVATIONS',
              }
            : blank(),
        };
    }
    fail('PAGE_BUDGET_EXHAUSTED');
  }
  try {
    validate(config);
    if (
      !credentials ||
      typeof credentials.email !== 'string' ||
      !/^[^\s:@]+@[^\s:@]+$/.test(credentials.email) ||
      credentials.email.length > 254 ||
      typeof credentials.token !== 'string' ||
      !/^[\x21-\x7e]{1,4096}$/.test(credentials.token)
    )
      fail('OWNER_CREDENTIALS_REQUIRED');
    if (config.developmentEnvironmentVerified === true)
      report.environmentAttribution = 'OWNER_VERIFIED_DEVELOPMENT_ID';
    const schema = {};
    for (const query of SCHEMA) {
      Object.assign(schema, await request(query));
      if (
        query === SCHEMA[0] &&
        (!Array.isArray(schema.filters?.inputFields) ||
          !['resource', 'interval', 'page', 'contextAris'].every((name) =>
            schema.filters.inputFields.some((field) => field.name === name),
          ))
      )
        fail('UNSUPPORTED_SCHEMA');
    }
    const fields = schema.filters?.inputFields;
    if (
      !Array.isArray(fields) ||
      !['resource', 'interval', 'page', 'contextAris'].every((name) =>
        fields.some((field) => field.name === name),
      )
    )
      fail('UNSUPPORTED_SCHEMA');
    if (!names(schema.groups?.enumValues).includes('ENVIRONMENT_ID'))
      fail('UNSUPPORTED_SCHEMA');
    for (const type of [schema.flat, schema.grouped])
      if (
        !['resourceUsage', 'pagination', 'error'].every((name) =>
          type?.fields?.some((field) => field.name === name),
        )
      )
        fail('UNSUPPORTED_SCHEMA');
    let resourceType = fields.find((field) => field.name === 'resource').type;
    while (resourceType?.ofType) resourceType = resourceType.ofType;
    if (
      resourceType?.kind !== 'ENUM' ||
      !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(resourceType.name ?? '')
    )
      fail('UNSUPPORTED_RESOURCE_TYPE');
    const enumeration = await request(
      'query UsageResourceEnum($name: String!) { resource: __type(name: $name) { enumValues { name } } }',
      { name: resourceType.name },
    );
    report.supportedResourceIdentifiers = names(
      enumeration.resource?.enumValues,
    );
    if (
      report.supportedResourceIdentifiers.some(
        (name) =>
          name.includes(credentials.token) || name.includes(credentials.email),
      )
    ) {
      report.supportedResourceIdentifiers = [];
      fail('UNSAFE_SCHEMA_RESPONSE');
    }
    if (config.discoveryOnly === true) {
      report.status = 'SCHEMA_DISCOVERED_USAGE_NOT_COLLECTED';
      return report;
    }
    if (config.accessProbe === true) {
      if (!report.supportedResourceIdentifiers.includes('FUNCTION_COMPUTE'))
        fail('UNSUPPORTED_RESOURCE_TYPE');
      const data = await request(usageQuery(false), {
        appId: config.appId,
        filters: { resource: 'FUNCTION_COMPUTE', interval, page: 1 },
      });
      const value = data.ecosystem?.devConsole?.appResourceUsage;
      if (
        value?.error !== null ||
        value.__typename !== 'DevConsoleAppResourceUsageFlatResponse' ||
        !Array.isArray(value.resourceUsage)
      )
        fail('API_ERROR_OR_UNEXPECTED_SHAPE');
      report.appResourceAccess = 'ALLOWED_FOR_QUERY';
      report.status = 'ACCESS_PROBE_SUCCEEDED_USAGE_NOT_COLLECTED';
      return report;
    }
    if (!config.experimentalApi) fail('VERIFIED_EXPERIMENTAL_HEADER_REQUIRED');
    let context;
    if (config.siteCloudId) {
      const site = await request(
        'query UsageSite($hosts: [String!]!) { tenantContexts(hostNames: $hosts) { cloudId } }',
        { hosts: [config.site] },
      );
      if (
        !Array.isArray(site.tenantContexts) ||
        site.tenantContexts.length !== 1 ||
        site.tenantContexts[0]?.cloudId !== config.siteCloudId
      )
        fail('SITE_CONTEXT_NOT_VERIFIED');
      context = `ari:cloud:jira::site/${config.siteCloudId}`;
      report.siteAttribution = 'VERIFIED_SITE_CONTEXT_FILTER';
    }
    const mappings = {
      functionsCompute: { resource: 'FUNCTION_COMPUTE', unit: 'GB-seconds' },
      ...config.resources,
    };
    for (const [metric, unit] of Object.entries(METRICS)) {
      const mapping = mappings[metric];
      if (
        !mapping ||
        !report.supportedResourceIdentifiers.includes(mapping.resource)
      ) {
        report.issues.push({
          metric,
          code: 'VERIFIED_RESOURCE_MAPPING_REQUIRED',
        });
        continue;
      }
      for (const mode of ['all', 'development', ...(context ? ['site'] : [])]) {
        try {
          const result = await series(
            mapping.resource,
            unit,
            mode !== 'all',
            mode === 'site' ? context : undefined,
          );
          if (mode === 'all') report.allEnvironments[metric] = result.total;
          if (mode === 'development')
            report.development[metric] = result.development;
          if (mode === 'site') {
            report.siteAllEnvironments[metric] = result.total;
            report.siteDevelopment[metric] = result.development;
          }
        } catch (error) {
          if (!(error instanceof UsageError)) throw error;
          report.issues.push({ metric, scope: mode, code: error.code });
          if (halted || error.code === 'REQUEST_BUDGET_EXHAUSTED') throw error;
        }
      }
    }
    const required = [
      report.allEnvironments,
      report.development,
      ...(context ? [report.siteAllEnvironments, report.siteDevelopment] : []),
    ];
    report.status = required.every((scope) =>
      Object.values(scope).every((metric) => metric.value !== UNKNOWN),
    )
      ? 'RETURNED_OBSERVATIONS_COMPLETE_METERING_FRESHNESS_UNKNOWN'
      : 'INCOMPLETE';
  } catch (error) {
    report.issues.push({
      code: error instanceof UsageError ? error.code : 'INVALID_RESPONSE',
    });
  } finally {
    report.completedAtUtc = new Date(now()).toISOString();
  }
  return report;
}

// Both email and token are non-echoing, ephemeral TTY input. No environment/store/session reads.
export function secretPrompt(
  label,
  input = process.stdin,
  output = process.stderr,
) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function')
    return Promise.reject(
      new UsageError('INTERACTIVE_OWNER_CREDENTIALS_REQUIRED'),
    );
  return new Promise((resolve, reject) => {
    let value = '';
    const wasRaw = Boolean(input.isRaw);
    const finish = (error) => {
      input.off('data', onData);
      input.off('error', onError);
      input.off('end', onEnd);
      input.setRawMode(wasRaw);
      input.pause();
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
      value = '';
    };
    const onError = () => finish(new UsageError('CREDENTIAL_INPUT_FAILED'));
    const onEnd = () => finish(new UsageError('CREDENTIAL_INPUT_FAILED'));
    const onData = (chunk) => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003' || character === '\u0004') {
          finish(new UsageError('CREDENTIAL_INPUT_CANCELLED'));
          return;
        }
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (character === '\u007f' || character === '\b')
          value = value.slice(0, -1);
        else if (character.charCodeAt(0) >= 32 && character.charCodeAt(0) < 127)
          value += character;
        if (value.length > 4096) {
          onError();
          return;
        }
      }
    };
    output.write(`${label}: `);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
    input.once('error', onError);
    input.once('end', onEnd);
  });
}
export async function main(
  args = process.argv.slice(2),
  { prompt = secretPrompt, fetcher = globalThis.fetch } = {},
) {
  if (args.length === 1 && args[0] === '--help')
    return {
      help: 'node scripts/forge-usage-discovery.mjs --config <owner-only non-secret JSON path> [--discover|--verify-access]; see docs/operations/forge-usage-discovery.md',
    };
  try {
    if (!(
      (args.length === 2 ||
        (args.length === 3 &&
          ['--discover', '--verify-access'].includes(args[2]))) &&
      args[0] === '--config'
    ))
      fail('INVALID_ARGUMENTS');
    const file = await readFile(args[1]);
    if (file.length > 16_384) fail('INVALID_CONFIG');
    const config = {
      ...JSON.parse(file.toString('utf8')),
      discoveryOnly: args[2] === '--discover',
      accessProbe: args[2] === '--verify-access',
    };
    validate(config);
    const email = await prompt('App owner email (hidden)');
    const token = await prompt('App owner API token (hidden)');
    return await collectUsage(
      { ...config, discoveryOnly: args[2] === '--discover' },
      { email, token },
      { fetcher },
    );
  } catch (error) {
    return {
      status: 'NOT_COLLECTED',
      code: error instanceof UsageError ? error.code : 'INVALID_CONFIG_OR_IO',
    };
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const report = await main();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (
    ![
      'RETURNED_OBSERVATIONS_COMPLETE_METERING_FRESHNESS_UNKNOWN',
      'SCHEMA_DISCOVERED_USAGE_NOT_COLLECTED',
      'ACCESS_PROBE_SUCCEEDED_USAGE_NOT_COLLECTED',
    ].includes(report.status) &&
    !report.help
  )
    process.exitCode = 1;
}
