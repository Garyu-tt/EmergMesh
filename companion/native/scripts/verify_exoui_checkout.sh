#!/usr/bin/env bash
# The private dependency must be a working tree at its exact gitlink.
set -euo pipefail
if [[ $# != 2 ]]; then
    echo "Usage: verify_exoui_checkout.sh PATH EXPECTED_SHA" >&2
    exit 1
fi
dep=$1
expected=$2
if [[ ! "$expected" =~ ^[0-9a-f]{40}$ ]]; then
    echo '::error::Invalid pinned ExoUI gitlink' >&2
    exit 1
fi
inside=$(git -C "$dep" rev-parse --is-inside-work-tree)
prefix=$(git -C "$dep" rev-parse --show-prefix)
actual=$(git -C "$dep" rev-parse --verify HEAD)
if [[ "$inside" != true || -n "$prefix" || "$actual" != "$expected" ]]; then
    echo '::error::ExoUI checkout does not match the pinned gitlink working tree' >&2
    exit 1
fi
