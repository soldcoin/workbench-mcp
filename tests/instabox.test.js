import { test } from "node:test";
import assert from "node:assert/strict";
import { InstaBoxClient } from "../src/instabox.js";

const ENV = { INSTABOX_API_KEY: "ibk_test_placeholder", INSTABOX_MACHINE_ID: "m_test", WORKSPACE_DIR: "/data/home/workspaces/project-a" };

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", headers: init.headers || {}, body: init.body });
    return handler(calls.length, String(url), init);
  };
  return { calls, fetchImpl };
}

const jsonRes = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });

test("withLease: PUT lease -> work -> DELETE lease, in order", async () => {
  const { calls, fetchImpl } = mockFetch((n, url, init) => {
    if (url.includes("/activity-leases/")) return new Response(null, { status: init.method === "PUT" ? 200 : 204 });
    return jsonRes({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false, truncated: false });
  });
  const client = new InstaBoxClient(ENV, { fetchImpl, sleepImpl: async () => {} });
  const result = await client.withLease(300, () => client.exec({ cmd: "git status", timeoutSeconds: 60 }));
  assert.equal(result.stdout, "ok");
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /\/v1\/machines\/m_test\/activity-leases\/workbench-/);
  assert.equal(calls[0].method, "PUT");
  assert.deepEqual(JSON.parse(calls[0].body), { ttlSeconds: 300 });
  assert.equal(calls[0].headers["X-API-Key"], "ibk_test_placeholder");
  assert.match(calls[1].url, /\/exec$/);
  const execBody = JSON.parse(calls[1].body);
  assert.equal(execBody.cmd, "git status");
  assert.equal(execBody.cwd, "/data/home/workspaces/project-a");
  assert.equal(execBody.timeoutSeconds, 60);
  assert.equal(calls[2].method, "DELETE");
  assert.equal(calls[2].url, calls[0].url); // same lease id released
});

test("withLease releases the lease even when work throws", async () => {
  const { calls, fetchImpl } = mockFetch(() => new Response(null, { status: 200 }));
  const client = new InstaBoxClient(ENV, { fetchImpl, sleepImpl: async () => {} });
  await assert.rejects(client.withLease(60, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(calls.at(-1).method, "DELETE");
});

test("exec retries 409 machine_not_running (wake race), then succeeds", async () => {
  let execAttempts = 0;
  const { fetchImpl } = mockFetch((n, url) => {
    if (url.endsWith("/exec")) {
      execAttempts++;
      if (execAttempts < 3) return jsonRes({ code: "machine_not_running", message: "resuming" }, 409, { "Retry-After": "1" });
      return jsonRes({ exitCode: 0, stdout: "awake", stderr: "", timedOut: false, truncated: false });
    }
    return new Response(null, { status: 200 });
  });
  const client = new InstaBoxClient(ENV, { fetchImpl, sleepImpl: async () => {} });
  const result = await client.exec({ cmd: "true" });
  assert.equal(result.stdout, "awake");
  assert.equal(execAttempts, 3);
});

test("exec does NOT retry a non-retryable 503 (command may have run)", async () => {
  let attempts = 0;
  const { fetchImpl } = mockFetch(() => {
    attempts++;
    return jsonRes({ code: "host_unavailable", retryable: false, message: "connection lost" }, 503);
  });
  const client = new InstaBoxClient(ENV, { fetchImpl, sleepImpl: async () => {} });
  await assert.rejects(client.exec({ cmd: "make deploy" }), /503/);
  assert.equal(attempts, 1);
});

test("lease TTL is clamped to 30..3600", async () => {
  const { calls, fetchImpl } = mockFetch(() => new Response(null, { status: 200 }));
  const client = new InstaBoxClient(ENV, { fetchImpl, sleepImpl: async () => {} });
  await client.putLease("x", 5);
  await client.putLease("x", 99999);
  assert.deepEqual(JSON.parse(calls[0].body), { ttlSeconds: 30 });
  assert.deepEqual(JSON.parse(calls[1].body), { ttlSeconds: 3600 });
});

test("exec retries 429 quota_exceeded (command never started), then succeeds", async () => {
  let execAttempts = 0;
  const { fetchImpl } = mockFetch((n, url) => {
    if (url.endsWith("/exec")) {
      execAttempts++;
      if (execAttempts < 3) return jsonRes({ code: "quota_exceeded", message: "exec limit" }, 429, { "Retry-After": "1" });
      return jsonRes({ exitCode: 0, stdout: "ran", stderr: "", timedOut: false, truncated: false });
    }
    return new Response(null, { status: 200 });
  });
  const client = new InstaBoxClient(ENV, { fetchImpl, sleepImpl: async () => {} });
  const result = await client.exec({ cmd: "true" });
  assert.equal(result.stdout, "ran");
  assert.equal(execAttempts, 3);
});
