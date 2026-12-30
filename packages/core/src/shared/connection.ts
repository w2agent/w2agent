import dns from "node:dns";
import { isIP, type LookupFunction } from "node:net";
// Always this package's fetch and Agent, never the global fetch: whoever replaces or wraps the
// global one could drop the dispatcher, and the check would be lost without an error.
// On Node 20, when `fetch` was not used before this import, the package's default agent also becomes
// the dispatcher of Node's own `fetch`. That is harmless, so it is left as it is.
import { Agent, buildConnector, type Dispatcher, EnvHttpProxyAgent, FormData, fetch } from "undici";
import type { AddressRule, TargetGuard } from "../audit/types.js";
import { canonicalHost, isPublicAddress } from "./url-policy.js";

export class TargetNotAllowedError extends Error {
  constructor(
    readonly url: string,
    reason: string,
  ) {
    super(`Fetch target not allowed: ${url} (${reason})`);
    this.name = "TargetNotAllowedError";
  }
}

type Target = Parameters<AddressRule>[1];

/**
 * From the connector to `connectionFetch`, which knows the URL. It has no address: the answer of a
 * private name server must not reach a report.
 */
class AddressRefused extends Error {}

function accepts(rule: AddressRule, address: string, target: Target): boolean {
  try {
    return rule(canonicalHost(address), target) === true;
  } catch {
    return false;
  }
}

/** Node connects only to what this returns, so no second lookup can change the answer. */
function checkedLookup(rule: AddressRule | undefined, port: number): LookupFunction {
  return (hostname, options, callback) => {
    // IPv4 first: a dead IPv6 path would else add the whole attempt timeout to each connection.
    dns.lookup(hostname, { ...options, all: true, order: "ipv4first" }, (error, addresses) => {
      if (error) return callback(error, []);
      if (addresses.length === 0) {
        const empty = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
          code: "ENOTFOUND",
        });
        return callback(empty, []);
      }
      const target = { hostname, port };
      // One refused address refuses the name: Node may try any of them.
      if (rule && !addresses.every(({ address }) => accepts(rule, address, target))) {
        return callback(new AddressRefused("address refused"), []);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/**
 * The engine uses HTTP_PROXY, HTTPS_PROXY and NO_PROXY only when it is told to, with the same switch
 * as Node's `fetch`. A Node version without this support (such as Node 20) ignores the variable
 * NODE_USE_ENV_PROXY, but the engine still uses the proxy then: the user asked for it.
 */
export function isEnvProxyOn(env: NodeJS.ProcessEnv = process.env): boolean {
  // The command line comes after NODE_OPTIONS, and the last flag wins over the variable.
  const last = [...(env.NODE_OPTIONS ?? "").split(/\s+/), ...process.execArgv]
    .filter((flag) => /^--(no-)?use[-_]env[-_]proxy$/.test(flag))
    .at(-1);
  return last ? !last.startsWith("--no-") : env.NODE_USE_ENV_PROXY === "1";
}

const ATTEMPTS = {
  autoSelectFamily: true,
  // Node's 250 ms gives up a healthy but slow address. A lost first packet is sent again after 1 s,
  // so 2 s leaves 1 s for the round trip.
  autoSelectFamilyAttemptTimeout: 2000,
};

function checkedConnector(rule?: AddressRule): buildConnector.connector {
  // One connector for each port, kept so that TLS sessions are used again.
  const connectors = new Map<number, buildConnector.connector>();
  return (options, callback) => {
    const port = Number(options.port || (options.protocol === "https:" ? 443 : 80));
    const target = { hostname: options.hostname, port };
    // Node makes no lookup for an IP literal.
    if (rule && isIP(target.hostname) && !accepts(rule, target.hostname, target)) {
      return callback(new AddressRefused("address refused"), null);
    }
    let connector = connectors.get(port);
    if (!connector) {
      connector = buildConnector({
        ...ATTEMPTS,
        lookup: checkedLookup(rule, port),
        allowH2: false,
      });
      connectors.set(port, connector);
    }
    connector(options, callback);
  };
}

/**
 * This package's `fetch` adds `user-agent: undici` when the caller names none, where Node's adds
 * `node`. Websites answer by it. Changed here, the header keeps its place among the others.
 */
const asNodeSends: Dispatcher.DispatcherComposeInterceptor = (dispatch) => (options, handler) => {
  const headers = options.headers as Record<string, string> | undefined;
  if (headers?.["user-agent"] !== "undici") return dispatch(options, handler);
  return dispatch({ ...options, headers: { ...headers, "user-agent": "node" } }, handler);
};

/** Undici keeps the pools inside an agent, so each address rule needs its own. */
function createAgent(rule?: AddressRule, viaEnvProxy = false): Dispatcher {
  // A function, not a `factory`: undici's proxy agent hands a factory on to tunnelled connections.
  const options = { allowH2: false, connect: checkedConnector(rule) };
  if (!viaEnvProxy) return new Agent(options).compose(asNodeSends);
  // It uses a connector function for direct routes only (NO_PROXY), never for the proxy or for the
  // target behind it: the proxy is often in a private network, and it looks the names up.
  // undici types these options as those of one connection, which need a port.
  const proxyTls = ATTEMPTS as buildConnector.BuildOptions;
  return new EnvHttpProxyAgent({ ...options, proxyTls }).compose(asNodeSends);
}

/**
 * For a guard without an address rule. It always connects directly: such a guard promises public
 * addresses only, and a proxy cannot keep that promise.
 */
const strictAgent = createAgent(isPublicAddress);
/** For a caller without a guard: no address is checked. */
let openAgent: Dispatcher | undefined;
const ruleAgents = new WeakMap<AddressRule, Dispatcher>();

function agentFor(guard: TargetGuard | undefined): Dispatcher {
  if (!guard) {
    openAgent ??= createAgent(undefined, isEnvProxyOn());
    return openAgent;
  }
  const rule = guard.isAllowedAddress;
  // Anything that is not a rule means the strict default.
  if (typeof rule !== "function") return strictAgent;
  let agent = ruleAgents.get(rule);
  if (!agent) {
    agent = createAgent(rule, isEnvProxyOn());
    ruleAgents.set(rule, agent);
  }
  return agent;
}

/** `fetch` whose connections go only to addresses that `guard` accepts. */
export async function connectionFetch(
  url: string,
  init: RequestInit,
  guard?: TargetGuard,
): Promise<Response> {
  const body: unknown = init.body;
  // undici does not know the global FormData and would send this text as the body.
  const isFormData = Object.prototype.toString.call(body) === "[object FormData]";
  if (isFormData && !(body instanceof FormData)) {
    throw new TypeError("a FormData body is not supported");
  }
  try {
    // The casts are for TypeScript, which sees two declarations of these types. At run time the
    // Response is undici's: `instanceof Response` is false.
    const response = await fetch(url, {
      ...(init as Parameters<typeof fetch>[1]),
      dispatcher: agentFor(guard),
    });
    return response as unknown as Response;
  } catch (error) {
    if (error instanceof TypeError && error.cause instanceof AddressRefused) {
      throw new TargetNotAllowedError(
        url,
        "its address is not allowed; a guard can allow it with isAllowedAddress",
      );
    }
    throw error;
  }
}
