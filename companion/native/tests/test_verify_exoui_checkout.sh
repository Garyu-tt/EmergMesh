#!/usr/bin/env bash
# Local-only Git controls; no deploy key, remote, or dependency needed.
set -euo pipefail
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
guard="$script_dir/../scripts/verify_exoui_checkout.sh"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
init_repo() {
    git init -q "$1"
    git -C "$1" -c user.name=Test -c user.email=test@example.invalid \
        -c commit.gpgsign=false commit --allow-empty -qm fixture
}
expect_fail() {
    if bash "$guard" "$1" "$2" >"$tmp/guard.log" 2>&1; then
        echo "Unexpected acceptance: $3" >&2
        exit 1
    fi
    printf 'PASS reject: %s\n' "$3"
}
init_repo "$tmp/parent"
sha=$(git -C "$tmp/parent" rev-parse HEAD)
mkdir -p "$tmp/parent/empty"
mkdir -p "$tmp/parent/nested checkout"
init_repo "$tmp/parent/nested checkout"
child_sha=$(git -C "$tmp/parent/nested checkout" rev-parse HEAD)
# The nested repository must have a different commit, even in the same second.
git -C "$tmp/parent/nested checkout" -c user.name=Test -c user.email=test@example.invalid \
    -c commit.gpgsign=false commit --allow-empty -qm child
child_sha=$(git -C "$tmp/parent/nested checkout" rev-parse HEAD)
bash "$guard" "$tmp/parent/nested checkout" "$child_sha"
echo 'PASS accept exact nested checkout (space in path)'
expect_fail "$tmp/parent/nested checkout" "$sha" 'wrong commit'
expect_fail "$tmp/parent/nested checkout" '' 'empty pin'
expect_fail "$tmp/parent/nested checkout" not-a-sha 'malformed pin'
expect_fail "$tmp/parent/empty" "$sha" 'parent repository fallback'
expect_fail "$tmp/absent" "$sha" 'missing directory'
mkdir "$tmp/plain"
expect_fail "$tmp/plain" "$sha" 'directory outside repository'
git clone -q --bare "$tmp/parent" "$tmp/bare"
expect_fail "$tmp/bare" "$sha" 'bare repository with matching HEAD'
