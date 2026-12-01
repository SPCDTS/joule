#!/bin/sh
# Input: lockfile-built, self-contained CJS (including the optional native driver).
# Output: an empty staging directory populated only with the receiver allowlist.
set -eu
cp runner/dist/reverse-mcp-bridge.cjs deploy/cua/cua-directory-bridge.service deploy/cua/ci/android-managed.env "$1/"
cp deploy/android/Caddyfile.inc "$1/android-route.caddy"
