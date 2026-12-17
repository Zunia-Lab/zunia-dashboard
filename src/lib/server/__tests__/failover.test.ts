/**
 * REST failover in `fetchJson`: a GET to a catalog chain's endpoint repeats on
 * the next listed endpoint after a timeout, a network error or a 5xx, and
 * remembers the one that answered. Retired chains have no endpoint at all.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import Module from "node:module";

// `server-only` is a Next build-time marker with no package behind it here.
const mod = Module as unknown as {
  _resolveFilename: (request: string, ...rest: unknown[]) => string;
  _load: (request: string, ...rest: unknown[]) => unknown;
};
const resolveFilename = mod._resolveFilename;
const load = mod._load;
mod._resolveFilename = (request, ...rest) => (request === "server-only" ? "server-only" : resolveFilename(request, ...rest));
mod._load = (request, ...rest) => (request === "server-only" ? {} : load(request, ...rest));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { fetchJson, UpstreamError } = require("../http") as typeof import("../http");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isRetiredChain, locateRestUrl, orderedRestBases, restOf, SERVER_CHAINS } = require("../chains") as typeof import("../chains");

type Chain = (typeof SERVER_CHAINS)[number];

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

const withFallbacks = SERVER_CHAINS.find(
  (chain) => chain.status !== "killed" && (chain.restFallbacks?.length ?? 0) >= 1 && chain.rest,
);
const retired = SERVER_CHAINS.find((chain) => chain.status === "killed");

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("a failing primary falls through to the fallbacks, and the winner is tried first next time", async () => {
  assert.ok(withFallbacks, "the catalog should list at least one chain with fallbacks");
  const chainId = withFallbacks.chainId;
  const bases = orderedRestBases(chainId);
  assert.ok(bases.length >= 2);
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith(bases[0])) throw new TypeError("fetch failed");
    return json(200, { ok: true });
  }) as typeof fetch;

  const body = await fetchJson<{ ok: boolean }>(`${bases[0]}/cosmos/x`, { timeoutMs: 500 });
  assert.equal(body.ok, true);
  assert.equal(calls[0], `${bases[0]}/cosmos/x`);
  assert.equal(calls[1], `${bases[1]}/cosmos/x`);
  assert.equal(restOf(chainId), bases[1]);

  calls.length = 0;
  await fetchJson(`${bases[0]}/cosmos/y`, { timeoutMs: 500 });
  assert.deepEqual(calls, [`${bases[1]}/cosmos/y`]);
});

test("a 5xx fails over but a 4xx is the node's answer", async () => {
  assert.ok(withFallbacks);
  const [primary, second] = orderedRestBases(withFallbacks.chainId);
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    return url.startsWith(primary) ? json(503) : json(404);
  }) as typeof fetch;
  await assert.rejects(
    () => fetchJson(`${primary}/cosmos/z`, { timeoutMs: 500 }),
    (error: unknown) => error instanceof UpstreamError && error.kind === "http" && error.status === 404,
  );
  assert.equal(calls.length, 2);
  assert.ok(calls[1].startsWith(second));
});

test("it never contacts a host that is not in the catalog", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return json(503);
  }) as typeof fetch;
  await assert.rejects(() => fetchJson("https://elsewhere.invalid/x", { timeoutMs: 500 }));
  assert.deepEqual(calls, ["https://elsewhere.invalid/x"]);
});

test("POST is never repeated on another node", async () => {
  assert.ok(withFallbacks);
  const [primary] = orderedRestBases(withFallbacks.chainId);
  let count = 0;
  globalThis.fetch = (async () => {
    count += 1;
    return json(503);
  }) as typeof fetch;
  await assert.rejects(() => fetchJson(`${primary}/cosmos/tx/v1beta1/txs`, { method: "POST", body: "{}", timeoutMs: 500 }));
  assert.equal(count, 1);
});

test("a retired chain has no endpoint", () => {
  assert.ok(retired, "the catalog should carry retired chains");
  assert.equal(isRetiredChain(retired.chainId), true);
  assert.equal(restOf(retired.chainId), null);
});

function chain(chainId: string, rest: string, restFallbacks: string[], status = "live"): Chain {
  return { ...SERVER_CHAINS[0], chainId, rest, restFallbacks, status } as Chain;
}

test("a base two chains list is read as is: the URL does not say which chain it reads", () => {
  const chains = [
    chain("one-1", "https://shared.example/", ["https://one.example"]),
    chain("two-1", "https://shared.example", ["https://two.example"]),
  ];
  assert.equal(locateRestUrl("https://shared.example/cosmos/x", chains), null);
  assert.deepEqual(locateRestUrl("https://one.example/cosmos/x", chains), { chainId: "one-1", path: "/cosmos/x" });
});

test("the longest listed base decides, and single-endpoint or retired chains take no part", () => {
  const chains = [
    chain("host-1", "https://node.example", ["https://host.example"]),
    chain("path-1", "https://node.example/path", ["https://path.example"]),
    chain("alone-1", "https://one.example", []),
    chain("gone-1", "https://host.example", ["https://gone.example"], "killed"),
  ];
  assert.deepEqual(locateRestUrl("https://node.example/path/cosmos/x?y=1", chains), { chainId: "path-1", path: "/cosmos/x?y=1" });
  assert.deepEqual(locateRestUrl("https://node.example/cosmos/x", chains), { chainId: "host-1", path: "/cosmos/x" });
  assert.equal(locateRestUrl("https://node.example.evil/cosmos/x", chains), null);
  assert.equal(locateRestUrl("https://one.example/cosmos/x", chains), null);
  assert.deepEqual(locateRestUrl("https://host.example/cosmos/x", chains), { chainId: "host-1", path: "/cosmos/x" });
});

test("in the catalog, no URL fails over to another chain's nodes", () => {
  for (const entry of SERVER_CHAINS) {
    if (entry.status === "killed") continue;
    for (const base of [entry.rest, ...(entry.restFallbacks ?? [])]) {
      if (!base) continue;
      const found = locateRestUrl(`${base.replace(/\/+$/, "")}/cosmos/x`);
      if (found) assert.equal(found.chainId, entry.chainId, `${base} is listed for ${entry.chainId}`);
    }
  }
});
