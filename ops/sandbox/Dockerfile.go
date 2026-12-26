# The default sandbox image plus a Go toolchain, `task` and `golangci-lint`, for the repositories written in Go. It is
# built on top of the default image (docker-sandbox.ts passes it as BASE), so everything else is the same and the
# egress rules are the same, plus proxy.golang.org and sum.golang.org with no credential (imageEgress in sandbox.ts).
# The versions are the ones sandbox-toolchain.ts names. A repository whose go.mod or go.work declares a newer Go gets
# it through the module proxy (GOTOOLCHAIN=auto), checked against the checksum database like any module.
# The settings are written with `go env -w`, so a child started with only PATH and HOME, and an E2B sandbox, which
# ignores ENV, see them too. GOPROXY has no `direct`: a module never comes from github.com, whose rule may carry the
# factory's credential.
ARG BASE=aifactory-sandbox:5
FROM ${BASE}
ARG GO_VERSION=1.25.5
ARG TASK_VERSION=3.44.0
ARG GOLANGCI_LINT_VERSION=2.5.0
USER root
RUN curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-$(dpkg --print-architecture).tar.gz" | tar -C /usr/local -xz \
 && ln -s /usr/local/go/bin/go /usr/local/bin/go \
 && ln -s /usr/local/go/bin/gofmt /usr/local/bin/gofmt
USER node
RUN go env -w GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org GOTOOLCHAIN=auto \
      GOMODCACHE=/cache/go/mod GOCACHE=/cache/go/build GOBIN=/usr/local/bin \
 && GOMODCACHE=/tmp/go-mod GOCACHE=/tmp/go-build go install "github.com/go-task/task/v3/cmd/task@v${TASK_VERSION}" \
 && GOMODCACHE=/tmp/go-mod GOCACHE=/tmp/go-build go install "github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v${GOLANGCI_LINT_VERSION}" \
 && chmod -R u+w /tmp/go-mod && rm -rf /tmp/go-mod /tmp/go-build
