#!/bin/sh
set -eu

# Only provision GitHub's Ubuntu image. Developers supply their own PostgreSQL 17.
case "${GITHUB_ACTIONS:-}:${ImageOS:-}" in
  true:ubuntu*) ;;
  *) exit 0 ;;
esac

bin=/usr/lib/postgresql/17/bin
if [ -x "$bin/initdb" ] && [ -x "$bin/pg_ctl" ] && [ -x "$bin/pg_dump" ] && [ -x "$bin/pg_restore" ]; then
  exit 0
fi

sudo apt-get update
if ! apt-cache show postgresql-17 >/dev/null 2>&1; then
  sudo apt-get install -y postgresql-common
  sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
fi

# The workflow's service already owns port 5432. Only install the binaries.
sudo mkdir -p /etc/postgresql-common/createcluster.d
echo 'create_main_cluster = false' | sudo tee /etc/postgresql-common/createcluster.d/ci.conf
sudo apt-get install -y --no-install-recommends postgresql-17
