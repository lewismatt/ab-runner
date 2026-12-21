#!/bin/sh
# Install a verified GitHub Release for the current user.
set -eu

repo=https://github.com/lewismatt/ab-runner
prefix=${AB_RUNNER_PREFIX:-"$HOME/.local"}
version=${1:-latest}
if [ "$#" -gt 1 ]; then
  echo 'Usage: install.sh [latest|vX.Y.Z]' >&2
  exit 2
fi
if [ "$version" = latest ]; then
  release=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$repo/releases/latest")
  version=${release##*/}
fi
version=${version#v}
if ! printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
  echo "Invalid release version: $version" >&2
  exit 2
fi

base=${AB_RUNNER_RELEASE_BASE:-"$repo/releases/download/v$version"}
archive=ab-runner-$version.tar.gz
mkdir -p "$prefix/lib/ab-runner" "$prefix/bin"
prefix=$(cd "$prefix" && pwd -P)
destination=$prefix/lib/ab-runner/$version
stage=$(mktemp -d "$prefix/lib/ab-runner/.install.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM

curl -fsSL "$base/$archive" -o "$stage/$archive"
curl -fsSL "$base/$archive.sha256" -o "$stage/$archive.sha256"
# Require the checksum to name exactly the downloaded archive.
expected=$(sha256sum "$stage/$archive" | cut -d ' ' -f 1)
if [ "$(cat "$stage/$archive.sha256")" != "$expected  $archive" ]; then
  echo 'Checksum does not match the release archive.' >&2
  exit 1
fi
printf '%s: SHA256 OK\n' "$archive"

mkdir "$stage/tree"
tar -xzf "$stage/$archive" -C "$stage/tree"
if [ "$("$stage/tree/runner/src/main.mjs" --version)" != "$version" ]; then
  echo 'Archive version does not match the requested release.' >&2
  exit 1
fi
# Release versions are immutable. A repeat install just selects the same version.
if [ ! -e "$destination" ]; then
  mv -T "$stage/tree" "$destination"
fi
if [ "$("$destination/runner/src/main.mjs" --version)" != "$version" ]; then
  echo "Existing installation at $destination is invalid." >&2
  exit 1
fi
ln -sfnT "$destination/runner/src/main.mjs" "$prefix/bin/ab-runner"
printf 'Installed ab-runner %s at %s\nAdd %s/bin to PATH if needed.\n' "$version" "$destination" "$prefix"
