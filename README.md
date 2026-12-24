# workbench-mcp

`workbench-mcp` is a multi-workspace [MCP](https://modelcontextprotocol.io) server running on a single Cloudflare Worker. Each connector URL pins one repository workspace, protects it with single-operator OAuth 2.1, and runs composite Git, GitHub, and shell tools on either an [InstaBox](https://instabox.sh) machine or your own local machine / self-hosted server using short-lived GitHub App installation tokens.

All workspace definitions, governance terms, execution backend settings, and hostnames are configured through Worker environment secrets, so personal repositories and domains stay outside the codebase.

## Deployment

### Prerequisites

1. A Cloudflare account.
2. An execution environment with `git`, `python3`, and `node` available (`gh` and `cf` are installed automatically by `init_workspace` when needed) — choose **either**:
   - **Option A (InstaBox)**: an InstaBox machine.
   - **Option B (Local / self-hosted)**: your own local machine or VPS running the included runner (`npm run runner`), reachable by the Worker over HTTPS (for example via Cloudflare Tunnel or a reverse proxy).
3. A GitHub App with **Read and write** repository permissions for **Contents**, **Issues**, and **Pull requests**, installed on each target repository.

### 1. Install and run tests

```sh
npm install
npm test
```

### 2. (Option B only) Start the local / self-hosted runner

Skip this step if you are using InstaBox.

Generate a strong shared secret and start the runner on your local machine or server:

```sh
export RUNNER_TOKEN="$(openssl rand -hex 32)"
export RUNNER_ROOT="$HOME/workbench"
npm run runner
```

The runner listens on `http://127.0.0.1:8788` by default (`RUNNER_HOST` / `RUNNER_PORT` to override) and confines all file and command paths to `RUNNER_ROOT`.

Expose it to the deployed Worker over HTTPS (for example with Cloudflare Tunnel):

```sh
cloudflared tunnel --url http://127.0.0.1:8788
```

Use the resulting HTTPS URL as `RUNNER_URL`, the same `RUNNER_TOKEN`, and the same `$HOME/workbench` path as `WORKBENCH_HOME` in the Worker secrets below.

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

```sh
npx cf workers secrets update
```

Paste values for the secrets listed in [Environment configuration](#environment-configuration). Leave optional secrets empty if unused.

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
| `RUNNER_TOKEN` | Conditional | Bearer token matching the runner's `RUNNER_TOKEN` (required for `local` backend). |
| `WORKSPACE_DIR` | Yes | Default fallback working directory on the machine (e.g. `/data/home/workspaces/project-a` or `/home/user/workbench/workspaces/project-a`). |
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

Minify to a single line when pasting into `npx cf workers secrets update` or `.dev.vars`:

```sh
jq -c . workspaces.local.json
```

### Local development

```sh
cp .dev.vars.example .dev.vars
npm run dev
```

For end-to-end local testing without InstaBox, run `npm run runner` in a second terminal and set `EXECUTION_BACKEND=local`, `RUNNER_URL=http://127.0.0.1:8788`, and `RUNNER_TOKEN` in `.dev.vars`.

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
2. Add the new `<workspace-id>` entry to `WORKSPACES_JSON` and run `npx cf workers secrets update`.
3. If using host mode, append `<workspace-id>.example.com` to `WORKBENCH_DOMAINS` and run `npm run deploy`.
4. Add the new connector URL in your MCP client and run `init_workspace`.

## License

MIT. See [LICENSE](LICENSE).
