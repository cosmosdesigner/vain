#!/bin/sh
set -eu

usage() {
  echo "Usage: $0 [--offline] [--sdk] [--prefix DIR]" >&2
  exit 2
}

offline=""
sdk=0
prefix=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --offline) offline="--offline" ;;
    --sdk) sdk=1 ;;
    --prefix)
      [ "$#" -ge 2 ] || usage
      shift
      prefix=$1
      ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
  shift
done

command -v node >/dev/null 2>&1 || { echo "Install Node.js >=24 first." >&2; exit 1; }
node -e 'if (Number(process.versions.node.split(".")[0]) < 24) process.exit(1)' ||
  { echo "Vain requires Node.js >=24 (found $(node --version))." >&2; exit 1; }
command -v pnpm >/dev/null 2>&1 || { echo "Install pnpm first: https://pnpm.io/installation" >&2; exit 1; }
command -v shasum >/dev/null 2>&1 || { echo "shasum is required to verify the release." >&2; exit 1; }

release_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
(cd "$release_dir" && shasum -a 256 -c SHA256SUMS)

vain_tarball=$(find "$release_dir" -maxdepth 1 -type f -name 'vain-[0-9]*.tgz' ! -name 'vain-sdk-*.tgz' -print)
[ -n "$vain_tarball" ] || { echo "Missing vain package tarball in $release_dir." >&2; exit 1; }
[ "$(printf '%s\n' "$vain_tarball" | wc -l | tr -d ' ')" -eq 1 ] || { echo "Multiple Vain package tarballs found; use one release directory." >&2; exit 1; }
vain_filename=${vain_tarball##*/}
awk -v file="$vain_filename" '$2 == file { found=1 } END { exit !found }' "$release_dir/SHA256SUMS" || { echo "Vain package is not listed in SHA256SUMS." >&2; exit 1; }
version=$(tar -xOf "$vain_tarball" package/package.json | node -e '
  let input = ""; process.stdin.on("data", chunk => input += chunk);
  process.stdin.on("end", () => {
    const pkg = JSON.parse(input);
    if (pkg.name !== "vain" || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(pkg.version)) process.exit(1);
    process.stdout.write(pkg.version);
  });
') || { echo "Could not read the Vain release version." >&2; exit 1; }

if [ -z "$prefix" ]; then
  prefix="${HOME:?}/.local/vain/$version"
elif [ "${prefix#/}" = "$prefix" ]; then
  mkdir -p "$prefix"
  prefix="$(CDPATH= cd -- "$prefix" && pwd)"
else
  mkdir -p "$prefix"
  prefix="$(CDPATH= cd -- "$prefix" && pwd)"
fi
set -- --dir "$prefix" add --ignore-scripts $offline "$vain_tarball"
if [ "$sdk" -eq 1 ]; then
  sdk_tarball=$(find "$release_dir" -maxdepth 1 -type f -name 'vain-sdk-[0-9]*.tgz' -print)
  [ -n "$sdk_tarball" ] || { echo "Missing SDK package tarball; remove --sdk or provide the SDK artifact." >&2; exit 1; }
  [ "$(printf '%s\n' "$sdk_tarball" | wc -l | tr -d ' ')" -eq 1 ] || { echo "Multiple SDK package tarballs found; use one release directory." >&2; exit 1; }
  sdk_filename=${sdk_tarball##*/}
  awk -v file="$sdk_filename" '$2 == file { found=1 } END { exit !found }' "$release_dir/SHA256SUMS" || { echo "SDK package is not listed in SHA256SUMS." >&2; exit 1; }
  set -- "$@" "$sdk_tarball"
fi
cd "$release_dir"
pnpm "$@"
echo "Installed Vain $version."
echo "Run: $prefix/node_modules/.bin/vain --version"
echo "Add $prefix/node_modules/.bin to PATH to use 'vain' directly."
