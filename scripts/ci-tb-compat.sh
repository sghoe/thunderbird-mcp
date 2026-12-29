#!/usr/bin/env bash
# CI only (Ubuntu): downloads Thunderbird for TB_CHANNEL (stable, beta or esr),
# builds the XPI and runs test/native/compat-check.cjs, which installs it in a
# fresh profile and asks its MCP server for the tool list over HTTP.
#
# Writes ${RUNNER_TEMP}/tb-compat-${TB_CHANNEL}.json. With
# EXIT_ON_FAILURE=false a failure is only recorded there.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
: "${TB_CHANNEL:?}" "${RUNNER_TEMP:?}"
export TB_VERSION=""
export TB_COMPAT_RESULT="${RUNNER_TEMP}/tb-compat-${TB_CHANNEL}.json"

fail_infra() {
  node test/native/compat-check.cjs --infra-failure "$1" || exit $?
  exit 0
}

sudo apt-get update -qq || fail_infra "apt-get update failed"
sudo apt-get install -y -qq bzip2 curl jq libdbus-glib-1-2 libgtk-3-0 libx11-xcb1 libxt6 xvfb xz-utils \
  || fail_infra "failed to install Thunderbird runtime dependencies"
if ! ldconfig -p | grep -q 'libasound.so.2'; then
  sudo apt-get install -y -qq libasound2t64 \
    || sudo apt-get install -y -qq libasound2 \
    || fail_infra "failed to install libasound"
fi

node scripts/build-xpi.cjs || fail_infra "scripts/build-xpi.cjs failed"

case "$TB_CHANNEL" in
  stable) version_key="LATEST_THUNDERBIRD_VERSION" ;;
  beta) version_key="LATEST_THUNDERBIRD_DEVEL_VERSION" ;;
  esr) version_key="THUNDERBIRD_ESR" ;;
  *) fail_infra "unsupported Thunderbird channel: ${TB_CHANNEL}" ;;
esac
tb_json="$(curl -fsSL https://product-details.mozilla.org/1.0/thunderbird_versions.json)" \
  || fail_infra "failed to fetch Thunderbird product details"
TB_VERSION="$(printf '%s' "$tb_json" | jq -er --arg key "$version_key" '.[$key] // empty')" \
  || fail_infra "Thunderbird version key ${version_key} was missing"
if [[ ! "$TB_VERSION" =~ ^[0-9]+(\.[0-9]+)*([ab][0-9]+|esr)?$ ]]; then
  fail_infra "unexpected Thunderbird version format"
fi

install_dir="${RUNNER_TEMP}/thunderbird-${TB_CHANNEL}"
archive="${install_dir}.tar.xz"
echo "Downloading Thunderbird ${TB_CHANNEL} ${TB_VERSION}"
if ! curl -fL "https://download.mozilla.org/?product=thunderbird-${TB_VERSION}-SSL&os=linux64&lang=en-US" -o "$archive"; then
  echo "::warning::download.mozilla.org failed; trying archive.mozilla.org"
  curl -fL "https://archive.mozilla.org/pub/thunderbird/releases/${TB_VERSION}/linux-x86_64/en-US/thunderbird-${TB_VERSION}.tar.xz" -o "$archive" \
    || fail_infra "failed to download Thunderbird ${TB_CHANNEL} ${TB_VERSION}"
fi
mkdir -p "$install_dir" || fail_infra "failed to create Thunderbird install directory"
tar -xf "$archive" -C "$install_dir" --strip-components=1 \
  || fail_infra "failed to unpack Thunderbird ${TB_CHANNEL} ${TB_VERSION}"

export THUNDERBIRD_BIN="${install_dir}/thunderbird"
[ -x "$THUNDERBIRD_BIN" ] || fail_infra "Thunderbird binary was not executable"
xvfb-run --auto-servernum node test/native/compat-check.cjs
