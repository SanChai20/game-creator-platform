---
name: mcp-registry-release
description: >-
  Publish a new version of HearthCade's official MCP Registry entry (com.hearthcade/mcp),
  update server.json, rotate the Ed25519 DNS TXT verification key on a new machine, or
  deprecate an old registry version. Use whenever serverInfo.version in src/mcp/server.ts
  or MCP Registry metadata (title, description, websiteUrl, icons, remote URL/auth) changes,
  or when the user asks to update, re-publish, or maintain HearthCade in the official MCP Registry.
---

# HearthCade Official MCP Registry Release Runbook

HearthCade's remote MCP server is published in the official MCP Registry at
https://registry.modelcontextprotocol.io/ (which automatically syncs to downstream catalogs
such as GitHub MCP Registry, PulseMCP, and Glama).

## Fixed Facts for `com.hearthcade/mcp`

| Item | Value | Notes |
| --- | --- | --- |
| Registry `name` | `com.hearthcade/mcp` | **Permanent** — can never be renamed |
| Metadata file | `server.json` (repo root) | Schema `2025-12-11` (`camelCase` fields only) |
| Server version in code | `src/mcp/server.ts` (`serverInfo.version`) | Keep aligned with `server.json` `version` |
| Remote MCP URL | `https://hearthcade.com/mcp` | Streamable HTTP + OAuth 2.1 (PKCE/DCR); **do not** add `headers` in `remotes`; do not use `creator.hearthcade.com/mcp` (its OAuth protected-resource metadata is 404) |
| `websiteUrl` | `https://creator.hearthcade.com/docs` | Must return `200 OK` with no redirect (`hearthcade.com/docs` `308`-redirects) and keep the `<noscript>` MCP summary in `src/seo.ts` |
| Auth method | DNS TXT on apex `hearthcade.com` | Cloudflare DNS; `v=MCPv1; k=ed25519; p=<base64>` coexisting with the apex SPF TXT record |
| Private key path | `~/.config/mcp-publisher/hearthcade-mcp.pem` | **Must live outside the git repo** (`.gitignore` blocks `mcp-key.*` and `*.pem`) |

## When to Publish a New Registry Version

| Change | Publish new Registry version? |
| --- | --- |
| Bumped `serverInfo.version` in `src/mcp/server.ts` | **Yes** — bump `server.json` `version` to match and publish |
| Changed remote MCP URL, transport type, or auth/headers | **Yes** — deploy first, then update `server.json` and bump `version` |
| Changed `title`, `description`, `websiteUrl`, or `icons` URL/sizes | **Yes** — published versions are immutable, so bump `version` (e.g. `1.0.0` → `1.0.1`) |
| Added/changed MCP tools or internal handler logic only | **No** — clients discover tools dynamically via `tools/list` |
| Replaced icon bytes in-place at the same URL and dimensions | **No** |

### Hard Rules

1. **Deploy live service before publishing to the Registry.** Never publish metadata pointing at changes that are not live yet.
2. **Versions are immutable and strictly SemVer.** Never reuse an already-published version, never use `latest` or ranges, and never publish a prerelease (e.g. `1.0.0-1`) after a stable version (`1.0.0`) or it will not become `isLatest: true`.
3. **`description` max length is 100 characters.**
4. **Never write `status` or `_meta["io.modelcontextprotocol.registry/official"]` in `server.json`** (server-managed fields).
5. **Never commit private keys** or print raw private key hex to terminal logs or command arguments.

---

## Step-by-Step Upgrade Procedure

### Step 1: Update and deploy the live Worker (if code changed)

If `src/mcp/server.ts` (`serverInfo.version`), `src/seo.ts` (`/docs` `<noscript>` summary), or `/mcp` routing changed:

1. Run `npm run typecheck` and relevant tests (e.g. `node --test tests/mcp-server.mjs tests/seo.mjs tests/sites.mjs`).
2. Deploy production with `npm run deploy`.
3. Smoke-check live endpoints with `User-Agent: mcp-registry/1.0`:
   - `POST https://hearthcade.com/mcp` (`initialize`) → `401 Unauthorized` with `WWW-Authenticate` pointing to `https://hearthcade.com/.well-known/oauth-protected-resource/mcp`.
   - `GET https://hearthcade.com/.well-known/oauth-protected-resource/mcp` → `200 application/json`.
   - `GET https://creator.hearthcade.com/docs` → `200 text/html` (no redirect) containing `<noscript>` MCP summary.
   - All icon URLs in `server.json` → `200 image/png`.

### Step 2: Update `server.json` and pre-validate

1. Edit `server.json` at the repository root (bump `"version"` to the new SemVer, e.g. `"1.0.1"` or `"1.1.0"`, matching `serverInfo.version`).
2. Validate before logging in (requires no auth):
   - Via CLI: `mcp-publisher validate server.json`
   - Or via API:
     ```bash
     curl -fsS -X POST -H "Content-Type: application/json" \
       --data-binary @server.json \
       https://registry.modelcontextprotocol.io/v0/validate
     ```
   Expected: `{"valid":true,"issues":[]}` / `✅ server.json is valid`.

### Step 3: Ensure `mcp-publisher` is installed

- **Windows (PowerShell 5.1)**:
  Download `mcp-publisher_windows_amd64.tar.gz` from https://github.com/modelcontextprotocol/registry/releases/latest and extract `mcp-publisher.exe` into `%USERPROFILE%\.local\bin\mcp-publisher.exe`.
- **macOS**: `brew install mcp-publisher` (also install `brew install openssl@3` because macOS `/usr/bin/openssl` is LibreSSL and does not support Ed25519).
- **Linux**: download `mcp-publisher_linux_amd64.tar.gz` (or `arm64`) to `~/.local/bin/mcp-publisher`.

### Step 4: Verify or rotate the Ed25519 DNS key (zero lock-in across machines)

The official Registry verifies DNS ownership dynamically on every `login dns` call — the domain is **not** locked to a single key forever.

- **Same machine (key already exists at `~/.config/mcp-publisher/hearthcade-mcp.pem`)**:
  Verify the local public key matches `hearthcade.com` apex TXT at both `1.1.1.1` and `8.8.8.8`, then skip to Step 5.
- **New machine or missing local key (rotate key)**:
  1. Generate a fresh Ed25519 key **outside the repo**:
     ```bash
     # macOS Apple Silicon: OPENSSL=/opt/homebrew/opt/openssl@3/bin/openssl
     # Linux / Windows (OpenSSL 3.x): OPENSSL=openssl
     mkdir -p "$HOME/.config/mcp-publisher"
     $OPENSSL genpkey -algorithm Ed25519 -out "$HOME/.config/mcp-publisher/hearthcade-mcp.pem"
     ```
     Restrict permissions (`chmod 600` on Unix; `icacls <file> /inheritance:r /grant:r "$($env:USERNAME):(R,W)"` on Windows).
  2. Derive the DNS TXT proof string (never print the private key):
     ```bash
     python -c "
     import subprocess, base64, os
     key = os.path.join(os.path.expanduser('~'), '.config', 'mcp-publisher', 'hearthcade-mcp.pem')
     der = subprocess.check_output(['openssl', 'pkey', '-in', key, '-pubout', '-outform', 'DER'])
     assert len(der) == 44 and der[:12] == bytes.fromhex('302a300506032b6570032100')
     print('v=MCPv1; k=ed25519; p=' + base64.b64encode(der[12:]).decode('ascii'))
     "
     ```
  3. **In-place replace (`PATCH`)** the existing `v=MCPv1` TXT record on apex `hearthcade.com` in Cloudflare (via Cloudflare dashboard or Cloudflare MCP `execute` against `/zones/{zone_id}/dns_records/{record_id}`).
     - **Keep** the apex `v=spf1 ...` TXT record untouched.
     - **Replace** (do not duplicate) the old `v=MCPv1` TXT record — stale `v=MCPv1` records cause signature verification failures.
     - Via Cloudflare REST API, wrap `content` in RFC 1035 double quotes: `"\"v=MCPv1; k=ed25519; p=...\""`.
     - **Always ask for user confirmation** before modifying live Cloudflare DNS records if rotating keys.
  4. Wait until **both** `1.1.1.1` and `8.8.8.8` return the new `v=MCPv1` record (`Resolve-DnsName -Name hearthcade.com -Type TXT -Server 8.8.8.8` on Windows, or `dig +short TXT hearthcade.com @8.8.8.8` on macOS/Linux).

### Step 5: Login, publish, and logout

Always pass the 64-char hex Ed25519 seed via the `MCP_PRIVATE_KEY` environment variable (never pass `.pem` to `--private-key-file` and never put the key in CLI flags or stdout), and always run `logout` afterwards.

**Windows (PowerShell 5.1 + Python, run from repo root):**
```powershell
python -c "
import os, subprocess, sys
home = os.environ['USERPROFILE']
pub = os.path.join(home, '.local', 'bin', 'mcp-publisher.exe')
key_file = os.path.join(home, '.config', 'mcp-publisher', 'hearthcade-mcp.pem')
server_json = os.path.abspath('server.json')

der = subprocess.check_output(['openssl', 'pkey', '-in', key_file, '-outform', 'DER'])
assert len(der) == 48 and der[:16] == bytes.fromhex('302e020100300506032b657004220420')
priv_hex = der[16:].hex()
assert len(priv_hex) == 64

def run(args, extra_env=None, check=True):
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)
    r = subprocess.run(args, env=env, text=True, capture_output=True)
    if r.stdout: print(r.stdout, end='')
    if r.stderr: print(r.stderr, end='', file=sys.stderr)
    if check and r.returncode != 0: raise SystemExit(r.returncode)

run([pub, 'validate', server_json])
try:
    run([pub, 'login', 'dns', '--domain', 'hearthcade.com'], extra_env={'MCP_PRIVATE_KEY': priv_hex})
    run([pub, 'publish', server_json])
finally:
    del priv_hex
    run([pub, 'logout'], check=False)
"
```

**macOS / Linux (bash, run from repo root):**
```bash
set -euo pipefail
OPENSSL=openssl   # macOS: /opt/homebrew/opt/openssl@3/bin/openssl (or /usr/local/...)
PUBLISHER="$(command -v mcp-publisher || echo "$HOME/.local/bin/mcp-publisher")"
KEY_FILE="$HOME/.config/mcp-publisher/hearthcade-mcp.pem"

"$PUBLISHER" validate server.json
trap '"$PUBLISHER" logout >/dev/null 2>&1 || true' EXIT
PRIV_HEX="$($OPENSSL pkey -in "$KEY_FILE" -noout -text | grep -A3 priv: | tail -n +2 | tr -d ' :\n')"
MCP_PRIVATE_KEY="$PRIV_HEX" "$PUBLISHER" login dns --domain hearthcade.com
unset PRIV_HEX
"$PUBLISHER" publish server.json
```

### Step 6: Verify live listing and commit

1. Query the exact published version (encode `/` as `%2F`) and confirm `status == "active"` and `isLatest == true`:
   ```bash
   python -c "
   import urllib.request, json, sys
   ver = sys.argv[1]
   url = f'https://registry.modelcontextprotocol.io/v0.1/servers/com.hearthcade%2Fmcp/versions/{ver}'
   req = urllib.request.Request(url, headers={'User-Agent': 'hearthcade-verify/1.0'})
   with urllib.request.urlopen(req) as r:
       data = json.loads(r.read().decode('utf-8'))
   meta = data['_meta']['io.modelcontextprotocol.registry/official']
   assert meta['status'] == 'active' and meta['isLatest'] is True, meta
   print(json.dumps(data, indent=2))
   " 1.0.1
   ```
2. Confirm `~/.config/mcp-publisher/token.json` has been removed by `logout`.
3. Commit the updated `server.json` (and any `src/mcp/server.ts` / `src/seo.ts` changes) to `main` and push.

---

## Deprecating an Old Version

To mark a faulty historical version as deprecated, log in with `login dns --domain hearthcade.com` (same `MCP_PRIVATE_KEY` flow as Step 5), then run (**flags must come before positional arguments**):

```bash
mcp-publisher status \
  --status deprecated \
  --message "Please upgrade to 1.1.0" \
  com.hearthcade/mcp 1.0.0
mcp-publisher logout
```

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Algorithm Ed25519 not found` | macOS system OpenSSL is LibreSSL | `brew install openssl@3` and point `OPENSSL` to Homebrew's binary |
| `PEM is not supported, pass the hex private key` | Passed `.pem` to `--private-key-file` | Use `MCP_PRIVATE_KEY` env var with the 64-char hex seed |
| `signature verification failed` | DNS not propagated to `8.8.8.8`, key mismatch, or stale extra `v=MCPv1` TXT record | Compare `Expected proof record` with `8.8.8.8` TXT records; remove any old `v=MCPv1` TXT record |
| `no MCPv1 TXT record at "hearthcade.com"` | Placed TXT on a subdomain like `_mcp-auth` | Put TXT directly on apex `@` (`hearthcade.com`) |
| `description` validation failure | Exceeds 100-character limit | Shorten `description` to ≤ 100 chars |
| New version is not `isLatest: true` | Published a prerelease after a stable version | Publish a higher stable SemVer (e.g. `1.0.1`) |
| Windows PowerShell `python -m json.tool` fails with `Unexpected UTF-8 BOM` | PowerShell 5.1 pipeline encoding adds BOM | Fetch and parse directly in Python (`urllib.request`) or save to file with `curl.exe -o` |
