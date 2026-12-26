# The default sandbox image plus a Go toolchain, `task` and `golangci-lint`, for the repositories written in Go. It is
# built on top of the default image (docker-sandbox.ts passes it as BASE), so everything else is the same and the
# egress rules are the same, plus proxy.golang.org, goproxy.cn and sum.golang.org with no credential (imageEgress in
# sandbox.ts). proxy.golang.org serves a large zip or a toolchain from storage.googleapis.com, which the allowlist
# never holds (it is all of Google Cloud Storage), so GOPROXY moves on to goproxy.cn after any error (`|`, where `,`
# would move on only after a 404 or 410); sum.golang.org still checks what either serves.
# The versions are the ones sandbox-toolchain.ts names, at least as new as the Go the enabled repositories declare.
# The settings are written with `go env -w`, so a child started with only PATH and HOME, and an E2B sandbox, which
# ignores ENV, see them too. GOPROXY has no `direct`: a module never comes from github.com, whose rule may carry the
# factory's credential.
ARG BASE=aifactory-sandbox:5
FROM ${BASE}
ARG GO_VERSION=1.26.12
ARG TASK_VERSION=3.44.0
ARG GOLANGCI_LINT_VERSION=2.12.2
USER root
RUN curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-$(dpkg --print-architecture).tar.gz" | tar -C /usr/local -xz \
 && ln -s /usr/local/go/bin/go /usr/local/bin/go \
 && ln -s /usr/local/go/bin/gofmt /usr/local/bin/gofmt
USER node
RUN go env -w GOPROXY='https://proxy.golang.org|https://goproxy.cn' GOSUMDB=sum.golang.org GOTOOLCHAIN=auto \
      GOMODCACHE=/cache/go/mod GOCACHE=/cache/go/build GOBIN=/usr/local/bin \
 && GOMODCACHE=/tmp/go-mod GOCACHE=/tmp/go-build go install "github.com/go-task/task/v3/cmd/task@v${TASK_VERSION}" \
 && GOMODCACHE=/tmp/go-mod GOCACHE=/tmp/go-build go install "github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v${GOLANGCI_LINT_VERSION}" \
 && chmod -R u+w /tmp/go-mod && rm -rf /tmp/go-mod /tmp/go-build
