# workbench-mcp

`workbench-mcp` is a multi-workspace [MCP](https://modelcontextprotocol.io) server running on a single Cloudflare Worker. Each connector URL pins one repository workspace, protects it with single-operator OAuth 2.1, and runs composite Git, GitHub, and shell tools on either an [InstaBox](https://instabox.sh) machine or a dedicated self-hosted execution environment using short-lived GitHub App installation tokens.

All workspace definitions, governance terms, execution backend settings, and hostnames are configured through Worker environment secrets, so personal repositories and domains stay outside the codebase.

## Quick Start

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/soldcoin/workbench-mcp)

### Copy to Agent

Use GitHub's copy button on the block below and paste the prompt into your AI assistant. You can start before deployment or pick up where you left off.

```text
Help me connect one GitHub repository to my MCP client with workbench-mcp.
Guide me in my language, one step at a time. First ask whether my
Cloudflare Worker is already deployed. Use docs/agent-setup.md from the
workbench-mcp checkout, or read the public guide here.
https://raw.githubusercontent.com/soldcoin/workbench-mcp/master/docs/agent-setup.md
If you cannot access it, ask me to attach the guide. Use placeholders.
Never ask for or read secrets. Let me enter them privately.
Ask before making changes. Verify the connection with health_check.
```

[View the guide your agent will use](docs/agent-setup.md). Keep passwords and keys out of chat.

### Choose a deployment method

You can deploy `workbench-mcp` to your own Cloudflare account in two ways:

1. **One-click wizard (recommended for first-time setup)**: click **Deploy to Cloudflare** above to clone this repository into your GitHub/GitLab account and publish a Worker on `*.workers.dev` — no custom domain required.
2. **CLI deployment (`cf`)**: clone the repository locally and deploy with `npm run deploy`.

> The wizard may show secret fields from the template. Enter secrets only in Cloudflare's secret fields and leave unused backend credentials out. You can also [add runtime secrets after deployment](#3-add-runtime-secrets-after-deployment). Check both `/healthz` and `/readyz` after publication. Protected OAuth and MCP operations remain locked until the runtime configuration passes validation.

### Before you deploy (prerequisites)

Prepare the following items before configuring your Worker (you never need credentials for an unused execution backend):

1. **A Cloudflare account** (a `*.workers.dev` subdomain is enough; custom domains are optional).
2. **A GitHub App** with **Read and write** repository permissions for **Contents**, **Issues**, and **Pull requests**, installed only on the repositories you plan to connect.
   - Set `GITHUB_APP_ID` to the positive numeric **App ID** or the **Client ID** from the same GitHub App registration. Either identifies the App when the Worker [signs a JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app). Use that App's downloaded private key PEM for `GITHUB_APP_PRIVATE_KEY`.
   - **Omit `GITHUB_INSTALLATION_ID` by default.** When the Worker needs a new GitHub token, it looks up the installation for the repository owner. If you specify an **Installation ID**, use the positive integer identifying that installation. Neither the App ID nor the Client ID belongs here.
   - Leave **Request user authorization (OAuth) during installation** unchecked for Workbench. The Worker acts as the App installation. That option asks GitHub users to authorize the App to act on their behalf. MCP clients sign in separately through Workbench OAuth.
3. **OAuth secrets** (generated locally — keep them out of Git, URLs, and logs):
   - `OAUTH_SIGNING_KEY`: a long random secret (`openssl rand -hex 32`).
   - `MCP_OAUTH_PASSWORD_HASH`: an admin password hash (`pbkdf2_sha256`, `1000`–`50000` iterations, `>= 16`-byte salt, `32`-byte SHA-256 verifier, standard padded Base64):
     ```sh
     python3 - <<'EOF'
     import hashlib, os, base64, getpass
     pw = getpass.getpass("admin password: ").encode()
     salt = os.urandom(16)
     h = hashlib.pbkdf2_hmac("sha256", pw, salt, 10000)
     print("pbkdf2_sha256:10000:%s:%s" % (base64.b64encode(salt).decode(), base64.b64encode(h).decode()))
     EOF
     ```
4. **An execution environment — choose either**:
   - **Option A (InstaBox)**: an InstaBox machine with its `INSTABOX_API_KEY` and `INSTABOX_MACHINE_ID`.
   - **Option B (Local / self-hosted runner)**: a **dedicated non-root execution environment** (such as a dedicated VM, container, or isolated non-root OS account) with narrowly scoped credentials and **no unrelated host data**, reachable by the Worker over HTTPS (for example via Cloudflare Tunnel or a TLS reverse proxy). Do not run the runner on a personal workstation containing unrelated personal files or broad host credentials. Review the [Execution trust boundary](#execution-trust-boundary-local--self-hosted-runner) before enabling Option B.
   - **Required tools on the execution host**: `node` (Node.js 20+), `bash`, `git`, and `python3` (`gh` and `cf` are installed automatically by `init_workspace` when needed).
   - **Supported platforms (Option B)**: Linux and macOS (POSIX environments with `bash` and POSIX absolute paths; native Windows paths are not supported).

## Option 1: Deploy to Cloudflare (wizard)

### 1. Launch and publish the Worker

1. Click the **Deploy to Cloudflare** button in [Quick Start](#quick-start).
2. Sign in to Cloudflare, authorize your GitHub/GitLab account, and choose a repository name and Worker name (for example `workbench-mcp`). Workers Builds deploys to the Worker name you choose even if it differs from `worker.name` in `cloudflare.config.ts`.
3. Keep the default build and deploy commands (`npx cf build`, `npx cf deploy --prebuilt`, `npx cf previews deploy`) and click **Create and deploy**.
4. Check that the production `workers.dev` URL is enabled. A live Worker with no runtime secrets should return the following responses. If you already configured the Worker, `/readyz` may return HTTP 200 with `{"ready":true}`.
   ```sh
   curl -i https://<your-worker>.<your-subdomain>.workers.dev/healthz
   # HTTP 200: {"ok":true}

   curl -i https://<your-worker>.<your-subdomain>.workers.dev/readyz
   # HTTP 503: {"ready":false}
   ```

   If Cloudflare instead reports HTTP 500 with error 1101, check the Worker exception in the dashboard before continuing. See [issue #17](https://github.com/soldcoin/workbench-mcp/issues/17) for the reported first-run failure.

### 2. (Option B only) Start your self-hosted runner

Skip this step if you are using InstaBox. See [Starting the local / self-hosted runner](#starting-the-local--self-hosted-runner) below to start `npm run runner` inside a dedicated non-root environment and expose it over HTTPS.

### 3. Add runtime secrets after deployment

In the Cloudflare dashboard, open **Workers & Pages** -> your Worker -> **Settings** -> **Variables and Secrets** -> **Add**, choose type **Secret**, and add:

- **Five mandatory core secrets** (required for every deployment):
  - `WORKSPACE_DIR` (e.g. `/data/home/workspaces/project-a` for InstaBox, or `/home/runner/workbench/workspaces/project-a` for Option B)
  - `GITHUB_APP_ID` (App ID or Client ID)
  - `GITHUB_APP_PRIVATE_KEY`
  - `OAUTH_SIGNING_KEY`
  - `MCP_OAUTH_PASSWORD_HASH`
- **Your chosen execution backend's secrets** (only one set is needed):
  - **Option A (InstaBox)**: `INSTABOX_API_KEY`, `INSTABOX_MACHINE_ID` (optional: `EXECUTION_BACKEND=instabox`, `INSTABOX_API_BASE`).
  - **Option B (Local / self-hosted runner)**: `RUNNER_URL`, `RUNNER_TOKEN`, `WORKBENCH_HOME`. We recommend setting `EXECUTION_BACKEND=local` explicitly and leaving `INSTABOX_*` unset to prevent accidental selection of InstaBox.
- **Your workspace registry** (`WORKSPACES_JSON`): define your real repositories (see [`WORKSPACES_JSON` example](#workspaces_json-example)). Never commit real repository configs to Git.
- **Optional secrets**: `GITHUB_INSTALLATION_ID` (skip for automatic discovery, or use a verified numeric installation ID), `MAIN_HOST` (not needed on `workers.dev`), `OAUTH_LOGO_URI` (optional query-free HTTPS `logo_uri` override for clients with strict image CSP, such as Gemini web), and `CF_API_TOKEN` / `CF_ACCOUNT_ID` (only for workspaces with `profile.cf = true`).

Save and deploy the secret changes, then re-check `/readyz`:

```sh
curl -i https://<your-worker>.<your-subdomain>.workers.dev/readyz
# HTTP 200: {"ready":true}
```

`/readyz` validates configuration locally without contacting GitHub, waking a backend, or executing commands, and never exposes secret names, values, workspace details, or raw error messages.

### 4. Derive your `workers.dev` endpoint and run your first MCP health check

Each workspace registered in `WORKSPACES_JSON` is pinned by path on `workers.dev`:

```text
https://<your-worker>.<your-subdomain>.workers.dev/mcp/<workspace-id>
```

For example, if your Worker URL is `https://workbench-mcp.<your-subdomain>.workers.dev` and `WORKSPACES_JSON` defines `"project-a"`, your connector URL is:

```text
https://workbench-mcp.<your-subdomain>.workers.dev/mcp/project-a
```

1. Verify OAuth discovery responds on your Worker:
   ```sh
   curl https://<your-worker>.<your-subdomain>.workers.dev/.well-known/oauth-authorization-server
   curl https://<your-worker>.<your-subdomain>.workers.dev/.well-known/oauth-protected-resource/mcp/project-a
   ```
2. Add the `/mcp/<workspace-id>` URL as a remote MCP connector in your MCP client.
3. Complete the OAuth sign-in prompt using the admin password matching `MCP_OAUTH_PASSWORD_HASH`.
4. Confirm your client discovers the workspace's tools (`tools/list`).
5. Run `init_workspace` once to clone the repository and set Git identity on the execution host, then run the read-only `health_check` tool to verify end-to-end GitHub and execution-host connectivity.

## Option 2: Deploy with the CLI (`cf`)

### 1. Install and run tests

```sh
npm install
npm test
```

### 2. (Option B only) Start the local / self-hosted runner

Skip this step if you are using InstaBox.

#### Starting the local / self-hosted runner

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

### 3. First deploy (create the Worker)

A brand-new Worker must be published before `cf workers secrets update` can attach secrets to it.

Deploy to `*.workers.dev` (path mode `/mcp/<workspace>`):

```sh
npm run deploy
```

Or deploy with custom domains (main host plus one subdomain per workspace):

```sh
WORKBENCH_DOMAINS="workbench.example.com,project-a.example.com,project-b.example.com" npm run deploy
```

> **Optional one-step CLI deploy with secrets**: if you prefer to upload secrets during the initial deploy from a local, gitignored JSON file (`*.local.json` is already in `.gitignore`) or a file outside the checkout, run `npx cf deploy --secrets-file secrets.local.json` (never commit secrets files).

To disable the `workers.dev` route after custom-domain cutover:

```sh
WORKBENCH_DOMAINS="workbench.example.com,project-a.example.com,project-b.example.com" \
WORKBENCH_WORKERS_DEV="false" \
npm run deploy
```

### 4. Configure Worker secrets (initial setup vs. later rotation)

After the Worker exists, set each secret by name using `npx cf workers secrets update <SECRET_NAME> --type secret_text`. Omitting `--text` causes `cf` to prompt interactively with masked input (or read from stdin in non-interactive shells), keeping secret values out of shell history and process arguments:

```sh
# Set one named secret interactively (prompts securely for the value):
npx cf workers secrets update WORKSPACE_DIR --type secret_text

# Or redirect a file / multi-line value (such as a GitHub App PEM key):
npx cf workers secrets update GITHUB_APP_PRIVATE_KEY --type secret_text < path/to/github-app.pem
```

Repeat for the five core secrets (`WORKSPACE_DIR`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `OAUTH_SIGNING_KEY`, `MCP_OAUTH_PASSWORD_HASH`), your selected backend's secrets, and only the optional secrets you need (`WORKSPACES_JSON`, `MAIN_HOST`, `OAUTH_LOGO_URI`, `GITHUB_INSTALLATION_ID`, `CF_API_TOKEN`, `CF_ACCOUNT_ID`). Skip `GITHUB_INSTALLATION_ID` for automatic discovery. You can verify configured secret names at any time with `npx cf workers secrets list`.

- **Subsequent redeploys (`npm run deploy`)**: `cf deploy` preserves existing remote Worker secrets (`keepSecrets: true`), so you do not need to re-upload secrets when deploying code updates.
- **Later secret rotation**: update only the rotated secret with `npx cf workers secrets update <SECRET_NAME> --type secret_text` (or in the Cloudflare dashboard) without re-sending other secrets.

### 5. Verify liveness and readiness

```sh
curl https://workbench-mcp.<your-subdomain>.workers.dev/healthz
# {"ok":true}

curl https://workbench-mcp.<your-subdomain>.workers.dev/readyz
# {"ready":true}
```

Both `/healthz` (`{"ok":true}`) and `/readyz` (`{"ready":true}` or HTTP `503` `{"ready":false}`) return minimal responses without exposing registered workspaces, secret names, paths, or internal diagnostics. Detailed workspace status is available only through authenticated MCP tools.

## Troubleshooting missing configuration

| Symptom | Likely cause | What to check / fix |
| --- | --- | --- |
| `GET /readyz` returns HTTP `503` `{"ready":false}` | One or more required core secrets, optional-when-set secrets, or selected-backend secrets are missing or malformed. | Verify all 5 core secrets (`WORKSPACE_DIR`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `OAUTH_SIGNING_KEY`, `MCP_OAUTH_PASSWORD_HASH`) and the secrets for your chosen backend (`INSTABOX_API_KEY` + `INSTABOX_MACHINE_ID`, or `RUNNER_URL` + `RUNNER_TOKEN`). Check that `WORKSPACE_DIR` is a normalized absolute path with no leading/trailing whitespace or control characters; `GITHUB_APP_ID` is a positive numeric App ID or GitHub App Client ID (`Iv1.*` / `Iv23li*`); `MCP_OAUTH_PASSWORD_HASH` uses `pbkdf2_sha256` with `1000`–`50000` iterations, a `>= 16`-byte salt, and a `32`-byte SHA-256 verifier in canonical padded Base64 (regenerate with the command above if an older non-standard hash fails); `GITHUB_APP_PRIVATE_KEY` is an importable RSA private key PEM (`RSA PRIVATE KEY` or PKCS#8 `PRIVATE KEY`); `GITHUB_INSTALLATION_ID` (when set) is a positive integer; `RUNNER_TOKEN` / `INSTABOX_API_KEY` are printable ASCII without whitespace or control characters; and `RUNNER_URL` / `INSTABOX_API_BASE` are `http://` or `https://` base URLs without credentials (userinfo), query strings, or fragments. |
| OAuth discovery omits `logo_uri`, or `scripts/check-readiness.mjs` flags `OAUTH_LOGO_URI` | `OAUTH_LOGO_URI` violates this Worker's URL policy. Rejected values do not fail `/readyz` or block OAuth/MCP traffic, so existing sessions keep working while `logo_uri` is omitted. | Set `OAUTH_LOGO_URI` to a valid `https://` URL pointing to a stable, public, credential-free image asset with no userinfo, query string, fragment, backslashes, internal whitespace, or ASCII/C1 control characters (use a versioned path for cache updates; space-only values are treated as unset, while control characters in otherwise blank values are rejected), or unset it to use the default favicon fallback. |
| OAuth (`/oauth/register`, `/oauth/authorize`, `/oauth/approve`, `/oauth/token`) or `/mcp/<workspace>` returns HTTP `503` | The Worker is not ready (`GET /readyz` is `503`) because core or backend secrets are missing or invalid. Protected operations fail closed even if a client holds a previously issued token. | Complete runtime secret setup and confirm `GET /readyz` returns HTTP `200` `{"ready":true}`. |
| `POST /mcp/<workspace>` or `/.well-known/oauth-protected-resource/mcp/<workspace>` returns HTTP `404` | The `<workspace>` ID in the URL does not match a key in `WORKSPACES_JSON` (or you called `/mcp` without `/<workspace>` on `*.workers.dev`). | Check the workspace keys in `WORKSPACES_JSON` (lowercase alphanumeric/hyphens) and use `https://<worker>.<subdomain>.workers.dev/mcp/<workspace-id>`. |
| `GET /healthz` (and non-`/readyz` routes) return HTTP `500` `{"error":"server_error"}` while `GET /readyz` returns `503` | `WORKSPACES_JSON`, `MAIN_HOST`, or `WORKBENCH_HOME` is syntactically invalid. | Validate `WORKSPACES_JSON` with `jq .`, ensure `MAIN_HOST` is a bare hostname (no `https://` or path), and ensure `WORKBENCH_HOME` is an absolute path without `..`. |
| Tool call fails with `workspace <id> is not configured yet` | The workspace entry has `repoOwner: null` / `repoName: null` (for example the built-in `project-b` placeholder). | Set `repoOwner` and `repoName` in `WORKSPACES_JSON` and install your GitHub App on that repository. |
| Tool call fails with GitHub installation or auth error | GitHub App is not installed on the target repository owner, or `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` do not match. | Install the GitHub App on the target repository with Read & write permissions for Contents, Issues, and Pull requests, and verify `GITHUB_APP_ID` matches the key's App. |

### Existing connectors return 503 after an upgrade

The readiness check runs **before** OAuth token verification and MCP requests. A previously working refresh token can therefore receive a 503 even when its signature is valid. Reconnecting cannot clear a configuration failure.

From a trusted checkout with the same validators as the affected Worker, run this offline with Node.js 22+ and an existing protected JSON input outside the repository. No package installation, network access or Cloudflare login is needed.

```sh
node scripts/check-readiness.mjs < /secure/path/worker-bindings.json
```

Use a single JSON object mapping binding names to their exact string values. Include the five core settings, the selected backend's settings and any configured optional settings used by readiness. Omit unrelated credentials such as Cloudflare API tokens. Keep IDs as strings and `WORKSPACES_JSON` as a JSON-encoded string. Preserve whitespace and newlines. You can pipe the same JSON directly from a trusted local secret manager. Keep values out of shell history, chat, issues and CI.

- Exit **0** prints `[]`. The local configuration passes. This cannot verify the deployed bindings, remote credentials or backend connectivity.
- Exit **1** prints field names and fixed categories only, for example `[{"field":"MCP_OAUTH_PASSWORD_HASH","category":"invalid_hash"}]`. Use the table above and rerun after correcting the indicated settings locally.
- Exit **2** indicates invalid input or a failed check. Do not share the input or raw validator errors. If the exact local configuration is unavailable or passes while the Worker fails, binding names and HTTP status alone cannot identify the field. Request an authorized private check of the effective bindings for the affected version.

A Client ID in `GITHUB_INSTALLATION_ID` blocks readiness, OAuth refresh and MCP requests. Remove only that optional setting to restore automatic discovery. Keep the existing `GITHUB_APP_ID`, App private key and OAuth signing key unchanged. A successful `/readyz` check verifies the configuration format. The first tool call that needs a new GitHub token exercises discovery.

The previous password verifier could accept a 15-byte salt. The documented generator uses 16 bytes. If the hash is rejected, use the [password hash instructions](#before-you-deploy-prerequisites) with the same admin password to replace only that hash. Keep `OAUTH_SIGNING_KEY` **byte-for-byte identical**, including any leading or trailing whitespace. Changing it revokes existing sessions.

After an authorized correction, check `/readyz` for 200, then use an existing connector to refresh, list tools and call `health_check` on the intended workspace. An expired or revoked token can still require a new login.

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

| Secret | Required at runtime | Description |
| --- | --- | --- |
| `WORKSPACE_DIR` | Yes (core) | Default fallback working directory on the execution host (normalized absolute POSIX path, e.g. `/data/home/workspaces/project-a` or `/home/runner/workbench/workspaces/project-a`). |
| `GITHUB_APP_ID` | Yes (core) | Positive numeric GitHub App ID (or GitHub App Client ID such as `Iv1.*` / `Iv23li*`). |
| `GITHUB_APP_PRIVATE_KEY` | Yes (core) | GitHub App private key PEM (PKCS#1, PKCS#8, `\n`-escaped, or base64-encoded PEM). |
| `OAUTH_SIGNING_KEY` | Yes (core) | Long random HMAC secret for signing OAuth tokens. Rotate to revoke all sessions. |
| `MCP_OAUTH_PASSWORD_HASH` | Yes (core) | Admin password hash (`pbkdf2_sha256:10000:<salt_b64>:<hash_b64>`, `1000`–`50000` iterations, `>= 16`-byte salt, `32`-byte SHA-256 verifier, canonical padded Base64). |
| `EXECUTION_BACKEND` | Optional | Execution backend: `instabox` or `local`. Auto-detects `instabox` when InstaBox secrets are set, or `local` when only `RUNNER_URL` is set; fails closed on invalid values. |
| `INSTABOX_API_KEY` | Conditional (`instabox`) | InstaBox API key (required only when using the `instabox` backend; printable ASCII without whitespace). |
| `INSTABOX_MACHINE_ID` | Conditional (`instabox`) | Target InstaBox machine ID (required only when using the `instabox` backend; printable ASCII path segment). |
| `INSTABOX_API_BASE` | Optional (`instabox`) | InstaBox API base URL override (defaults to `https://api.instabox.sh`; must not include credentials, query strings, or fragments). |
| `RUNNER_URL` | Conditional (`local`) | Base URL of the local / self-hosted runner (required only when using the `local` backend, e.g. `https://runner.example.com`; must not include credentials, query strings, or fragments). |
| `RUNNER_TOKEN` | Conditional (`local`) | Bearer token matching the runner's `RUNNER_TOKEN_FILE` or `RUNNER_TOKEN` (required only when using the `local` backend; printable ASCII without whitespace). |
| `WORKBENCH_HOME` | Optional | Base directory on the execution host (defaults to `/data/home`). Workspace clones default to `<WORKBENCH_HOME>/workspaces/<id>`. |
| `WORKSPACES_JSON` | Optional | JSON map of workspaces (see example below). Falls back to built-in `project-a` / `project-b` examples when unset; fails closed on invalid JSON or missing required fields. |
| `MAIN_HOST` | Optional | Bare main hostname (e.g. `workbench.example.com`). Derived from the request `Host` when unset; not needed on `*.workers.dev`. |
| `OAUTH_LOGO_URI` | Optional | Optional override for `logo_uri` in OAuth discovery metadata. Under this Worker's policy, it must be a valid `https://` URL with a canonical host and no userinfo, query string, fragment, backslashes, internal whitespace, or ASCII/C1 control characters (`U+0000`–`U+001F`, `U+007F`–`U+009F`); leading/trailing ASCII spaces are trimmed and space-only values are treated as unset, while control characters are rejected anywhere (including otherwise blank values). Because the entire URL is publicly visible in unauthenticated OAuth metadata, point it only at a stable, public, credential-free image asset and use a versioned path (e.g. `/v2/workbench-icon.png`) for cache updates. Defaults to `https://www.google.com/s2/favicons?domain=<host>&sz=128`; rejected values omit `logo_uri` without disrupting traffic and are flagged by `scripts/check-readiness.mjs`. |
| `GITHUB_INSTALLATION_ID` | Optional | Omit for automatic discovery by repository owner. If set, use the positive numeric ID of the installation, distinct from the App ID and Client ID. |
| `CF_API_TOKEN` | Conditional (`profile.cf`) | Scoped Cloudflare API token, required only when a workspace sets `profile.cf = true`. |
| `CF_ACCOUNT_ID` | Conditional (`profile.cf`) | Cloudflare account ID for workspaces with `profile.cf = true`. |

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
      "mapFile": "docs/ARCHITECTURE.md",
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

For end-to-end local testing without InstaBox, run `npm run runner` in a dedicated non-root environment or temporary directory (`RUNNER_ROOT=$(mktemp -d)`) and set `EXECUTION_BACKEND=local`, `RUNNER_URL=http://127.0.0.1:8788`, `WORKBENCH_HOME`, and `RUNNER_TOKEN` in `.dev.vars` (along with the five core secrets).

## Adding connectors

- **Single workspace or `workers.dev` / path-capable MCP clients**: add connectors using path mode:
  - `https://workbench-mcp.<your-subdomain>.workers.dev/mcp/project-a`
  - `https://workbench.example.com/mcp/project-a`
- **Multiple workspaces with custom subdomains (host mode)**: configure custom subdomains and add one connector per workspace:
  - `https://project-a.example.com/mcp`
  - `https://project-b.example.com/mcp`
- Approve the OAuth prompt with your admin password, then invoke `init_workspace` once in each new workspace to clone the repository and configure Git identity on the execution host.

### Connector icons in Gemini web

- The Worker serves its 256x256 PNG icon at `/icon.png`, `/favicon.png`, and `/favicon.ico` (supporting `GET`/`HEAD`, `405` on unsupported methods, explicit `Content-Length`, and `X-Content-Type-Options: nosniff`), serves minimal discovery HTML at `/` (supporting `GET`/`HEAD` and `405` on unsupported methods), and advertises an embedded 64x64 transparent PNG `data:` URI in MCP `initialize` (`serverInfo.icons`) and `tools/list` (`tools[].icons`).
- `logo_uri` in OAuth discovery metadata (`/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/...`) is optional metadata (see [OpenID Federation §5.2.2](https://openid.net/specs/openid-federation-1_0.html#section-5.2.2)). Under this Worker's policy, `OAUTH_LOGO_URI` must be a valid `https://` URL for a stable, public, credential-free image asset with no query string or fragment (and no userinfo, backslashes, internal whitespace, or ASCII/C1 control characters), because the entire URL is publicly visible in unauthenticated OAuth discovery responses. Use a versioned path (for example `/v2/workbench-icon.png`) for cache updates rather than a query string.
- In reported Gemini web sessions, `img-src` Content Security Policy has blocked third-party Worker hosts (`blocked:csp`) while allowing Google-owned image hosts (such as `*.google.com`, `*.gstatic.com`, `*.googleusercontent.com`, and `*.googleapis.com`) plus `data:`/`blob:`, and the default `https://www.google.com/s2/favicons?domain=<host>&sz=128` fallback can return HTTP `404` with a generic globe icon until Google indexes the host (including separately per workspace subdomain).
- To avoid relying on favicon indexing in Gemini web, host a public copy of `/icon.png` on a Google-allowlisted `https://` origin (for example `https://storage.googleapis.com/<bucket>/v1/workbench-icon.png`) and set `OAUTH_LOGO_URI` as an optional Worker secret. Verify the final image URL (after any redirects), HTTP response status/content type, and cache headers before rollout. Clients without Gemini's `img-src` restriction can also point `OAUTH_LOGO_URI` directly to `https://<your-worker-host>/icon.png`.
- If `OAUTH_LOGO_URI` is set to a rejected value (including one containing a query string, userinfo, or control characters), the Worker omits `logo_uri` from both OAuth discovery responses without printing or leaking its value and without failing `/readyz`, OAuth token refresh, or MCP traffic; run `node scripts/check-readiness.mjs` offline to diagnose an invalid override.

## Adding a workspace

1. Install your GitHub App on the new repository.
2. Add the new `<workspace-id>` entry to `WORKSPACES_JSON` and update the secret with `npx cf workers secrets update WORKSPACES_JSON --type secret_text` (or pipe `jq -c . workspaces.local.json` into it).
3. If using host mode, append `<workspace-id>.example.com` to `WORKBENCH_DOMAINS` and run `npm run deploy`.
4. Add the new connector URL in your MCP client and run `init_workspace`.

## Worktrees

Workbench MCP tools accept `worktree` (a slug such as `issue-42`) and `worktree_location` (`internal` or `external`) so parallel tasks run in their own git working tree without modifying the primary checkout:

- **`internal` (default)**: `<cloneDir>/.worktrees/<slug>`. Node.js ancestor resolution can walk up to the primary checkout's `node_modules/`, but tools that inspect project-local `node_modules/` directly (such as `cf build`) still require running `npm ci` inside the worktree.
- **`external`**: `<WORKBENCH_HOME>/workspaces/.worktrees/<workspace>/<slug>` (default `/data/home/workspaces/.worktrees/<workspace>/<slug>`). Placed outside `<cloneDir>` so Node.js will not fall back to the primary checkout's `node_modules/`, making it the better choice when a branch changes `package.json` or `package-lock.json`. Node.js still searches shared ancestor directories above the external worktree (such as `<WORKBENCH_HOME>/workspaces/node_modules/`), so strict isolation also requires keeping shared parent directories free of `node_modules/` and stray config files.

See [docs/worktrees.md](docs/worktrees.md) for ancestor resolution limits, selection criteria, verified `npm ci` and lockfile-change steps, and cleanup guidance.

## License

MIT. See [LICENSE](LICENSE).
