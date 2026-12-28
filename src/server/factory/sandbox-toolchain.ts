/**
 * The toolchain the sandbox image carries, one place for the Docker image and the E2B template, which are
 * both built from ops/sandbox/Dockerfile.
 */
export const SANDBOX_TOOLCHAIN = {
  node: '22.23.5',
  pnpm: '12.8.1',
  /** The headers are the ones of the image's own Node, in this directory, so node-gyp downloads nothing. */
  nodeHeaders: '22.23.5',
  nodeHeadersDir: '/usr/local',
  /** The `go` image (ops/sandbox/Dockerfile.go): its Go, and the `task`, `golangci-lint`, `helm`, `helmfile`,
   * `promtool`, helm-unittest, `trufflehog` and envtest binaries it installs. */
  go: '1.26.12',
  task: '3.44.0',
  golangciLint: '2.12.2',
  /** The helm getloopscale/loop-runtime pins in infra/tools/tools.lock: its tests run it. */
  helm: '3.22.1',
  /** The trufflehog getloopscale/loop-runtime's CI pins (.github/actions/test-prerequisites): two of its tests run it. */
  trufflehog: '3.97.4',
  /** The Kubernetes of the envtest binaries getloopscale/loop-runtime's CI pins (ci.yml): its operators suite starts them. */
  envtest: '1.34.1',
  /** The helmfile getloopscale/loop-runtime pins in infra/tools/tools.lock: its chart tests render the staging Helmfile. */
  helmfile: '1.8.7',
  /** The promtool getloopscale/loop-runtime pins in infra/tools/test-tools.lock: its chart tests evaluate queries with it. */
  promtool: '2.55.1',
  /** The helm-unittest getloopscale/loop-runtime's CI pins (ci.yml): it runs the charts' own suites. */
  helmUnittest: '1.3.0',
}

/** The module proxy and checksum database the `go` image is set to use, the only Go domains it may reach. */
export const GO_PROXY = 'proxy.golang.org'
/**
 * The proxy Go asks after GO_PROXY fails. GO_PROXY answers a large zip with a redirect to storage.googleapis.com,
 * which the allowlist never holds (it is all of Google Cloud Storage, a place to upload a checkout to), and this one
 * serves the zip itself. What it serves is still checked against GO_SUMDB, and a GOPRIVATE module never reaches it.
 */
export const GO_PROXY_FALLBACK = 'goproxy.cn'
export const GO_SUMDB = 'sum.golang.org'

/**
 * The word lists loopzero's `loopcode` english-only check (apps/loopcode/tools/english-only-detectors.mjs) reads: its
 * verdict depends on which of these paths the image holds. The image installs the same two packages as loopzero's CI
 * runner (`wamerican wbrazilian`), which provide the paths in SANDBOX_DICTIONARY_PROVIDES; the rest must be absent.
 */
export const CHECKER_DICTIONARY_PATHS = [
  '/usr/share/dict/american-english',
  '/usr/share/dict/words',
  '/usr/share/hunspell/en_US.dic',
  '/usr/share/dict/brazilian',
  '/usr/share/dict/portuguese',
  '/usr/share/hunspell/pt_BR.dic',
]
/** What each package provides among those paths (Debian bookworm). NOT yet compared with the CI runner's listing. */
export const SANDBOX_DICTIONARY_PROVIDES: Record<string, string[]> = {
  wamerican: ['/usr/share/dict/american-english', '/usr/share/dict/words'],
  wbrazilian: ['/usr/share/dict/brazilian'],
}
export const SANDBOX_DICTIONARY_PACKAGES = Object.keys(SANDBOX_DICTIONARY_PROVIDES)
export const SANDBOX_DICTIONARY_PRESENT = CHECKER_DICTIONARY_PATHS.filter((path) =>
  Object.values(SANDBOX_DICTIONARY_PROVIDES).some((paths) => paths.includes(path)),
)
