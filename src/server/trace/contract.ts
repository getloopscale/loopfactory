/**
 * How the factory reaches LoopTrace: only as a customer of the LoopScale Console (#1662). One base URL that ends
 * in `/v1/lens`, a `loopscale_live_*` key as a bearer token, and every route under that base. The console's edge
 * rewrites `/v1/lens/*` to LoopTrace's `/v1/*`, and a LoopTrace on the factory's own host sits behind the same
 * rewrite, so moving between the two changes only the base and the key.
 *
 * `TRACE_ROUTES` is the one list of what the factory calls; `looptrace-openapi.test.ts` checks it against a
 * recorded copy of LoopTrace's OpenAPI document.
 */

import { isIP } from 'node:net'

export type TraceEnv = Record<string, string | undefined>

export const BASE_VARIABLE = 'FACTORY_TRACE_BASE_URL'
/** The ingest URL the factory was configured with before the base (`<base>/traces`). Read only here. */
const INGEST_VARIABLE = 'FACTORY_TRACE_ENDPOINT'
const TOKEN_VARIABLE = 'FACTORY_TRACE_TOKEN'
/**
 * The console key that holds only `observability:delete` (#1925). The main key holds read and write and is never
 * widened; every `DELETE` route goes with this one, every other route with the main one (`traceHeaders`).
 */
export const DELETE_TOKEN_VARIABLE = 'FACTORY_TRACE_DELETE_TOKEN'

/** The prefix of a key the LoopScale Console issues. */
export const CONSOLE_KEY_PREFIX = 'loopscale_live_'

/** The path every base ends in: the console's prefix for LoopTrace. */
export const CONSOLE_PREFIX = '/v1/lens'

export type TraceRoute = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  /** Under the base, with `{name}` for a parameter. */
  path: string
  /** What the factory reads of the answer: the fields of the object at `at` under an OpenAPI component. */
  reads?: {
    /** The response the answer is documented under; 200 when not given (a run LoopTrace queues answers 202). */
    status?: '200' | '202'
    component: string
    at: readonly string[]
    fields: readonly string[]
    /** Fields the factory reads that LoopTrace's document does not describe. */
    undocumented?: readonly string[]
    /** Other objects of the same component the factory reads, each at its own path. */
    also?: readonly { at: readonly string[]; fields: readonly string[] }[]
  }
  /** What the factory sends as the JSON body: the fields of the OpenAPI component LoopTrace takes it as. */
  sends?: {
    component: string
    fields: readonly string[]
  }
}

/** What the factory reads of the paired cost and latency of a comparison: printed beside the pass rate, never a gate. */
export const PAIRED_MEAN_FIELDS = ['baselineMean', 'candidateMean', 'difference', 'ci95'] as const

export const TRACE_ROUTES = {
  /** OTLP JSON in; the factory reads only the status. */
  ingest: { method: 'POST', path: '/traces' },
  /**
   * Adds one tag to a trace (#1891): a fact learned after a pass, which a span cannot carry since LoopTrace never
   * replaces one. Idempotent. One call per tag: the body is `{tag}`, and LoopTrace answers 400 to anything else.
   */
  tags: {
    method: 'POST',
    path: '/traces/{traceId}/tags',
    sends: { component: 'TraceTagBody', fields: ['tag'] },
  },
  list: {
    method: 'GET',
    path: '/traces',
    reads: {
      component: 'TraceListResponse',
      at: ['traces'],
      fields: [
        'traceId',
        'sessionId',
        'startTimeUnixNano',
        'costUsd',
        'inputPreview',
        'outputPreview',
      ],
    },
  },
  /**
   * The span tree of one trace (`TraceTreeNode` in loop-trace: a `Span` and its `children`). The document gives
   * this route no schema, so its fields are read against `Span`, and `children` is not described there. A document
   * with loop-trace#130 names the answer `TraceTreeNode`; read against that once it is recorded (#1929).
   */
  detail: {
    method: 'GET',
    path: '/traces/{traceId}',
    reads: {
      component: 'TraceTreeNode',
      at: [],
      fields: ['name', 'inputValue', 'outputValue', 'attributes', 'children'],
    },
  },
  /**
   * The evaluation suite's cases as a dataset, and each `evals:check` as an external experiment run (#1668). A
   * dataset is created or got by name; an item the factory adds is a synthetic one, since a case is not a trace.
   */
  datasetEnsure: {
    method: 'POST',
    path: '/datasets',
    reads: { component: 'Dataset', at: [], fields: ['id', 'version'] },
  },
  datasetDetail: {
    method: 'GET',
    path: '/datasets/{datasetId}',
    reads: { component: 'DatasetDetail', at: [], fields: ['id', 'version', 'items'] },
  },
  datasetItemAdd: {
    method: 'POST',
    path: '/datasets/{datasetId}/items',
    reads: { component: 'DatasetDetail', at: ['items'], fields: ['traceId', 'split', 'metadata'] },
  },
  /** Deletes the item of a case the suite no longer has (#1896); goes with the delete key (`FACTORY_TRACE_DELETE_TOKEN`). */
  datasetItemDelete: {
    method: 'DELETE',
    path: '/datasets/{datasetId}/items/{traceId}',
    reads: { component: 'DatasetDetail', at: [], fields: ['id', 'version', 'items'] },
  },
  /** Called with `?datasetId=`, which loop-trace's handler reads and its document does not list. */
  experimentRuns: {
    method: 'GET',
    path: '/experiment-runs',
    reads: {
      component: 'ExperimentRunsListResponse',
      at: ['runs'],
      fields: ['id', 'name', 'mode', 'status', 'datasetVersion'],
    },
  },
  experimentRunCreate: {
    method: 'POST',
    path: '/experiment-runs',
    reads: {
      component: 'ExperimentRun',
      at: [],
      fields: ['id', 'status', 'datasetVersion', 'heldOut'],
    },
  },
  experimentRunItems: {
    method: 'POST',
    path: '/experiment-runs/{runId}/items',
    reads: { component: 'ExperimentRunItemsAcceptedResponse', at: [], fields: ['accepted'] },
  },
  experimentRunFinish: {
    method: 'POST',
    path: '/experiment-runs/{runId}/finish',
    reads: { component: 'ExperimentRun', at: [], fields: ['id', 'status'] },
  },
  pairedComparison: {
    method: 'GET',
    path: '/experiment-runs/paired-comparison',
    reads: {
      component: 'ExperimentPairedComparisonResponse',
      at: ['metrics', 'passRate'],
      fields: [
        'method',
        'n',
        'baselineMean',
        'candidateMean',
        'difference',
        'standardError',
        'ci95',
        'minimumDetectableEffect',
        'margin',
        'verdict',
      ],
      also: [
        { at: ['metrics', 'costUsd'], fields: PAIRED_MEAN_FIELDS },
        { at: ['metrics', 'latencyMs'], fields: PAIRED_MEAN_FIELDS },
      ],
    },
  },
  /** Creates or puts back the evaluator of a scorer (`evaluators.ts`); LoopTrace upserts it by name. */
  evaluator: {
    method: 'POST',
    path: '/evaluators',
    reads: {
      component: 'EvaluatorRecord',
      at: [],
      fields: ['id', 'name', 'kind', 'enabled', 'autoEnabled'],
    },
  },
  /** Every evaluator LoopTrace holds, read to find the native evaluators of past judges (#1885). */
  evaluators: {
    method: 'GET',
    path: '/evaluators',
    reads: {
      component: 'EvaluatorsListResponse',
      at: ['evaluators'],
      fields: ['id', 'name', 'kind', 'enabled', 'autoEnabled'],
    },
  },
  /**
   * Changes an evaluator (#1885): the factory sends only `{autoEnabled: false}`, to stop a past judge's native
   * evaluator from running on its own. The document gives this route no request body.
   */
  evaluatorUpdate: {
    method: 'PUT',
    path: '/evaluators/{id}',
    reads: {
      component: 'EvaluatorRecord',
      at: [],
      fields: ['id', 'name', 'kind', 'enabled', 'autoEnabled'],
    },
  },
  /** A calibration of a scorer's verdicts against the outcome of each pass (#1670). */
  calibrate: {
    method: 'POST',
    path: '/evaluators/{id}/calibrations',
    sends: {
      component: 'CalibrationRequestBody',
      fields: ['from', 'to', 'groundTruth', 'mapping', 'judgeLabels', 'truthResolution'],
    },
    reads: {
      component: 'CalibrationRecord',
      at: [],
      fields: [
        'id',
        'evaluatorId',
        'judgeModel',
        'promptHash',
        'n',
        'abstained',
        'agreement',
        'kappa',
        'kappaStandardError',
        'falsePassRate',
        'abstentionRate',
        'truncated',
      ],
    },
  },
  /**
   * Runs a native evaluator once over the given traces (#1754): `{traceIds, limit?}` in, at most `RUN_BATCH` ids a
   * call. The document gives this route no request body. Rate limited per workspace: 429 with `Retry-After`.
   * LoopTrace answers 202 with a run job to poll; the job's counts are read when it is done (#1929).
   */
  evaluatorRun: {
    method: 'POST',
    path: '/evaluators/{id}/run',
    reads: {
      status: '202',
      component: 'EvaluatorRunJob',
      at: [],
      fields: ['id', 'status'],
    },
  },
  /** The job LoopTrace answered a run with (#1754), polled until done: its status, its counts and why it failed. */
  evaluatorRunJob: {
    method: 'GET',
    path: '/evaluator-run-jobs/{id}',
    reads: {
      component: 'EvaluatorRunJob',
      at: [],
      fields: ['id', 'status', 'total', 'scored', 'skipped', 'errors', 'truncated', 'errorMessage'],
    },
  },
  /**
   * The verdicts an evaluator wrote over a period (loop-trace #105), read for a native evaluator whose calibration
   * passes (#1745). Called with `?from=&to=&label=&limit=` and `cursor` for the next page.
   */
  evaluations: {
    method: 'GET',
    path: '/evaluators/{id}/evaluations',
    reads: {
      component: 'EvaluationsListResponse',
      at: ['evaluations'],
      fields: [
        'traceId',
        'spanId',
        'label',
        'score',
        'explanation',
        'judgeModel',
        'promptHash',
        'costUsd',
        'evaluatedAt',
      ],
    },
  },
  /**
   * A person's label of a pass as a human annotation on its root span (#1890): one per span, name and annotator
   * kind, the latest write wins. The document gives the route no request body, and the factory reads only the status.
   */
  annotate: { method: 'POST', path: '/traces/{traceId}/annotations' },
  /**
   * Takes a person's annotation off again when the label is removed; goes with the delete key. The
   * route reads the annotation's key from the query (`name`, `spanId`, `annotatorKind`), never from a body.
   */
  annotationDelete: { method: 'DELETE', path: '/traces/{traceId}/annotations' },
  /**
   * The score series LoopTrace holds for every evaluator over a range (#1893), shown on the Self-improvement page.
   * Called with `?range=`; the document lists no parameter, so the factory picks its evaluator out of the answer.
   */
  scores: {
    method: 'GET',
    path: '/metrics/scores',
    reads: {
      component: 'ScoresResponse',
      at: ['scores'],
      fields: ['periodStart', 'name', 'sampleCount', 'avgScore', 'labels'],
    },
  },
  /** Creates the monitor of a configuration watch, with its webhook (#1669). */
  createMonitor: {
    method: 'POST',
    path: '/monitors',
    reads: { component: 'CreatedMonitorRecord', at: [], fields: ['id'] },
  },
  /**
   * The monitors of the workspace (#1887): `{monitors: [...]}`, a component LoopTrace names `GuardsListResponse` after
   * the alias the route had.
   */
  listMonitors: {
    method: 'GET',
    path: '/monitors',
    reads: { component: 'GuardsListResponse', at: ['monitors'], fields: ['id'] },
  },
  /** Deletes the monitor of a watch that ended (#1887). Needs a key with `observability:delete`. */
  deleteMonitor: { method: 'DELETE', path: '/monitors/{id}' },
  /**
   * The counts of a monitor over its last seconds (#1887). Called with `?window=<seconds>`, a positive integer, which
   * LoopTrace requires (400 `INVALID_WINDOW` without it); it answers `{breachCount, evaluatedCount, hasData,
   * guardExists, monitorExists, windowSeconds}`. The document lists neither (loop-trace#120), so nothing is checked.
   */
  breachWindow: { method: 'GET', path: '/monitors/{id}/breach-window' },
  /**
   * The traces that breach a monitor (#1887), `{traceIds}`, read by each `measure` pass in case a breach's webhook
   * never came. The document gives it no schema (loop-trace#120), so nothing is checked.
   */
  breaches: { method: 'GET', path: '/monitors/{id}/breaches' },
  /** The webhook deliveries of a monitor, which the doctor shows (#1887). */
  monitorDeliveries: {
    method: 'GET',
    path: '/monitors/{id}/deliveries',
    reads: {
      component: 'MonitorDeliveriesResponse',
      at: ['deliveries'],
      fields: [
        'id',
        'eventType',
        'status',
        'attempts',
        'lastResponseStatus',
        'lastError',
        'createdAt',
      ],
    },
  },
  /** Whether LoopTrace is ready, read by the repository doctor (#1894); a 2xx is ready. */
  ready: { method: 'GET', path: '/health/ready' },
  /** LoopTrace's name, version, git sha and build time, read by the repository doctor (#1894). */
  version: {
    method: 'GET',
    path: '/version',
    reads: {
      component: 'VersionResponse',
      at: [],
      fields: ['name', 'version', 'git_sha', 'built_at'],
    },
  },
} as const satisfies Record<string, TraceRoute>

/**
 * The LoopTrace the recorded OpenAPI copy (`src/test/recorded/looptrace-<gitSha>-openapi.json`) came from. The
 * document itself says only `dev`, so the version is the release it was recorded at and the sha its file name.
 */
export const RECORDED_LOOPTRACE = { version: 'develop-421be4b', gitSha: '421be4b' } as const

/**
 * The file name of the recorded copy under `src/test/recorded/`: every reader builds it from here, so a new recording
 * changes only `RECORDED_LOOPTRACE` (#1929).
 */
export const RECORDED_OPENAPI_FILE = `looptrace-${RECORDED_LOOPTRACE.gitSha}-openapi.json`

/** The path LoopTrace mounts a route at, behind the console's rewrite of `/v1/lens/*` to `/v1/*`. */
export const engineRoutePath = (path: string) => `/v1${path}`

const privateIPv4 = (host: string): boolean => {
  const [a, b] = host.split('.').map(Number) as [number, number]
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

const privateIPv6 = (host: string): boolean => host === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(host)

/** A host plain HTTP may reach: localhost, loopback or a private address, never a name DNS would resolve. */
export const privateHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost') return true
  const family = isIP(host)
  if (family === 4) return privateIPv4(host)
  return family === 6 && privateIPv6(host)
}

function parse(variable: string, value: string): URL {
  try {
    return new URL(value)
  } catch {
    throw new Error(`${variable} is not a URL`)
  }
}

/** The key and the spans that hold private code go there: `https:`, or `http:` only to a private address. */
function refuseClearText(variable: string, url: URL): void {
  if (url.protocol === 'https:') return
  if (url.protocol === 'http:' && privateHost(url.hostname)) return
  throw new Error(
    `${variable} must be https, or http only to a loopback or private address: ${url.protocol}//${url.host}`,
  )
}

function fromBase(value: string): string {
  const url = parse(BASE_VARIABLE, value)
  refuseClearText(BASE_VARIABLE, url)
  const path = url.pathname.replace(/\/+$/, '')
  if (path !== CONSOLE_PREFIX || url.search || url.hash) {
    throw new Error(
      `${BASE_VARIABLE} must end in ${CONSOLE_PREFIX}, the LoopScale Console prefix for LoopTrace: ${url.protocol}//${url.host}${url.pathname}`,
    )
  }
  return `${url.origin}${path}`
}

function fromIngest(value: string): string {
  const url = parse(INGEST_VARIABLE, value)
  refuseClearText(INGEST_VARIABLE, url)
  const ingest = `${CONSOLE_PREFIX}${TRACE_ROUTES.ingest.path}`
  if (url.pathname.replace(/\/+$/, '') !== ingest || url.search || url.hash) {
    throw new Error(
      `${INGEST_VARIABLE} must be <origin>${ingest}; set ${BASE_VARIABLE} to the base instead: ${url.protocol}//${url.host}${url.pathname}`,
    )
  }
  return `${url.origin}${CONSOLE_PREFIX}`
}

/**
 * The base every LoopTrace route is under, with no trailing slash, or undefined when tracing is off. Throws,
 * naming the variable, for a base outside the console contract. `FACTORY_TRACE_ENDPOINT`, the ingest URL, is
 * read only when the base is not set.
 */
export function traceBase(env: TraceEnv = process.env): string | undefined {
  const base = env[BASE_VARIABLE]?.trim()
  if (base) return fromBase(base)
  const ingest = env[INGEST_VARIABLE]?.trim()
  return ingest ? fromIngest(ingest) : undefined
}

/**
 * The LoopTrace an export goes to: the host of the base (with its port), or undefined when tracing is off. What the
 * factory records as sent (`trace_sent`) is tied to it, so a move to another LoopTrace sends again (#1748).
 */
export function traceDestination(env: TraceEnv = process.env): string | undefined {
  const base = traceBase(env)
  return base ? new URL(base).host : undefined
}

/** The URL of a route under the base. A parameter of the path that was not given throws. */
export function traceUrl(
  base: string,
  route: TraceRoute,
  params: Record<string, string> = {},
): string {
  const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name]
    if (value === undefined) throw new Error(`the route ${route.path} needs ${name}`)
    return encodeURIComponent(value)
  })
  return `${base}${path}`
}

/** A `DELETE` was asked for with no delete key set: it is not sent. The message names the variable to set. */
export class TraceDeleteKeyMissing extends Error {
  readonly variable = DELETE_TOKEN_VARIABLE

  constructor(route: Pick<TraceRoute, 'method'> & { path?: string }) {
    super(
      `${DELETE_TOKEN_VARIABLE} is not set, so ${route.method}${route.path ? ` ${route.path}` : ''} was not sent: the main key holds no observability:delete`,
    )
    this.name = 'TraceDeleteKeyMissing'
  }
}

/**
 * The console key a route goes with, as a bearer token: the delete key for a `DELETE` route, the main key for any
 * other, or no header when the main key is not set. A `DELETE` with no delete key throws `TraceDeleteKeyMissing`, so
 * it is never sent with the main key, which LoopTrace would refuse.
 */
export function traceHeaders(
  env: TraceEnv,
  route: Pick<TraceRoute, 'method'> & { path?: string },
): Record<string, string> {
  if (route.method === 'DELETE') {
    const token = env[DELETE_TOKEN_VARIABLE]?.trim()
    if (!token) throw new TraceDeleteKeyMissing(route)
    return { authorization: `Bearer ${token}` }
  }
  const token = env[TOKEN_VARIABLE]?.trim()
  return token ? { authorization: `Bearer ${token}` } : {}
}

/**
 * Refuses, naming the variable and never the value, a delete key that is not a console key. Called at startup
 * beside `traceBase`; an unset delete key is accepted, and only a `DELETE` then fails.
 */
export function traceDeleteKeyCheck(env: TraceEnv = process.env): void {
  const token = env[DELETE_TOKEN_VARIABLE]?.trim()
  if (token && !token.startsWith(CONSOLE_KEY_PREFIX)) {
    throw new Error(
      `${DELETE_TOKEN_VARIABLE} must be a LoopScale Console key, starting with ${CONSOLE_KEY_PREFIX}`,
    )
  }
}
