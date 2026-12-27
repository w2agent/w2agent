import robotsParser from "robots-parser";

export interface RobotsRules {
  /** `undefined` when the URL is not on this host, or when the file is too costly to match. */
  isAllowed(url: string, userAgent: string): boolean | undefined;
  getCrawlDelay(userAgent: string): number | undefined;
}

/**
 * Pattern characters times path characters that one file may use. A wildcard can cost that much for
 * every rule and URL; a large real file with hundreds of URLs stays far below it.
 */
const MAX_MATCH_COST = 2_000_000_000;

interface Group {
  index: number;
  agents: Set<string>;
  lines: string[];
  patternLength: number;
}

interface ParsedRules {
  rules: ReturnType<typeof robotsParser>;
  length: number;
}

const LINE_BREAK = /\r\n|\r|\n/;
const RULE_KEYS = new Set(["allow", "disallow", "crawl-delay"]);

function agentKey(userAgent: string): string {
  const lower = userAgent.toLowerCase();
  const slash = lower.indexOf("/");
  return (slash > -1 ? lower.slice(0, slash) : lower).trim();
}

/** The groups that have rules, split the way robots-parser splits them. */
function readGroups(robotsTxt: string): Group[] {
  const groups: Group[] = [];
  let group: Group | undefined;
  let inAgents = false;
  for (const raw of robotsTxt.split(LINE_BREAK)) {
    const hash = raw.indexOf("#");
    const line = hash > -1 ? raw.slice(0, hash) : raw;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (!key) continue;
    if (key === "user-agent") {
      if (!inAgents || !group) {
        group = { index: groups.length, agents: new Set(), lines: [], patternLength: 0 };
        groups.push(group);
      }
      const agent = line.slice(colon + 1);
      if (agent.trim()) group.agents.add(agentKey(agent));
    } else if (group && RULE_KEYS.has(key)) {
      group.lines.push(line);
      group.patternLength += line.length;
    }
    inAgents = key === "user-agent";
  }
  return groups.filter((g) => g.lines.length > 0);
}

/**
 * robots-parser copies every rule to every agent of its group, so a small file with many agents and
 * many rules fills the memory. This gives it only the rules of the agent that is asked for.
 */
export function parseRobots(robotsUrl: string, robotsTxt: string): RobotsRules {
  const groups = readGroups(robotsTxt);
  const byAgent = new Map<string, ParsedRules>();
  const byGroups = new Map<string, ParsedRules>();
  let costLeft = MAX_MATCH_COST;

  const rulesFor = (userAgent: string): ParsedRules => {
    const agent = agentKey(userAgent || "*");
    const known = byAgent.get(agent);
    if (known) return known;
    const naming = (name: string) => groups.filter((g) => g.agents.has(name));
    const own = naming(agent);
    const selected = own.length > 0 ? own : naming("*");
    const id = selected.map((g) => g.index).join();
    let entry = byGroups.get(id);
    if (!entry) {
      const text = ["User-agent: *", ...selected.flatMap((g) => g.lines)].join("\n");
      const length = selected.reduce((sum, g) => sum + g.patternLength, 0);
      entry = { rules: robotsParser(robotsUrl, text), length };
      byGroups.set(id, entry);
    }
    byAgent.set(agent, entry);
    return entry;
  };

  return {
    isAllowed(url, userAgent) {
      const { rules, length } = rulesFor(userAgent);
      const pathStart = url.indexOf("/", url.indexOf("//") + 2);
      costLeft -= length * (pathStart < 0 ? 1 : url.length - pathStart);
      return costLeft < 0 ? undefined : rules.isAllowed(url, "*");
    },
    getCrawlDelay: (userAgent) => rulesFor(userAgent).rules.getCrawlDelay("*"),
  };
}
