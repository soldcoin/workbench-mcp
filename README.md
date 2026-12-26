# workbench-mcp

`workbench-mcp` is a multi-workspace [MCP](https://modelcontextprotocol.io) server running on a single Cloudflare Worker. Each connector URL pins one repository workspace, protects it with single-operator OAuth 2.1, and runs composite Git, GitHub, and shell tools on either an [InstaBox](https://instabox.sh) machine or a dedicated self-hosted execution environment using short-lived GitHub App installation tokens.

All workspace definitions, governance terms, execution backend settings, and hostnames are configured through Worker environment secrets, so personal repositories and domains stay outside the codebase.

## Deployment

### Prerequisites

1. A Cloudflare account.
2. An execution environment — choose **either**:
   - **Option A (InstaBox)**: an InstaBox machine.
   - **Option B (Local / self-hosted runner)**: a **dedicated non-root execution environment** (such as a dedicated VM, container, or isolated non-root OS account) with narrowly scoped credentials and **no unrelated host data**, reachable by the Worker over HTTPS (for example via Cloudflare Tunnel or a TLS reverse proxy). Do not run the runner on a personal workstation containing unrelated personal files or broad host credentials.
   - **Required tools on the execution host**: `node` (Node.js 20+), `bash`, `git`, and `python3` (`gh` and `cf` are installed automatically by `init_workspace` when needed).
   - **Supported platforms (Option B)**: Linux and macOS (POSIX environments with `bash` and POSIX absolute paths; native Windows paths are not supported).
3. A GitHub App with **Read and write** repository permissions for **Contents**, **Issues**, and **Pull requests**, installed only on the target repositories.

### 1. Install and run tests

```sh
npm install
npm test
```

### 2. (Option B only) Start the local / self-hosted runner

Skip this step if you are using InstaBox.

Create a dedicated workspace directory and an owner-only token file inside your dedicated non-root environment:

```sh
mkdir -p "$HOME/workbench"
umask 077
openssl rand -hex 32 > "$HOME/.workbench-runner-token"
export RUNNER_TOKEN_FILE="$HOME/.workbench-runner-token"
export RUNNER_ROOT="$HOME/workbench"
npm run runner
```

`RUNNER_ROOT` (or `WORKBENCH_HOME`) is required — the runner refuses to start without an explicit, dedicated absolute directory (and rejects `/` or any symbolic-link alias resolving to `/`). You may also pass `RUNNER_TOKEN` directly instead of `RUNNER_TOKEN_FILE`; either way, the runner removes both variables from `process.env` at startup and spawns commands with a minimized environment allowlist.

The runner listens on `http://127.0.0.1:8788` by default (`RUNNER_HOST` / `RUNNER_PORT` to override). Expose it to the deployed Worker over HTTPS (for example with Cloudflare Tunnel):

```sh
cloudflared tunnel --url http://127.0.0.1:8788
```

Use the resulting HTTPS URL as `RUNNER_URL`, the token from `$HOME/.workbench-runner-token` as `RUNNER_TOKEN`, and the same `$HOME/workbench` path as `WORKBENCH_HOME` in the Worker secrets below.

### 3. Generate the OAuth password hash

```sh
python3 - <<'EOF'
import hashlib, os, base64, getpass
pw = getpass.getpass("admin password: ").encode()
salt = os.urandom(16)
h = hashlib.pbkdf2_hmac("sha256", pw, salt, 10000)
print("pbkdf2_sha256:10000:%s:%s" % (base64.b64encode(salt).decode(), base64.b64encode(h).decode()))
EOF
```

### 4. Configure Worker secrets

Set each secret by name using `cf workers secrets update <SECRET_NAME> --type secret_text`. Omitting `--text` causes `cf` to prompt interactively with masked input (or read from stdin in non-interactive shells), keeping secret values out of shell history and process arguments:

```sh
# Set one named secret interactively (prompts securely for the value):
npx cf workers secrets update WORKSPACE_DIR --type secret_text

# Or redirect a file / multi-line value (such as a GitHub App PEM key):
npx cf workers secrets update GITHUB_APP_PRIVATE_KEY --type secret_text < path/to/github-app.pem
```

Repeat `npx cf workers secrets update <SECRET_NAME> --type secret_text` for every secret needed by your deployment (see [Environment configuration](#environment-configuration)):

- **Always required** (enforced by `cloudflare.config.ts` at deploy time): `WORKSPACE_DIR`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `OAUTH_SIGNING_KEY`, `MCP_OAUTH_PASSWORD_HASH`.
- **Option A (InstaBox)**: `INSTABOX_API_KEY`, `INSTABOX_MACHINE_ID` (plus optional `EXECUTION_BACKEND`, `INSTABOX_API_BASE`).
- **Option B (Local / self-hosted runner)**: `RUNNER_URL`, `RUNNER_TOKEN`, `WORKBENCH_HOME` (plus optional `EXECUTION_BACKEND` set to `local`).
- **Optional / feature-specific**: `WORKSPACES_JSON`, `MAIN_HOST`, `GITHUB_INSTALLATION_ID`, and `CF_API_TOKEN` / `CF_ACCOUNT_ID` (only for workspaces with `profile.cf = true`).

`cloudflare.config.ts` enforces only the five universally required secrets at deploy time; optional and backend-specific secrets are preserved across deploys when configured on the Worker and may be omitted when unused. You can verify the configured secret names at any time with `npx cf workers secrets list`.

### 5. Deploy the Worker

Deploy to `*.workers.dev` (path mode `/mcp/<workspace>`):

```sh
npm run deploy
```

Deploy with custom domains (main host plus one subdomain per workspace):

```sh
WORKBENCH_DOMAINS="workbench.example.com,project-a.example.com,project-b.example.com" npm run deploy
```

To disable the `workers.dev` route after custom-domain cutover:

```sh
WORKBENCH_DOMAINS="workbench.example.com,project-a.example.com,project-b.example.com" \
WORKBENCH_WORKERS_DEV="false" \
npm run deploy
```

### 6. Verify health

```sh
curl https://workbench.example.com/healthz
# or on workers.dev:
curl https://workbench-mcp.<your-subdomain>.workers.dev/healthz
```

Both the Worker `/healthz` and local runner `/healthz` endpoints return minimal liveness (`{"ok":true}`) without exposing registered workspaces, paths, or internal diagnostics. Detailed workspace status is available only through authenticated MCP tools.

## Execution trust boundary (Local / self-hosted runner)

The local/self-hosted runner (`runner/server.mjs`) is a **privileged, trusted single-operator execution service**. It is **not** a multi-tenant sandbox and does **not** provide OS-level process or filesystem isolation.

### What the runner enforces

- **Authenticated loopback API**: requires a matching bearer token (`RUNNER_TOKEN_FILE` or `RUNNER_TOKEN`, verified in constant time) on all `/v1/*` endpoints and binds to `127.0.0.1` by default.
- **API path and initial `cwd` confinement**: requires a dedicated `RUNNER_ROOT` (or `WORKBENCH_HOME`) — rejecting `/` and canonical filesystem-root aliases before creating directories — and rejects lexical escapes (`..`) and symbolic links whose resolved targets point outside `RUNNER_ROOT` on `/v1/files`, `/v1/files/content`, and `/v1/exec` `cwd`.
- **Minimized child environment**: spawns commands with an explicit allowlist of standard non-secret runtime variables (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`/`TEMP`/`TMP`, locale, `TZ`, `TERM`, XDG paths, and CA bundle paths) plus per-call `envs` injected by the Worker. Host environment variables outside this allowlist — including `RUNNER_TOKEN`, `RUNNER_TOKEN_FILE`, and unrelated host secrets — are not inherited.

### What is NOT isolated (residual same-user boundary)

- **Workspace path and initial `cwd` checks are not an OS sandbox.** Once `/v1/exec` starts a shell or command, that process executes with the full privileges of the OS user running the runner. A command can still access files outside `RUNNER_ROOT`, shell profile files under `HOME`, network sockets, or same-user resources (including a token file readable by that same OS user).
- **Use OS-level isolation if you need hard boundaries**: run the runner inside a dedicated VM, container, or isolated non-root account that holds no unrelated host data or broad personal credentials, and store management credentials outside the task environment where possible (for example, in a dedicated secret manager or root-only init step before dropping privileges).

### Credential rotation and safe shutdown

- **Rotating `RUNNER_TOKEN`**: generate a new random token (`openssl rand -hex 32`), update `$HOME/.workbench-runner-token` (or `RUNNER_TOKEN`), restart the runner, and update the Worker secret via `npx cf workers secrets update RUNNER_TOKEN --type secret_text`.
- **Revoking OAuth sessions**: rotate `OAUTH_SIGNING_KEY` via `npx cf workers secrets update OAUTH_SIGNING_KEY --type secret_text` to immediately invalidate all issued OAuth access tokens.
- **Rotating GitHub / Cloudflare credentials**: replace `GITHUB_APP_PRIVATE_KEY` or `CF_API_TOKEN` via `npx cf workers secrets update GITHUB_APP_PRIVATE_KEY --type secret_text` or `npx cf workers secrets update CF_API_TOKEN --type secret_text`; installation tokens minted by the Worker are short-lived and never persisted on the runner host.
- **Safe shutdown**: stop the runner with `SIGINT` (`Ctrl+C`) or `SIGTERM` (e.g., `kill -TERM <pid>` or `systemctl stop`). Each launched command runs in its own process group tracked by generation; if a command leader exits while same-group descendants remain alive, an active reaper retires the group as soon as no live member remains (`ESRCH`, or confirmed zombie-only `/proc` membership across fresh complete enumerations on Linux containers where PID 1 does not immediately reap orphans, failing safe when `/proc` observations are incomplete). During shutdown, the runner rejects new requests with `503`, sends `SIGTERM` to each surviving tracked process group, escalates to `SIGKILL` after a 2-second grace period if any member remains alive, awaits termination up to a 5-second hard deadline (keeping the event loop alive until drain finishes), and closes the HTTP server. Portable POSIX process-group signaling does not track processes that deliberately create a new session (`setsid`) or protect against an OS PID wrap occurring within a nominal 25 ms reaper interval after leader exit; use a dedicated container or VM when OS-level process supervision (such as cgroups) is required. Stop the tunnel or reverse proxy as well when taking the runner offline.

## Environment configuration

### Worker runtime secrets

| Secret | Required | Description |
| --- | --- | --- |
| `WORKSPACES_JSON` | Optional | JSON map of workspaces (see example below). Falls back to built-in `project-a` / `project-b` examples when unset; fails closed on invalid JSON or missing required fields. |
| `MAIN_HOST` | Optional | Bare main hostname (e.g. `workbench.example.com`). Derived from the request `Host` when unset. |
| `EXECUTION_BACKEND` | Optional | Execution backend: `instabox` or `local`. Auto-detects `instabox` when InstaBox secrets are set, or `local` when only `RUNNER_URL` is set; fails closed on invalid values. |
| `WORKBENCH_HOME` | Optional | Base directory on the execution host (defaults to `/data/home`). Workspace clones default to `<WORKBENCH_HOME>/workspaces/<id>`. |
| `INSTABOX_API_KEY` | Conditional | InstaBox API key (required for `instabox` backend). |
| `INSTABOX_MACHINE_ID` | Conditional | Target InstaBox machine ID (required for `instabox` backend). |
| `INSTABOX_API_BASE` | Optional | InstaBox API base URL override (defaults to `https://api.instabox.sh`). |
| `RUNNER_URL` | Conditional | Base URL of the local / self-hosted runner (required for `local` backend, e.g. `https://runner.example.com`). |
| `RUNNER_TOKEN` | Conditional | Bearer token matching the runner's `RUNNER_TOKEN_FILE` or `RUNNER_TOKEN` (required for `local` backend). |
| `WORKSPACE_DIR` | Yes | Default fallback working directory on the machine (e.g. `/data/home/workspaces/project-a` or `/home/runner/workbench/workspaces/project-a`). |
| `GITHUB_APP_ID` | Yes | GitHub App ID. |
| `GITHUB_APP_PRIVATE_KEY` | Yes | GitHub App private key PEM (PKCS#1, PKCS#8, `\n`-escaped, or base64-encoded PEM). |
| `GITHUB_INSTALLATION_ID` | Optional | GitHub App installation ID (auto-discovered by repository owner when omitted). |
| `OAUTH_SIGNING_KEY` | Yes | Long random HMAC secret for signing OAuth tokens. Rotate to revoke all sessions. |
| `MCP_OAUTH_PASSWORD_HASH` | Yes | Admin password hash (`pbkdf2_sha256:10000:<salt_b64>:<hash_b64>`). |
| `CF_API_TOKEN` | Conditional | Scoped Cloudflare API token, required only when a workspace sets `profile.cf = true`. |
| `CF_ACCOUNT_ID` | Conditional | Cloudflare account ID for workspaces with `profile.cf = true`. |

### `WORKSPACES_JSON` example

`cloneDir` is optional and defaults to `<WORKBENCH_HOME>/workspaces/<id>` (`/data/home/workspaces/<id>` when `WORKBENCH_HOME` is unset). `profile.relayTerms` is optional and defaults to built-in English headings, transfer markers, and `health_check` diagnostic terms (`dependencyHeadings`, `passKeywords`, `pendingKeywords`, `productionKeywords`, `capabilityTerms`, `statusLabels`); override any key to match custom or localized issue templates.

```json
{
  "project-a": {
    "repoOwner": "example-owner",
    "repoName": "project-a",
    "baseBranch": "master",
    "gitUserName": "example-user",
    "gitUserEmail": "dev@example.com",
    "profile": {
      "governance": "full",
      "labels": true,
      "relay": true,
      "cf": true,
      "charterFile": "AGENTS.md",
      "mapFile": "docs/MAP.md",
      "relayTerms": {
        "relayHeadings": ["Current relay"],
        "crossHeadings": ["Cross-issue todo"],
        "transferMarkers": ["[transfer", "transfer #"],
        "holderKeys": ["Current holder", "holder"],
        "transferPatterns": ["moved to\\s*#\\d+", "deferred[^\\n]{0,20}#\\d+"],
        "negationPatterns": ["\\bno (?:cross-issue )?(?:transfer|todo)s?\\b"]
      }
    }
  },
  "project-b": {
    "repoOwner": "example-owner",
    "repoName": "project-b",
    "baseBranch": "main",
    "gitUserName": "example-user",
    "gitUserEmail": "dev@example.com",
    "profile": {
      "governance": "light"
    }
  }
}
```

Minify to a single line for `.dev.vars`, or pipe directly into `cf workers secrets update`:

```sh
jq -c . workspaces.local.json
# Upload directly as a Worker secret:
jq -c . workspaces.local.json | npx cf workers secrets update WORKSPACES_JSON --type secret_text
```

### Local development

```sh
cp .dev.vars.example .dev.vars
npm run dev
```

For end-to-end local testing without InstaBox, run `npm run runner` in a dedicated non-root environment or temporary directory (`RUNNER_ROOT=$(mktemp -d)`) and set `EXECUTION_BACKEND=local`, `RUNNER_URL=http://127.0.0.1:8788`, `WORKBENCH_HOME`, and `RUNNER_TOKEN` in `.dev.vars`.

## Adding connectors

- **Multiple workspaces in Gemini web app**: configure custom subdomains and add one connector per workspace using host mode:
  - `https://project-a.example.com/mcp`
  - `https://project-b.example.com/mcp`
- **Single workspace or `workers.dev` / path-capable MCP clients**: add connectors using path mode:
  - `https://workbench-mcp.<your-subdomain>.workers.dev/mcp/project-a`
  - `https://workbench.example.com/mcp/project-a`
- Approve the OAuth prompt with your admin password, then invoke `init_workspace` once in each new workspace to clone the repository and configure Git identity on the machine.

## Adding a workspace

1. Install your GitHub App on the new repository.
2. Add the new `<workspace-id>` entry to `WORKSPACES_JSON` and update the secret with `npx cf workers secrets update WORKSPACES_JSON --type secret_text` (or pipe `jq -c . workspaces.local.json` into it).
3. If using host mode, append `<workspace-id>.example.com` to `WORKBENCH_DOMAINS` and run `npm run deploy`.
4. Add the new connector URL in your MCP client and run `init_workspace`.

## License

MIT. See [LICENSE](LICENSE).
