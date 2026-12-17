/**
 * The full chain catalog, server side only: everything in `@/lib/chains`
 * plus the endpoints and lists the browser never needs.
 *
 * Every upstream host the server reads comes from here, which is what keeps
 * request handlers from ever being pointed at a host by a request.
 */

import "server-only";
import raw from "@/data/chain-catalog.json";
import type { ChainEntry } from "@/lib/chains";

export interface ServerChainEntry extends ChainEntry {
  rpc?: string;
  rest?: string;
  /** Other live endpoints for the same chain, tried in order after `rest` / `rpc` fail. */
  restFallbacks?: string[];
  rpcFallbacks?: string[];
  /** Cosmostation / registry directory names for validator moniker images. */
  logoSlugs?: string[];
  currencies?: Array<{ coinDenom: string; coinMinimalDenom: string; coinDecimals: number; coinGeckoId?: string }>;
  /** Ethermint public key type for coin-type-60 chains (e.g. Injective). */
  ethPubKeyTypeUrl?: string;
}

export const SERVER_CHAINS = raw as ServerChainEntry[];

const BY_ID = new Map(SERVER_CHAINS.map((chain) => [chain.chainId, chain]));

export function findServerChain(chainId: string): ServerChainEntry | undefined {
  return BY_ID.get(chainId);
}

/** True when cosmos/chain-registry says the network is shut down. */
export function isRetiredChain(chainId: string): boolean {
  return BY_ID.get(chainId)?.status === "killed";
}

function strip(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Chain id to the REST base that answered last, for the life of this process. */
const WORKING_REST_KEY = "__zuniaDashboardWorkingRest";

function workingRest(): Map<string, string> {
  const g = globalThis as unknown as Record<string, Map<string, string> | undefined>;
  let map = g[WORKING_REST_KEY];
  if (!map) {
    map = new Map();
    g[WORKING_REST_KEY] = map;
  }
  return map;
}

function basesOf(chain: ServerChainEntry): string[] {
  const out: string[] = [];
  for (const url of [chain.rest, ...(chain.restFallbacks ?? [])]) {
    const base = url ? strip(url) : "";
    if (base && !out.includes(base)) out.push(base);
  }
  return out;
}

/** Every REST base the catalog lists for a chain, primary first, no duplicates. */
export function restBasesOf(chainId: string): string[] {
  const chain = BY_ID.get(chainId);
  return chain ? basesOf(chain) : [];
}

/**
 * Each REST base of the chains that can fail over, with the chains that list
 * it. A chain with a single endpoint has nothing to fail over to, and a
 * retired one is never read, so neither is listed.
 */
function buildRestIndex(chains: readonly ServerChainEntry[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const chain of chains) {
    if (chain.status === "killed") continue;
    const bases = basesOf(chain);
    if (bases.length < 2) continue;
    for (const base of bases) {
      const owners = index.get(base) ?? [];
      if (!owners.includes(chain.chainId)) owners.push(chain.chainId);
      index.set(base, owners);
    }
  }
  return index;
}

let catalogRestIndex: Map<string, string[]> | null = null;

/** The listed bases with the one that answered last first. */
export function orderedRestBases(chainId: string): string[] {
  const bases = restBasesOf(chainId);
  const working = workingRest().get(chainId);
  return working && bases.includes(working) ? [working, ...bases.filter((b) => b !== working)] : bases;
}

export function rememberWorkingRest(chainId: string, base: string): void {
  workingRest().set(chainId, strip(base));
}

/**
 * The chain id and path of a REST URL that can fail over, or null.
 *
 * The longest listed base the URL starts with decides. A base that two chains
 * list gives null: the URL does not say which chain it reads, and failing over
 * to the other chain's nodes would answer for the wrong network. `chains` is
 * for tests; the catalog is the default.
 */
export function locateRestUrl(
  url: string,
  chains: readonly ServerChainEntry[] = SERVER_CHAINS,
): { chainId: string; path: string } | null {
  const index =
    chains === SERVER_CHAINS ? (catalogRestIndex ??= buildRestIndex(SERVER_CHAINS)) : buildRestIndex(chains);
  let found: string | null = null;
  for (const base of index.keys()) {
    if (url !== base && !url.startsWith(`${base}/`) && !url.startsWith(`${base}?`)) continue;
    if (found === null || base.length > found.length) found = base;
  }
  const owners = found === null ? undefined : index.get(found);
  if (found === null || owners?.length !== 1) return null;
  return { chainId: owners[0], path: url.slice(found.length) };
}

/**
 * The chain's REST (LCD) base without a trailing slash, or null. The base
 * that answered last comes first. A retired network has none: nothing reads it.
 */
export function restOf(chainId: string): string | null {
  if (isRetiredChain(chainId)) return null;
  return orderedRestBases(chainId)[0] ?? null;
}

/** The chain's CometBFT RPC base without a trailing slash, or null. */
export function rpcOf(chainId: string): string | null {
  if (isRetiredChain(chainId)) return null;
  return BY_ID.get(chainId)?.rpc?.replace(/\/+$/, "") ?? null;
}
