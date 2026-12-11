#!/usr/bin/env bash
set -euo pipefail

# Wanda installer / updater
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/robbin/wanda/main/install.sh | bash
#   bash install.sh --local .
#   bash install.sh --version v0.2.0
#   bash install.sh --from-source
#   bash install.sh --update

WANDA_HOME="${WANDA_HOME:-$HOME/.wanda}"
WANDA_BIN_DIR="${WANDA_BIN_DIR:-$HOME/.local/bin}"
WANDA_REPO="${WANDA_REPO:-robbin/wanda}"
WANDA_BRANCH="${WANDA_BRANCH:-main}"
WANDA_NODE="${WANDA_NODE:-}"

VERSION=""
FROM_SOURCE=0
LOCAL_DIR=""
UPDATE_MODE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || { echo "[FAIL] Missing value for --version" >&2; exit 1; }
      VERSION="$2"
      shift 2
      ;;
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --local)
      [ $# -ge 2 ] || { echo "[FAIL] Missing value for --local" >&2; exit 1; }
      LOCAL_DIR="$2"
      shift 2
      ;;
    --update)
      UPDATE_MODE=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Wanda installer

Options:
  --version <tag>   Install a specific GitHub Release tag (e.g. v0.2.0)
  --from-source     Build from the GitHub repository instead of release archive
  --local <dir>     Install from a local Wanda checkout
  --update          Update ~/.wanda/app in place (skip initial setup message)

Environment variables:
  WANDA_HOME        Install root (default: ~/.wanda)
  WANDA_BIN_DIR     Symlink directory for wanda CLI (default: ~/.local/bin)
  WANDA_REPO        GitHub repo owner/name (default: robbin/wanda)
  WANDA_BRANCH      Source branch for --from-source (default: main)
  WANDA_NODE        Explicit persistent Node.js >= 24 binary path
EOF
      exit 0
      ;;
    *)
      echo "[FAIL] Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

case "$(uname -s)" in
  Darwin|Linux) ;;
  *)
    echo "[FAIL] Unsupported OS: $(uname -s). Wanda supports macOS and Linux." >&2
    exit 1
    ;;
esac

is_transient_path() {
  case "$1" in
    *fnm_multishells*|*/.cache/*|*/tmp/*|/var/folders/*) return 0 ;;
    *) return 1 ;;
  esac
}

realpath_safe() {
  if command -v realpath >/dev/null 2>&1; then
    realpath "$1" 2>/dev/null || printf '%s' "$1"
  else
    "$1" -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$1" 2>/dev/null || printf '%s' "$1"
  fi
}

resolve_node() {
  local candidate="${WANDA_NODE:-$(command -v node || true)}"
  if [ -z "$candidate" ] || [ ! -x "$candidate" ]; then
    echo "[FAIL] Node.js >= 24 is required. Install Node 24+ (e.g. via fnm or Homebrew) and retry." >&2
    exit 1
  fi

  local resolved
  resolved="$("$candidate" -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$candidate" 2>/dev/null || printf '%s' "$candidate")"

  if is_transient_path "$resolved"; then
    local root alias_node
    for root in "${FNM_DIR:-}" "$HOME/Library/Application Support/fnm" "$HOME/.local/share/fnm"; do
      [ -n "$root" ] || continue
      alias_node="$root/aliases/default/bin/node"
      if [ -x "$alias_node" ]; then
        local alias_real
        alias_real="$("$alias_node" -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$alias_node" 2>/dev/null || true)"
        if [ -n "$alias_real" ] && ! is_transient_path "$alias_real"; then
          resolved="$alias_real"
          break
        fi
      fi
    done
  fi

  local major
  major="$("$resolved" -e 'console.log(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  if [ "${major:-0}" -lt 24 ]; then
    echo "[FAIL] Node.js >= 24 is required (found $("$resolved" --version 2>/dev/null || echo unknown) at $resolved)." >&2
    exit 1
  fi
  printf '%s' "$resolved"
}

verify_sha256() {
  local checksum_file="$1"
  local archive_file="$2"
  local expected actual archive_name
  archive_name="$(basename "$archive_file")" || return 1
  # Select exactly one named entry, not the first checksum of an unrelated asset.
  expected="$(awk -v wanted="$archive_name" '
    { name=$2; sub(/^\*/, "", name); if (NF == 2 && name == wanted) { count++; value=tolower($1) } }
    END { if (count != 1) exit 1; print value }
  ' "$checksum_file")" || { echo "[FAIL] Missing or ambiguous archive checksum." >&2; return 1; }
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo "[FAIL] Invalid archive checksum." >&2; return 1; }
  # This function is called in a conditional: never depend on errexit here.
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$archive_file" | awk '{print tolower($1)}')" || return 1
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$archive_file" | awk '{print tolower($1)}')" || return 1
  else
    actual="$("$NODE_BIN" -e 'const fs=require("fs"),c=require("crypto");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$archive_file")" || return 1
  fi
  if [[ ! "$actual" =~ ^[0-9a-f]{64}$ ]] || [ "$expected" != "$actual" ]; then
    echo "[FAIL] SHA256 verification failed for $archive_name." >&2
    return 1
  fi
  return 0
}

build_from_checkout() {
  local src_dir="$1"
  local stage_dir="$2"
  echo "[INFO] Building Wanda from $src_dir ..."
  # Existing dist/node_modules may belong to an older checkout. Always rebuild
  # with the project's locked dependencies; never mutate a pnpm tree via npm.
  if command -v pnpm >/dev/null 2>&1; then
    (cd "$src_dir" && pnpm install --frozen-lockfile && pnpm build) || return 1
  elif command -v corepack >/dev/null 2>&1; then
    (cd "$src_dir" && corepack pnpm install --frozen-lockfile && corepack pnpm build) || return 1
  else
    echo "[FAIL] pnpm or corepack is required to build Wanda from its pnpm lockfile." >&2
    return 1
  fi
  "$NODE_BIN" "$src_dir/scripts/package-release.mjs" --stage "$stage_dir" || return 1
}

try_release_install() {
  local stage_dir="$1"
  local tmp_dir="$2"
  command -v curl >/dev/null 2>&1 || return 1
  command -v tar >/dev/null 2>&1 || return 1

  local tag="$VERSION"
  if [ -z "$tag" ]; then
    local latest_url
    latest_url="$(curl -fsSI -o /dev/null -w '%{redirect_url}' "https://github.com/${WANDA_REPO}/releases/latest" 2>/dev/null || true)"
    case "$latest_url" in
      */releases/tag/*) tag="${latest_url##*/releases/tag/}" ;;
    esac
  fi
  if [ -z "$tag" ]; then
    local api_url="https://api.github.com/repos/${WANDA_REPO}/releases/latest"
    local json
    json="$(curl -fsSL -H "Accept: application/vnd.github+json" "$api_url" 2>/dev/null || true)"
    tag="$("$NODE_BIN" -e 'try { const d = JSON.parse(process.argv[1]); if (typeof d.tag_name === "string") console.log(d.tag_name); } catch {}' "$json")"
  fi
  [ -n "$tag" ] || return 1

  local base_url="https://github.com/${WANDA_REPO}/releases/download/${tag}"
  local archive="$tmp_dir/wanda-${tag}.tar.gz"
  local sums="$tmp_dir/SHA256SUMS"
  echo "[INFO] Downloading Wanda release ${tag} ..."
  curl -fsSL "${base_url}/wanda-${tag}.tar.gz" -o "$archive" 2>/dev/null || return 1
  # Once an archive exists, missing/invalid verification data is fatal, not a
  # reason to install different source code. 1 = unavailable; 2 = unsafe release.
  curl -fsSL "${base_url}/SHA256SUMS" -o "$sums" 2>/dev/null || return 2
  verify_sha256 "$sums" "$archive" || return 2
  mkdir -p "$stage_dir" || return 2
  tar -xzf "$archive" -C "$stage_dir" || return 2
  local entry
  for entry in package.json dist/cli.js dist/index.js dist/acp-proxy.js dist/mcp/entry.js dist/ops/service.js; do
    [ -f "$stage_dir/$entry" ] || { echo "[FAIL] Incomplete release runtime: $entry" >&2; return 2; }
  done
  return 0
}

install_from_github_source() {
  local stage_dir="$1"
  local tmp_dir="$2"
  local checkout="$tmp_dir/src"
  if command -v git >/dev/null 2>&1; then
    echo "[INFO] Cloning https://github.com/${WANDA_REPO}.git (${VERSION:-$WANDA_BRANCH}) ..."
    git clone --depth 1 --branch "${VERSION:-$WANDA_BRANCH}" "https://github.com/${WANDA_REPO}.git" "$checkout"
  elif command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
    local ref="${VERSION:-$WANDA_BRANCH}"
    echo "[INFO] Downloading source archive for ${WANDA_REPO}@${ref} ..."
    mkdir -p "$checkout"
    curl -fsSL "https://github.com/${WANDA_REPO}/archive/${ref}.tar.gz" | tar -xz --strip-components=1 -C "$checkout"
  else
    echo "[FAIL] git or curl+tar is required to fetch Wanda source." >&2
    exit 1
  fi
  build_from_checkout "$checkout" "$stage_dir"
}

NODE_BIN="$(resolve_node)"
echo "[OK] Using Node.js $("$NODE_BIN" --version) ($NODE_BIN)"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wanda-install.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
STAGE_DIR="$TMP_DIR/app"

if [ -n "$LOCAL_DIR" ]; then
  LOCAL_ABS="$(cd "$LOCAL_DIR" && pwd)"
  build_from_checkout "$LOCAL_ABS" "$STAGE_DIR"
elif [ "$FROM_SOURCE" -eq 1 ]; then
  install_from_github_source "$STAGE_DIR" "$TMP_DIR"
else
  if try_release_install "$STAGE_DIR" "$TMP_DIR"; then
    :
  else
    status=$?
    if [ "$status" -ne 1 ]; then
      echo "[FAIL] Release verification or extraction failed; installed runtime was not changed." >&2
      exit "$status"
    fi
    echo "[INFO] No matching prebuilt release found; falling back to source build..."
    install_from_github_source "$STAGE_DIR" "$TMP_DIR"
  fi
fi

mkdir -p "$WANDA_HOME" "$WANDA_HOME/bin" "$WANDA_HOME/state" "$WANDA_HOME/workspace"
chmod 700 "$WANDA_HOME" "$WANDA_HOME/state" "$WANDA_HOME/workspace"

# Replace only the shared runtime. Never stage, migrate, chmod or remove bots/, shared/ or legacy profiles/:
# each profile owns its credentials, state, workspace and any local auxiliary files.
APP_DIR="$WANDA_HOME/app"
PREV_DIR="$WANDA_HOME/app.prev.$$"
if [ -e "$APP_DIR" ]; then
  mv "$APP_DIR" "$PREV_DIR"
fi
if mv "$STAGE_DIR" "$APP_DIR"; then
  rm -rf "$PREV_DIR"
else
  [ -e "$PREV_DIR" ] && mv "$PREV_DIR" "$APP_DIR"
  echo "[FAIL] Failed to move Wanda runtime into $APP_DIR." >&2
  exit 1
fi

WRAPPER="$WANDA_HOME/bin/wanda"
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export WANDA_HOME="\${WANDA_HOME:-$WANDA_HOME}"
NODE_BIN="$NODE_BIN"
if [ ! -x "\$NODE_BIN" ]; then
  NODE_BIN="\$(command -v node || true)"
fi
if [ -z "\$NODE_BIN" ] || [ ! -x "\$NODE_BIN" ]; then
  echo "[FAIL] Node.js >= 24 not found." >&2
  exit 1
fi
exec "\$NODE_BIN" "\$WANDA_HOME/app/dist/cli.js" "\$@"
EOF
chmod 755 "$WRAPPER"

mkdir -p "$WANDA_BIN_DIR"
ln -sf "$WRAPPER" "$WANDA_BIN_DIR/wanda"

if [ "$UPDATE_MODE" -eq 0 ]; then
  "$WRAPPER" init --non-interactive
fi

echo ""
echo "[OK] Wanda installed to $WANDA_HOME"
echo "[OK] CLI linked at $WANDA_BIN_DIR/wanda"
case ":$PATH:" in
  *":$WANDA_BIN_DIR:"*) ;;
  *)
    echo ""
    echo "[WARN] $WANDA_BIN_DIR is not in your PATH. Add this line to your shell profile (~/.zshrc or ~/.bashrc):"
    echo "  export PATH=\"$WANDA_BIN_DIR:\$PATH\""
    ;;
esac

if [ "$UPDATE_MODE" -eq 0 ]; then
  echo ""
  echo "Quick start:"
  echo "  wanda init      # configure TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_USER_IDS"
  echo "  wanda doctor    # verify Node, agy and config isolation"
  echo "  wanda install   # install and start background service"
  echo "  wanda status    # check running status"
else
  echo "[OK] Wanda updated in place (.env, state, workspace, bots, and shared preserved)."
fi
