// workbench-mcp — multi-workspace MCP bridge (Worker front door).
//
// Clients (Gemini web first) connect per workspace, pinned by URL:
//   path mode (tried first): https://workbench.example.com/mcp/<workspace>
//   host mode (fallback):    https://<workspace>.example.com/mcp
// Both resolve to the same WorkspaceContext and tool core. The model never
// names the workspace, so a call cannot land in the wrong project.
//
//   client --OAuth 2.1--> this Worker (streamable HTTP JSON-RPC)
//     --X-API-Key / Bearer--> InstaBox machine or self-hosted runner
//     --GitHub App JWT--> installation token (your GitHub App,
//                    installed on each workspace repo)
//
// No build step: plain ESM, deployable as-is with the cf CLI config in
// ../cloudflare.config.ts. Secrets are Worker secrets only; see README.

import {
  authorizationServerMetadata,
  protectedResourceMetadata,
  handleRegister,
  handleAuthorize,
  handleApprovePage,
  handleApproveSubmit,
  handleToken,
  verifyAccessToken,
} from "./oauth.js";
import { isRuntimeReady, validateRuntimeConfig } from "./config.js";
import { toolsForWorkspace, callTool } from "./tools.js";
import { ICON_PNG_BASE64, ICON_DATA_URI } from "./icon.js";
import {
  SERVICE_NAME, SERVICE_VERSION, getWorkspaces, getWorkspace,
  resolveMainHost, resolveWorkspaceRoute, instructionsForWorkspace,
} from "./workspaces.js";

const SERVER_INFO = { name: SERVICE_NAME, version: SERVICE_VERSION };
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function serviceUnavailableResponse() {
  return json({ error: "service_unavailable" }, 503, { "Cache-Control": "no-store" });
}

function rpcResult(id, result, extraHeaders = {}) {
  return json({ jsonrpc: "2.0", id, result }, 200, extraHeaders);
}

function rpcError(id, code, message) {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

async function handleMcp(request, env, deps, route) {
  if (request.method === "GET" || request.method === "DELETE") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  if (!(await isRuntimeReady(env))) {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: -32000, message: "service unavailable" } },
      503,
      { "Cache-Control": "no-store" },
    );
  }

  const ws = route.workspace;
  const auth = await verifyAccessToken(request, env).catch(() => null);
  // Token workspace claim (from the OAuth resource indicator) must match
  // the workspace this URL pins when present; absence is tolerated because
  // some clients omit the resource indicator — the URL still pins it.
  if (!auth || (auth.workspace && auth.workspace !== ws.id)) {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } },
      401,
      { "WWW-Authenticate": `Bearer resource_metadata="${route.metadataUrl}"` },
    );
  }

  let message;
  try {
    message = await request.json();
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  if (Array.isArray(message)) return rpcError(null, -32600, "batch requests not supported");
  const { id, method, params } = message || {};
  if (id === undefined || id === null) {
    return new Response(null, { status: 202 });
  }

  const tools = toolsForWorkspace(ws);
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          ...SERVER_INFO,
          icons: [{ src: ICON_DATA_URI, mimeType: "image/png", sizes: ["64x64"] }],
        },
        instructions: instructionsForWorkspace(ws),
      }, { "Mcp-Session-Id": crypto.randomUUID() });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: tools.map((t) => ({
          ...t,
          icons: [{ src: ICON_DATA_URI, mimeType: "image/png", sizes: ["64x64"] }],
        })),
      });
    case "tools/call": {
      const name = params?.name;
      if (!tools.some((t) => t.name === name)) return rpcError(id, -32602, `unknown tool: ${name}`);
      try {
        const result = await callTool(name, params?.arguments || {}, env, { ...deps, workspace: ws });
        return rpcResult(id, result);
      } catch (err) {
        return rpcResult(id, {
          content: [{ type: "text", text: `error: ${err.message || String(err)}` }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

function iconResponse(request) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const bin = atob(ICON_PNG_BASE64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(request.method === "HEAD" ? null : bytes, {
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function effectiveRequestUrl(request) {
  const url = new URL(request.url);
  const hostHeader = request.headers.get("host")?.trim();
  if (
    hostHeader &&
    hostHeader.toLowerCase() !== url.host.toLowerCase() &&
    /^(?:localhost|[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?$/i.test(hostHeader)
  ) {
    const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (proto === "https" || proto === "http") url.protocol = `${proto}:`;
    url.host = hostHeader;
  }
  return url;
}

export async function handleRequest(request, env = {}, deps = {}) {
  const url = effectiveRequestUrl(request);
  const origin = url.origin;
  try {
    if (url.pathname === "/readyz") {
      const { ready } = await validateRuntimeConfig(env);
      return json({ ready }, ready ? 200 : 503, { "Cache-Control": "no-store" });
    }

    getWorkspaces(env);
    resolveMainHost(env, url);
    switch (url.pathname) {
      case "/icon.png":
      case "/favicon.png":
      case "/favicon.ico":
        return iconResponse(request);
      case "/": {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
        }
        // Minimal homepage so favicon crawlers can discover /icon.png when the
        // default s2/favicons logo_uri fallback is used. Served on every host
        // so each workspace subdomain exposes the same icon metadata.
        const html =
          '<!doctype html><html><head><title>workbench-mcp</title>' +
          '<link rel="icon" type="image/png" sizes="256x256" href="/icon.png">' +
          '<link rel="shortcut icon" href="/favicon.ico"></head>' +
          '<body>workbench-mcp</body></html>';
        return new Response(request.method === "HEAD" ? null : html, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      case "/healthz":
        return json({ ok: true });
      case "/.well-known/oauth-authorization-server":
        return json(authorizationServerMetadata(origin, env));
      case "/oauth/register":
        if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        if (!(await isRuntimeReady(env))) return serviceUnavailableResponse();
        return await handleRegister(request, env);
      case "/oauth/authorize":
        if (!(await isRuntimeReady(env))) return serviceUnavailableResponse();
        return await handleAuthorize(request, env, origin);
      case "/oauth/approve":
        if (!(await isRuntimeReady(env))) return serviceUnavailableResponse();
        return await (request.method === "POST" ? handleApproveSubmit(request, env) : handleApprovePage(request, env));
      case "/oauth/token":
        if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        if (!(await isRuntimeReady(env))) return serviceUnavailableResponse();
        return await handleToken(request, env);
      default:
        break;
    }

    // Protected-resource metadata, path form:
    // /.well-known/oauth-protected-resource/mcp/<workspace>
    const metaMatch = url.pathname.match(
      /^\/\.well-known\/oauth-protected-resource\/mcp\/([a-z0-9][a-z0-9-]*)\/?$/,
    );
    if (metaMatch) {
      const ws = getWorkspace(metaMatch[1], env);
      if (!ws) return json({ error: "not_found" }, 404);
      const route = resolveWorkspaceRoute(new URL(`/mcp/${ws.id}`, origin), env);
      return json(protectedResourceMetadata(origin, route, env));
    }
    // Protected-resource metadata, host form (workspace subdomain).
    if (
      url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
      url.pathname === "/.well-known/oauth-protected-resource"
    ) {
      const route = resolveWorkspaceRoute(new URL("/mcp", origin), env);
      if (!route) return json({ error: "not_found" }, 404);
      return json(protectedResourceMetadata(origin, route, env));
    }

    // MCP endpoints: /mcp/<workspace> (path) or /mcp on a workspace
    // subdomain (host). Unknown workspace fails closed with 404.
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      const route = resolveWorkspaceRoute(url, env);
      if (!route) {
        return json({ error: "not_found" }, 404);
      }
      return await handleMcp(request, env, deps, route);
    }

    return new Response("Not Found", { status: 404 });
  } catch {
    return json({ error: "server_error" }, 500);
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
