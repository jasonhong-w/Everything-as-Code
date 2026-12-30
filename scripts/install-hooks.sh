#!/bin/sh
# Configure the repository to use the checked-in secret-scanning hooks.
# Idempotent; offline; never downloads or installs gitleaks.
set -u

if [ "${CI:-}" = "1" ] || [ "${CI:-}" = "true" ]; then
  exit 0
fi

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$root" || exit 0

if [ ! -x "$root/.githooks/pre-commit" ]; then
  printf 'install-hooks: .githooks/pre-commit is missing or not executable\n' >&2
  exit 1
fi

if ! git config core.hooksPath .githooks; then
  printf 'install-hooks: failed to set core.hooksPath\n' >&2
  exit 1
fi

printf 'install-hooks: enabled .githooks/pre-commit (core.hooksPath=.githooks)\n'
printf 'install-hooks: disable with: git config --unset core.hooksPath\n'
