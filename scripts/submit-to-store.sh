#!/usr/bin/env bash
# Submit packed plugins to the harness-control plugin store (harness-control#3287).
#
#   submit-to-store.sh <dir>     with <dir>/<package directory under packages/>/<file>.tgz
#
# Env: HC_PLUGIN_STORE_URL (the console's base URL), HC_PLUGIN_STORE_KEY (this repo's ingest key), GITHUB_SHA,
# and BEFORE (main's previous commit). A version arrives as "available": an admin rolls it out in the console.
#
# The job fails for a package changed in this push whose version is already stored (raise the version), and for any
# other refusal. A package the store does not know, or a security-tier one, is skipped with a note.
set -euo pipefail
out="${1:?usage: submit-to-store.sh <dir>}"
if [ -z "${HC_PLUGIN_STORE_URL:-}" ] || [ -z "${HC_PLUGIN_STORE_KEY:-}" ]; then
  echo "::warning::nothing submitted: set the variable HC_PLUGIN_STORE_URL and the secret HC_PLUGIN_STORE_KEY"
  exit 0
fi
case "$HC_PLUGIN_STORE_URL" in
  https://* | http://127.0.0.1:* | http://localhost:*) ;;
  *) echo "::error::HC_PLUGIN_STORE_URL must be https: the key is sent to it"; exit 1 ;;
esac

# Did this push change what the package ships? Tests and Markdown alone do not need a new version.
changed() {
  [[ "${BEFORE:-}" =~ ^[0-9a-f]{40}$ && ! "$BEFORE" =~ ^0+$ ]] || return 1
  [ -n "$(git diff --name-only "$BEFORE" "$GITHUB_SHA" -- "packages/$1" ":(exclude)packages/$1/tests" ':(exclude)*.md')" ]
}

failed=0
shopt -s nullglob
tarballs=("$out"/*/*.tgz)
[ "${#tarballs[@]}" -gt 0 ] || { echo "::error::no tarball under $out"; exit 1; }
body="$(mktemp)"
for tgz in "${tarballs[@]}"; do
  dir="$(basename "$(dirname "$tgz")")"
  sha256="$(sha256sum "$tgz" | cut -d' ' -f1)"
  status="$(curl -sS --retry 3 --max-time 120 -o "$body" -w '%{http_code}' \
    -H "Authorization: Bearer $HC_PLUGIN_STORE_KEY" \
    -F "file=@$tgz" -F "sha256=$sha256" -F "commit=$GITHUB_SHA" \
    "${HC_PLUGIN_STORE_URL%/}/api/admin/plugin-store/upload")" || status=000
  code="$(jq -r '.detail.code? // empty' "$body" 2>/dev/null || true)"
  case "$status:$code" in
    201:*) echo "::notice::$dir: stored $(jq -r '.version.name + "@" + .version.version' "$body"); roll it out in the console" ;;
    200:*) echo "$dir: already stored" ;;
    409:version_exists)
      if changed "$dir"; then
        echo "::error::$dir changed but its version is already in the store: raise the version"; failed=1
      else
        echo "$dir: this version is already stored"
      fi ;;
    422:unknown_package) echo "::warning::$dir: not registered in the plugin store; an admin registers it once" ;;
    403:security_tier_admin_only) echo "::notice::$dir: security tier, an admin uploads it" ;;
    *) echo "::error::$dir: refused (HTTP $status) $(head -c 500 "$body" 2>/dev/null)"; failed=1 ;;
  esac
done
rm -f "$body"
exit "$failed"
