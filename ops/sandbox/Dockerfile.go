# The default sandbox image plus a Go toolchain, `task`, `golangci-lint`, `helm`, `trufflehog` and the envtest binaries, for the repositories written in Go. It is
# built on top of the default image (docker-sandbox.ts passes it as BASE), so everything else is the same and the
# egress rules are the same, plus proxy.golang.org, goproxy.cn and sum.golang.org with no credential (imageEgress in
# sandbox.ts). proxy.golang.org serves a large zip or a toolchain from storage.googleapis.com, which the allowlist
# never holds (it is all of Google Cloud Storage), so GOPROXY moves on to goproxy.cn after any error (`|`, where `,`
# would move on only after a 404 or 410); sum.golang.org still checks what either serves.
# helm is there because a Go repository's tests may run it (getloopscale/loop-runtime's do) and get.helm.sh is not on
# the allowlist; its archive is checked against the SHA-256 loop-runtime's infra/tools/tools.lock gives. trufflehog and
# the envtest binaries (etcd, kube-apiserver, kubectl) are there for the same reason, with the versions and hashes
# loop-runtime's CI pins (the SHA-256 of trufflehog's checksums file, the SHA-512 of controller-tools' envtest index).
# The envtest binaries go to /usr/local/kubebuilder/bin, where envtest looks when KUBEBUILDER_ASSETS is not set.
# kube-apiserver there is a wrapper that adds --advertise-address=127.0.0.1 when the caller set none: an E2B sandbox's
# only route is link-local, which kube-apiserver will not advertise, so a control plane would never start.
# The versions are the ones sandbox-toolchain.ts names, at least as new as the Go the enabled repositories declare.
# The settings are written with `go env -w`, so a child started with only PATH and HOME, and an E2B sandbox, which
# ignores ENV, see them too. GOPROXY has no `direct`: a module never comes from github.com, whose rule may carry the
# factory's credential.
ARG BASE=aifactory-sandbox:5
FROM ${BASE}
ARG GO_VERSION=1.26.12
ARG TASK_VERSION=3.44.0
ARG GOLANGCI_LINT_VERSION=2.12.2
ARG HELM_VERSION=3.22.1
ARG HELM_SHA256_AMD64=896cf63684a42a723d61c980369d6e588330927deb13676ca0d85006dd6da0ea
ARG HELM_SHA256_ARM64=4c29e286b279d170fa048ddfc3e4e83dcd069ca9c52102766ba672d7149e694d
ARG TRUFFLEHOG_VERSION=3.97.4
ARG TRUFFLEHOG_SHA256_AMD64=dc24007c2f233bd61c05beabeb44aa27ea9b43288166279209abe0458c5ce76b
ARG TRUFFLEHOG_SHA256_ARM64=7e65e771d2a247964056aa5edba0f8ae3945895e5dce867fe0ffbc7b0128239a
ARG ENVTEST_K8S_VERSION=1.34.1
ARG ENVTEST_SHA512_AMD64=c5e7c237ae18a8c65d0df1214b864ecd19aa9ff4f1383dbd477c202546d778c0f74efe15750ec38f57d8de26ba17cd62f404446cdd3c975399a5d4589de35cdd
ARG ENVTEST_SHA512_ARM64=bf13d2456183e66d084e28e1c9eed6a408fb77a06d8d1fd0461a7d9bc0c90b63d29ea67870b28f80d1f992acb026007d6f43987753c859c81d6a78bc1ca2c903
USER root
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in amd64) sum="$HELM_SHA256_AMD64" ;; arm64) sum="$HELM_SHA256_ARM64" ;; *) exit 1 ;; esac \
 && curl -fsSL -o /tmp/helm.tgz "https://get.helm.sh/helm-v${HELM_VERSION}-linux-${arch}.tar.gz" \
 && echo "${sum}  /tmp/helm.tgz" | sha256sum -c - \
 && tar -C /usr/local/bin --strip-components=1 -xzf /tmp/helm.tgz "linux-${arch}/helm" \
 && rm /tmp/helm.tgz \
 && helm version --short
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in amd64) sum="$TRUFFLEHOG_SHA256_AMD64" ;; arm64) sum="$TRUFFLEHOG_SHA256_ARM64" ;; *) exit 1 ;; esac \
 && curl -fsSL -o /tmp/trufflehog.tgz "https://github.com/trufflesecurity/trufflehog/releases/download/v${TRUFFLEHOG_VERSION}/trufflehog_${TRUFFLEHOG_VERSION}_linux_${arch}.tar.gz" \
 && echo "${sum}  /tmp/trufflehog.tgz" | sha256sum -c - \
 && tar -C /usr/local/bin -xzf /tmp/trufflehog.tgz trufflehog \
 && rm /tmp/trufflehog.tgz \
 && trufflehog --version
RUN arch="$(dpkg --print-architecture)" \
 && case "$arch" in amd64) sum="$ENVTEST_SHA512_AMD64" ;; arm64) sum="$ENVTEST_SHA512_ARM64" ;; *) exit 1 ;; esac \
 && curl -fsSL -o /tmp/envtest.tgz "https://github.com/kubernetes-sigs/controller-tools/releases/download/envtest-v${ENVTEST_K8S_VERSION}/envtest-v${ENVTEST_K8S_VERSION}-linux-${arch}.tar.gz" \
 && echo "${sum}  /tmp/envtest.tgz" | sha512sum -c - \
 && mkdir -p /tmp/envtest /usr/local/kubebuilder/bin \
 && tar -C /tmp/envtest -xzf /tmp/envtest.tgz \
 && for binary in etcd kube-apiserver kubectl; do install -m 0755 "/tmp/envtest/controller-tools/envtest/$binary" "/usr/local/kubebuilder/bin/$binary"; done \
 && rm -rf /tmp/envtest /tmp/envtest.tgz \
 && mv /usr/local/kubebuilder/bin/kube-apiserver /usr/local/kubebuilder/bin/kube-apiserver.real \
 && printf '%s\n' '#!/bin/sh' \
      'for arg in "$@"; do case "$arg" in --advertise-address|--advertise-address=*) exec /usr/local/kubebuilder/bin/kube-apiserver.real "$@" ;; esac; done' \
      'exec /usr/local/kubebuilder/bin/kube-apiserver.real --advertise-address=127.0.0.1 "$@"' \
      > /usr/local/kubebuilder/bin/kube-apiserver \
 && chmod 0755 /usr/local/kubebuilder/bin/kube-apiserver \
 && /usr/local/kubebuilder/bin/kube-apiserver --version
RUN curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-$(dpkg --print-architecture).tar.gz" | tar -C /usr/local -xz \
 && ln -s /usr/local/go/bin/go /usr/local/bin/go \
 && ln -s /usr/local/go/bin/gofmt /usr/local/bin/gofmt
USER node
RUN go env -w GOPROXY='https://proxy.golang.org|https://goproxy.cn' GOSUMDB=sum.golang.org GOTOOLCHAIN=auto \
      GOMODCACHE=/cache/go/mod GOCACHE=/cache/go/build GOBIN=/usr/local/bin \
 && GOMODCACHE=/tmp/go-mod GOCACHE=/tmp/go-build go install "github.com/go-task/task/v3/cmd/task@v${TASK_VERSION}" \
 && GOMODCACHE=/tmp/go-mod GOCACHE=/tmp/go-build go install "github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v${GOLANGCI_LINT_VERSION}" \
 && chmod -R u+w /tmp/go-mod && rm -rf /tmp/go-mod /tmp/go-build
