#!/bin/sh
set -eu

usage() {
  echo "Usage: $0 [--offline] [--sdk] [--prefix DIR] [--uninstall]" >&2
  exit 2
}

offline=""
sdk=0
prefix=""
uninstall=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --offline) offline="--offline" ;;
    --sdk) sdk=1 ;;
    --uninstall) uninstall=1 ;;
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
release_dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
entry() {
  printf '%s' "$report" | node -e '
    const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const value = data[process.argv[1]]?.[process.argv[2]];
    if (!value) process.exit(1); process.stdout.write(value);
  ' "$1" "$2"
}
if [ -z "$prefix" ]; then
  prefix="${HOME:?}/.local/vain/current"
fi
case "$prefix" in /*) ;; *) prefix="$PWD/$prefix" ;; esac
[ "$uninstall" -eq 1 ] || report=$(node "$release_dir/release-artifacts.mjs" verify "$release_dir")
[ "$uninstall" -eq 1 ] || (umask 077; mkdir -p "$prefix")
prefix=$(CDPATH= cd -P "$prefix" && pwd)
marker="$prefix/.vain-install"
[ ! -L "$marker" ] || { echo "Refusing an aliased Vain install marker." >&2; exit 1; }
if [ "$uninstall" -eq 1 ]; then
  [ -f "$marker" ] && [ "$(cat "$marker")" = "vain:pnpm" ] ||
    { echo "Not a managed Vain installation." >&2; exit 1; }
  set -- vain
  if [ -f "$prefix/node_modules/@vain/sdk/package.json" ]; then set -- "$@" @vain/sdk; fi
  npm_config_ignore_scripts=true npm_config_offline=true pnpm --dir "$prefix" remove "$@"
  echo "Uninstalled Vain; user state was not removed."
  exit 0
fi
version=$(entry vain version)
vain_tarball=$(entry vain path)
if [ -f "$marker" ]; then
  [ "$(cat "$marker")" = "vain:pnpm" ] || { echo "Not a managed Vain installation." >&2; exit 1; }
else
  [ -z "$(ls -A "$prefix")" ] || { echo "Choose a new or empty installation prefix." >&2; exit 1; }
  (umask 077; set -C; printf '%s\n' 'vain:pnpm' > "$marker")
fi
set -- --dir "$prefix" add --ignore-scripts $offline "$vain_tarball"
if [ "$sdk" -eq 1 ]; then
  sdk_tarball=$(entry sdk path) || { echo "Missing SDK package tarball." >&2; exit 1; }
  set -- "$@" "$sdk_tarball"
fi
cd "$release_dir"
pnpm "$@"
echo "Installed or upgraded Vain $version; user state was not changed."
echo "Run: $prefix/node_modules/.bin/vain --version"
echo "Add $prefix/node_modules/.bin to PATH to use 'vain' directly."
