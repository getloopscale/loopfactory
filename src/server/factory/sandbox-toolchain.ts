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
}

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
