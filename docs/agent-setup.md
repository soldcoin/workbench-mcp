# Connect your first workbench-mcp workspace

Use this guide with [Copy to Agent](../README.md#copy-to-agent). If you received it as an attachment, the setup commands are in the [public README](https://github.com/soldcoin/workbench-mcp#quick-start).

Help the user connect one GitHub repository to their MCP client. Confirm which repository they want to work on. It may differ from the copy of workbench-mcp that Cloudflare builds.

## Start where the user is

Ask **"Have you already deployed the workbench-mcp Worker to Cloudflare?"** in the user's language. Give one action at a time, explain what success looks like, and wait for the result. If the user is unsure, help them look for the Worker in **Workers & Pages**.

- **New deployment** — Offer [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/soldcoin/workbench-mcp). Keep the default build commands. If the wizard shows secret fields, help the user [choose one execution host](#configure-one-workspace) and enter secrets privately. They can also configure runtime secrets after publication. For the CLI, follow [Option 2](../README.md#option-2-deploy-with-the-cli-cf).
- **Existing deployment** — Keep the current Worker and settings. Check its status before suggesting changes. Skip completed steps.

For a new `workers.dev` deployment, check that the production URL is enabled. Have the user open `/healthz` and `/readyz` on their Worker. They can report just the status codes and booleans.

| Result | Next step |
| --- | --- |
| `/healthz` returns `200 {"ok":true}` | The Worker is live. Check readiness. |
| Cloudflare returns HTTP 500 with error 1101 | Pause setup. Have the user inspect the Worker exception privately. See [issue #17](https://github.com/soldcoin/workbench-mcp/issues/17). |
| `/healthz` returns `500 {"error":"server_error"}` and `/readyz` returns `503 {"ready":false}` | The Worker returned JSON. Have the user privately check the format of `WORKSPACES_JSON`, `MAIN_HOST` and `WORKBENCH_HOME` using the [troubleshooting table](../README.md#troubleshooting-missing-configuration). |
| `/readyz` returns `503 {"ready":false}` | This is expected before configuration. Set up missing entries below or recheck existing settings. |
| `/readyz` returns `200 {"ready":true}` | Confirm the target is in `WORKSPACES_JSON`. If so, [connect and verify](#connect-and-verify). Otherwise, [add a workspace](../README.md#adding-a-workspace). |

## Keep credentials private

Use placeholders in chat. Never request, read, or repeat passwords, keys, tokens, hashes, private configuration files, or unredacted logs. Have the user generate credentials in a private terminal and enter them directly in Cloudflare. Ask for approval before making changes, including deploying, granting access, or initializing a workspace.

## Configure one workspace

1. Help the user choose **one** execution host. Check for Node.js 20+, Bash, Git and Python 3. Only show the settings for the selected host.
   - **InstaBox** uses `INSTABOX_API_KEY` and `INSTABOX_MACHINE_ID`. The default home directory is `/data/home`.
   - **Self-hosted** needs a dedicated non-root Linux or macOS environment. Commands have the host user's privileges. Review the [runner setup](../README.md#starting-the-local--self-hosted-runner) before exposing it over HTTPS. Use `RUNNER_URL`, a matching `RUNNER_TOKEN`, and `WORKBENCH_HOME` equal to the runner's absolute `RUNNER_ROOT`.
     Set `EXECUTION_BACKEND=local` explicitly and leave `INSTABOX_*` unset. With automatic selection, even a leftover placeholder in `INSTABOX_API_KEY` or `INSTABOX_MACHINE_ID` takes precedence over `RUNNER_URL`. Readiness can pass with the wrong backend selected.
2. Guide the user through the [prerequisites](../README.md#before-you-deploy-prerequisites). Limit the GitHub App installation to the target repository with read and write access to Contents, Issues and Pull requests. The user supplies `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` privately and generates `OAUTH_SIGNING_KEY` and `MCP_OAUTH_PASSWORD_HASH` locally using the README commands. The admin password stays with the user.
3. Help the user adapt the following `WORKSPACES_JSON` example privately. Replace the repository owner, name, default branch and Git author details. The key `project-a` is the workspace ID used in the connector URL. For an existing registry, **merge** the new entry locally and preserve the others. The light profile needs no Cloudflare API token.

```json
{
  "project-a": {
    "repoOwner": "example-owner",
    "repoName": "project-a",
    "baseBranch": "main",
    "gitUserName": "example-user",
    "gitUserEmail": "dev@example.com",
    "profile": { "governance": "light" }
  }
}
```

4. For a new setup, set `WORKSPACE_DIR` to the absolute clone path, for example `/data/home/workspaces/project-a` on InstaBox or `/home/runner/workbench/workspaces/project-a` when the runner root is `/home/runner/workbench`.
5. Have the user save the settings as **Secret** entries under **Workers & Pages → their Worker → Settings → Variables and Secrets** and deploy the changes. Recheck `/readyz`. If it still returns 503, use the [troubleshooting table](../README.md#troubleshooting-missing-configuration) to check names and formats privately. Readiness only validates local configuration.

## Connect and verify

1. Ask which MCP client the user uses. Have them add `https://<worker>.<subdomain>.workers.dev/mcp/<workspace-id>` as a remote MCP connector. For the example above, append `/mcp/project-a` to their Worker address. For custom domains, see [Adding connectors](../README.md#adding-connectors).
2. Have the user sign in through OAuth on their Worker and confirm the client can list tools (`tools/list`). For a 404, check the workspace key in the URL. For a 503, return to `/readyz`.
3. Confirm the target repository before running `init_workspace` once for a new workspace. Explain that it clones the repository and configures Git on the host. Skip this step for an initialized workspace.
4. Run the read-only `health_check` through the connector or guide the user to do so. Verify that the workspace branch and GitHub results are available. An empty list is valid. An unavailable result needs investigation. Ask for a redacted summary only.

Report what passed, which checks remain unverified, and the next action if anything failed. Only call the connection verified after the authenticated check succeeds.
