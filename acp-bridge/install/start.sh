#!/bin/sh
# HearthCade workbench, for macOS and Linux. Run it in your game's folder:
#
#   curl -fsSL __SERVER__/acp/start.sh | sh
#
# (Without curl, as on some Linux installs: wget -qO- __SERVER__/acp/start.sh | sh)
#
# What it does, and nothing else:
#   1. Uses Node.js 22 or newer if this computer has it. If not, downloads Node.js __NODE_VERSION__ from nodejs.org once,
#      checks its SHA-256 against the sum written below, and keeps it in ~/.hearthcade/runtime (nothing is installed
#      system-wide and no admin rights are needed).
#   2. Downloads the workbench bridge __BRIDGE_VERSION__ from __SERVER__ once, checks its SHA-256 against the sum
#      written below, and keeps it in ~/.hearthcade/bridge.
#   3. Starts the bridge in this folder. The first time, it shows a code to approve in your console. Then you pick and
#      start agents in the workbench page; they work in this folder. Press Ctrl+C to stop them all.
#
# To start an agent the workbench does not list, set its command first:
#   curl -fsSL __SERVER__/acp/start.sh | HEARTHCADE_AGENT_COMMAND='my-agent --acp' sh
set -eu

main() {
  SERVER='__SERVER__'
  BRIDGE_VERSION='__BRIDGE_VERSION__'
  BRIDGE_SHA256='__BRIDGE_SHA256__'
  NODE_VERSION='__NODE_VERSION__'
  ROOT="${HEARTHCADE_HOME:-$HOME/.hearthcade}"

  say() { printf '%s\n' "$*"; }
  die() { printf '\033[31mx\033[0m %s\n' "$*" >&2; exit 1; }
  if command -v curl >/dev/null 2>&1; then fetch=curl
  elif command -v wget >/dev/null 2>&1; then fetch=wget
  else die "This needs curl or wget. Install one with your package manager (for example apt install curl), then run this again."; fi
  command -v tar >/dev/null 2>&1 || die "This needs tar."
  sum() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1" | cut -d ' ' -f 1
    elif command -v shasum >/dev/null 2>&1; then shasum -a 256 < "$1" | cut -d ' ' -f 1
    else die "Cannot check the download: neither sha256sum nor shasum is installed."; fi
  }
  # $1 url, $2 file, $3 the SHA-256 it must have
  get() {
    if [ "$fetch" = curl ]; then
      case "$1" in https://*) proto='=https' ;; *) proto='=http,https' ;; esac
      curl -fSL --proto "$proto" --retry 3 --progress-bar -o "$2" "$1" || die "Could not download $1"
    else
      # GNU wget can refuse a redirect to plain http; BusyBox wget has neither option
      opts=''; case "$1" in https://*) wget --help 2>&1 | grep -q https-only && opts='--https-only --tries=3' ;; esac
      wget -q $opts -O "$2" "$1" || die "Could not download $1"
    fi
    got=$(sum "$2")
    [ "$got" = "$3" ] || { rm -f "$2"; die "The download of $1 does not match its checksum (got $got). Nothing was run. If the workbench was just updated, copy the command from the workbench page again; otherwise try again later."; }
  }

  # 1. Node.js
  NODE=''
  if command -v node >/dev/null 2>&1; then
    major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
    if [ "${major:-0}" -ge 22 ] 2>/dev/null; then NODE=$(command -v node); fi
  fi
  if [ -z "$NODE" ]; then
    case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) die "This script is for macOS and Linux. On Windows, use the PowerShell command from the workbench page." ;; esac
    case "$(uname -m)" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) die "No Node.js build for $(uname -m). Install Node.js 22 or newer yourself, then run this again." ;; esac
    if [ "$os" = linux ] && [ -e /etc/alpine-release ]; then die "On Alpine, install Node.js first (apk add nodejs npm), then run this again."; fi
    case "$os-$arch" in
      darwin-arm64) want='__NODE_SHA_darwin-arm64__' ;;
      darwin-x64) want='__NODE_SHA_darwin-x64__' ;;
      linux-arm64) want='__NODE_SHA_linux-arm64__' ;;
      linux-x64) want='__NODE_SHA_linux-x64__' ;;
    esac
    name="node-$NODE_VERSION-$os-$arch"
    dir="$ROOT/runtime/$name"
    if [ ! -x "$dir/bin/node" ]; then
      say "Getting Node.js $NODE_VERSION (once, about 30 MB) from nodejs.org…"
      mkdir -p "$ROOT/runtime"
      tmp="$ROOT/runtime/.$name.$$.tar.gz"
      get "https://nodejs.org/dist/$NODE_VERSION/$name.tar.gz" "$tmp" "$want"
      rm -rf "$dir"
      tar -xzf "$tmp" -C "$ROOT/runtime"
      rm -f "$tmp"
    fi
    NODE="$dir/bin/node"
    PATH="$dir/bin:$PATH"; export PATH   # so agents that start with npx find it too
  fi

  # 2. the bridge, kept by version and checksum so a changed build is never mixed up with a kept one
  short=$(printf '%s' "$BRIDGE_SHA256" | cut -c 1-12)
  b="$ROOT/bridge/$BRIDGE_VERSION-$short"
  if [ ! -f "$b/.ok" ]; then
    mkdir -p "$ROOT/bridge"
    # names of this run's own: two terminals starting at once never write into each other's files
    tmp="$ROOT/bridge/.hearthcade-acp.$$.tgz"; part="$b.part.$$"
    get "$SERVER/acp/hearthcade-acp-$BRIDGE_VERSION.tgz" "$tmp" "$BRIDGE_SHA256"
    rm -rf "$part"; mkdir -p "$part"
    tar -xzf "$tmp" -C "$part" --strip-components 1 || { rm -rf "$part" "$tmp"; die "Could not unpack the bridge."; }
    rm -f "$tmp"
    : > "$part/.ok"
    if [ ! -f "$b/.ok" ]; then rm -rf "$b"; mv "$part" "$b" 2>/dev/null || true; fi
    rm -rf "$part"
  fi
  # older bridges unused for a month go (one may still run in another folder, so never the recent ones)
  touch "$b"
  find "$ROOT/bridge" -mindepth 1 -maxdepth 1 -type d -mtime +30 ! -path "$b" -exec rm -rf {} + 2>/dev/null || true

  # 3. start it here
  set -- "$b/bin/hearthcade-acp.mjs"
  [ "$SERVER" = 'https://hearthcade.com' ] || set -- "$@" --server "$SERVER"
  exec "$NODE" "$@"
}

main
