/**
 * The E2B template the factory's sandboxes start from, built from ops/sandbox/Dockerfile by
 * `pnpm e2b:template` (src/server/ops/build-e2b-template.ts). The tag moves with the Dockerfile, so a sandbox never starts from an
 * image older than the code that expects it.
 */
export const E2B_TEMPLATE = 'loopfactory-sandbox:6'

/**
 * What each sandbox gets. A run builds and tests a pnpm monorepo, which needs about what the Docker
 * provider gives a container (3 CPUs, 5 GB); E2B's free plan allows up to 8 vCPUs and 8 GiB.
 */
export const E2B_TEMPLATE_RESOURCES = { cpuCount: 4, memoryMB: 8192 }

/** The same template with a headless browser, built from ops/sandbox/Dockerfile.browser, for the repositories that chose it. */
export const E2B_BROWSER_TEMPLATE = 'loopfactory-sandbox-browser:1'

/**
 * The same template with a Go toolchain, `task` and `golangci-lint`, built from ops/sandbox/Dockerfile.go by
 * `pnpm e2b:template --go`, for the repositories that chose the go image.
 */
export const E2B_GO_TEMPLATE = 'loopfactory-sandbox-go:7'
