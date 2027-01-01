#!/bin/sh
# PROPOSTA — artefacto para o OPERADOR correr na VM descartável, ANTES do
# piloto live tests/runtime-pilot.mjs (ver runtime-pilot.md).
#
# Uso (source; nunca executar diretamente):
#   source scripts/runtime-pilot-env.sh <candidate-workspace>
#
# <candidate-workspace>: árvore compilada do candidato, com tests/runtime-pilot.mjs
# e build/. Fail-closed: qualquer pré-verificação falha e NADA é exportado.
# Este script NÃO contacta rede, NÃO cria o ledger, NÃO executa o piloto,
# NÃO prova egress (ISOLATION_REF/BUILD_REF são evidência do operador) e
# NUNCA altera a origem do candidato.
#
# Nota: ao contrário de scripts executáveis (ex.: install-release.sh com
# "set -eu"), aqui não se usa set -e/-u para não mudar as opções do shell
# do operador que faz source; o fail-closed é explícito em cada passo.

fail() {
  echo "runtime-pilot-env: FAIL: $1" >&2
}

# Detetar source vs execução (idioma portável). Se executado, não fazer nada
# além de instruir o operador.
(return 0 2>/dev/null) && sourced=1 || sourced=0
if [ "$sourced" -ne 1 ]; then
  echo "This file must be sourced, not executed:" >&2
  echo "  source scripts/runtime-pilot-env.sh <candidate-workspace>" >&2
  exit 0
fi

# ---- Argumento: workspace candidato ---------------------------------------

[ "$#" -ge 1 ] && [ -n "$1" ] || { fail "usage: source scripts/runtime-pilot-env.sh <candidate-workspace>"; return 2; }
case "$1" in
  /*) CANDIDATE=$1 ;;
  *) CANDIDATE=$PWD/$1 ;;
esac
CANDIDATE=$(CDPATH= cd -P "$CANDIDATE" 2>/dev/null && pwd) ||
  { fail "candidate workspace not found: $1"; return 2; }
[ -f "$CANDIDATE/tests/runtime-pilot.mjs" ] ||
  { fail "missing $CANDIDATE/tests/runtime-pilot.mjs"; return 2; }
[ -d "$CANDIDATE/build" ] ||
  { fail "missing $CANDIDATE/build/"; return 2; }

# ---- Pré-verificações (fail-closed) ---------------------------------------

# O 'attempt' live com sandbox-exec exige darwin.
[ "$(uname -s)" = "Darwin" ] ||
  { fail "requires Darwin (macOS); live attempts need darwin"; return 2; }

NODE_BIN=$(command -v node 2>/dev/null) ||
  { fail "node not found in PATH"; return 2; }
NODE_REAL=$(realpath "$NODE_BIN" 2>/dev/null) ||
  { fail "cannot resolve node path: $NODE_BIN"; return 2; }
# Rejeitar wrappers/aliases: o caminho real tem de terminar em 'node'.
[ "$(basename "$NODE_REAL")" = "node" ] ||
  { fail "resolved node is not the 'node' binary: $NODE_REAL"; return 2; }
NODE_VERSION=$(node --version 2>/dev/null) ||
  { fail "cannot read node version"; return 2; }
NODE_MAJOR=$(printf '%s' "$NODE_VERSION" | sed 's/^v//; s/\..*//')
case "$NODE_MAJOR" in
  '' | *[!0-9]*) fail "cannot determine node major version: $NODE_VERSION"; return 2 ;;
esac
[ "$NODE_MAJOR" -ge 24 ] ||
  { fail "node >= 24 required (found $NODE_VERSION)"; return 2; }

[ -x /usr/bin/sandbox-exec ] ||
  { fail "/usr/bin/sandbox-exec missing or not executable"; return 2; }

# Recusar ambiente com envs sensíveis: qualquer nome que case-insensitivo
# contenha 'proxy', ou NODE_OPTIONS/NODE_PATH.
BAD_ENV=$(env 2>/dev/null | awk -F= '
  tolower($1) ~ /proxy/ || $1 == "NODE_OPTIONS" || $1 == "NODE_PATH" { print $1 }')
[ -z "$BAD_ENV" ] ||
  { fail "sensitive environment variables set: $(printf '%s' "$BAD_ENV" | tr '\n' ' ')"; return 2; }

# ---- Setup (com o PATH original ainda intacto) -----------------------------

NODE_DIR=$(dirname "$NODE_REAL")

# Raiz descartável.
RUN_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/vain-pilot.XXXXXX") ||
  { fail "mktemp failed"; return 2; }
chmod 700 "$RUN_ROOT" || { fail "cannot chmod 700 $RUN_ROOT"; return 2; }
mkdir "$RUN_ROOT/home" "$RUN_ROOT/tmp" ||
  { fail "cannot create home/tmp under $RUN_ROOT"; return 2; }
chmod 700 "$RUN_ROOT/home" "$RUN_ROOT/tmp" ||
  { fail "cannot chmod 700 home/tmp under $RUN_ROOT"; return 2; }

# Recusar copiar se a origem tiver padrões de credencial (case-insensitive).
CRED_HITS=$(find "$CANDIDATE" \( \
    -iname '.env*' -o -iname '*.pem' -o -iname '*.key' -o \
    -iname '.netrc' -o -iname 'id_rsa' -o -iname 'credentials*' \
  \) -print 2>/dev/null)
[ -z "$CRED_HITS" ] ||
  { fail "credential-like files in candidate (refusing copy): $(printf '%s' "$CRED_HITS" | head -n 5 | tr '\n' ' ')"; return 2; }

# Cópia read-only do candidato; a origem nunca é alterada.
ditto "$CANDIDATE" "$RUN_ROOT/build" ||
  { fail "ditto copy failed"; return 2; }
# Excluir .git da cópia.
rm -rf "$RUN_ROOT/build/.git"
# Remover write, manter read+exec para os diretórios ficarem transponíveis.
chmod -R a-w "$RUN_ROOT/build" ||
  { fail "cannot lock copy read-only"; return 2; }

# Verificar a cópia.
[ -f "$RUN_ROOT/build/tests/runtime-pilot.mjs" ] ||
  { fail "copy missing tests/runtime-pilot.mjs"; return 2; }
[ -d "$RUN_ROOT/build/build" ] ||
  { fail "copy missing build/"; return 2; }

# ---- PATH de confiança e exports -------------------------------------------

# Dedup: diretoria real do node + /usr/bin + /bin; nada mais.
TRUST_PATH=""
for d in "$NODE_DIR" /usr/bin /bin; do
  case ":$TRUST_PATH:" in
    *":$d:"*) ;; # já presente
    *) TRUST_PATH="${TRUST_PATH:+$TRUST_PATH:}$d" ;;
  esac
done

PATH=$TRUST_PATH
HOME=$RUN_ROOT/home
TMPDIR=$RUN_ROOT/tmp
VAIN_ROOT=$RUN_ROOT/build
# Apenas a variável; o diretório do ledger NÃO é criado aqui — o 'init' cria-o.
LEDGER=$RUN_ROOT/ledger
export PATH HOME TMPDIR RUN_ROOT VAIN_ROOT LEDGER
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY \
      http_proxy https_proxy all_proxy no_proxy \
      NODE_OPTIONS NODE_PATH

# ---- Aviso de gateway (informativo; a prova de egress é externa) -----------

GATEWAY=$(/sbin/route -n get default 2>/dev/null |
  awk '/^ *gateway:/ { sub(/^ *gateway: */, ""); print; exit }')
case "$GATEWAY" in
  '' | 127.* | ::1 | localhost | lo0) ;;
  *) echo "runtime-pilot-env: WARNING: default gateway '$GATEWAY' is not loopback." >&2 ;;
esac

# ---- Resumo (stdout, sem segredos) -----------------------------------------

echo "runtime-pilot-env: ready (PROPOSTA — validar antes de confiar)."
echo "  RUN_ROOT : $RUN_ROOT (descartável; remover após inspeção)"
echo "  VAIN_ROOT: $VAIN_ROOT (cópia read-only; origem intacta em $CANDIDATE)"
echo "  LEDGER   : $LEDGER (NÃO criado por este script; o 'init' cria)"
echo "  node     : $NODE_VERSION ($NODE_REAL)"
echo "  PATH     : $PATH"
echo "  HOME     : $HOME"
echo "  TMPDIR   : $TMPDIR"
echo "  HARD REMINDER: este script NÃO prova egress de rede;"
echo "  ISOLATION_REF/BUILD_REF são evidência do operador (runtime-pilot.md)."
