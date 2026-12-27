import { compile } from "css-select";
import {
  type AnyNode,
  Document,
  type Element,
  hasChildren,
  isDocument,
  isTag,
  type ParentNode,
} from "domhandler";
import { nextElementSibling, textContent, uniqueSort } from "domutils";
import { type DefaultTreeAdapterMap, parse, parseFragment, serializeOuter } from "parse5";
import { adapter as baseAdapter } from "parse5-htmlparser2-tree-adapter";

/**
 * The jQuery-style subset of cheerio that core uses, on parse5 and css-select directly.
 * Every HTML parse in core goes through `loadHtml`, so its limits cover all page input.
 */

/** Blink's limit. Deeper content is dropped, because work per node can grow with its depth. */
export const MAX_DOM_DEPTH = 512;
/**
 * Elements and comments per parse. parse5 re-creates every open formatting element for each
 * new block, as the HTML standard asks, so a small page can otherwise build an unbounded tree.
 */
export const MAX_DOM_NODES = 100_000;
/** Attributes per parse. Re-created elements copy theirs. */
export const MAX_DOM_ATTRIBUTES = 250_000;
/**
 * Every element counted once per ancestor, and the characters of its attributes likewise. Code that reads the
 * content of each form, list or script visits a nested node once per level, so these two bound the
 * work of any such read. Content after the limit, level by level, is dropped.
 */
export const MAX_NODE_LEVELS = 4_000_000;
export const MAX_ATTRIBUTE_LEVELS = 200_000_000;

/** Text joined from several nodes: nested ones repeat the same text, up to MAX_DOM_DEPTH times. */
const MIN_JOINED_TEXT_LIMIT = 4_000_000;

export type HtmlNode = AnyNode;

export interface HtmlSelection {
  readonly length: number;
  first(): HtmlSelection;
  /** `selector` must not hold a combinator: ancestors outside this selection would match too. */
  find(selector: string): HtmlSelection;
  filter(match: string | ((index: number, node: HtmlNode) => boolean)): HtmlSelection;
  add(nodes: HtmlNode[]): HtmlSelection;
  is(selector: string): boolean;
  closest(selector: string): HtmlSelection;
  parent(selector?: string): HtmlSelection;
  children(selector?: string): HtmlSelection;
  contents(): HtmlSelection;
  next(selector?: string): HtmlSelection;
  each(fn: (index: number, node: HtmlNode) => unknown): HtmlSelection;
  map<T>(fn: (index: number, node: HtmlNode) => T): { get(): T[] };
  get(index: number): HtmlNode | undefined;
  toArray(): HtmlNode[];
  text(): string;
  /** Inner HTML of the first node. */
  html(): string | null;
  attr(name: string): string | undefined;
  remove(): HtmlSelection;
}

export interface HtmlQuery {
  (input?: string | HtmlNode | HtmlNode[]): HtmlSelection;
  root(): HtmlSelection;
}

/** What one page may still create. The fragments inside a page share its budget. */
export interface ParseBudget {
  nodes: number;
  attributes: number;
}

export interface LoadedHtml {
  $: HtmlQuery;
  budget: ParseBudget;
  /** True when the page is over a limit and only a part of it was kept. */
  truncated: boolean;
}

const BOOLEAN_ATTRIBUTE =
  /^(?:autofocus|autoplay|async|checked|controls|defer|disabled|hidden|loop|multiple|open|readonly|required|scoped|selected)$/i;

const PARSE_LIMIT = Symbol("parse limit");

/**
 * Attribute maps shared by the elements that have nothing to put in them. An audit keeps the
 * trees of all its pages, and three empty maps per element were most of their memory.
 */
const EMPTY_MAP: Record<string, string> = Object.freeze(Object.create(null));

function parseLimited(
  html: string,
  fragment: boolean,
  budget: ParseBudget,
): { root: Document; truncated: boolean } {
  let root: Document | undefined;
  const count = (attributeCount: number) => {
    budget.nodes--;
    budget.attributes -= attributeCount;
    if (budget.nodes < 0 || budget.attributes < 0) throw PARSE_LIMIT;
  };
  const treeAdapter: typeof baseAdapter = {
    ...baseAdapter,
    createDocument() {
      root = baseAdapter.createDocument();
      return root;
    },
    createElement(tagName, namespace, attrs) {
      count(attrs.length);
      const element = baseAdapter.createElement(tagName, namespace, attrs);
      if (attrs.length === 0) element.attribs = EMPTY_MAP;
      if (attrs.every((attr) => attr.namespace === undefined)) {
        element["x-attribsNamespace"] = EMPTY_MAP;
        element["x-attribsPrefix"] = EMPTY_MAP;
      }
      return element;
    },
    adoptAttributes(recipient, attrs) {
      const own = <T extends Record<string, string>>(map: T | undefined) =>
        map === EMPTY_MAP ? Object.create(null) : map;
      recipient.attribs = own(recipient.attribs);
      recipient["x-attribsNamespace"] = own(recipient["x-attribsNamespace"]);
      recipient["x-attribsPrefix"] = own(recipient["x-attribsPrefix"]);
      baseAdapter.adoptAttributes(recipient, attrs);
    },
    createCommentNode(data) {
      count(0);
      return baseAdapter.createCommentNode(data);
    },
  };

  try {
    const parsed = fragment ? parseFragment(html, { treeAdapter }) : parse(html, { treeAdapter });
    return { root: parsed, truncated: pruneDepth(parsed) };
  } catch (error) {
    if (error !== PARSE_LIMIT) throw error;
    // A fragment has no document of its own until its parse ends, so it is dropped as a whole.
    const partial = root ?? new Document([]);
    pruneDepth(partial);
    return { root: partial, truncated: true };
  }
}

function attributeCharacters(node: AnyNode): number {
  if (!isTag(node) || node.attribs === EMPTY_MAP) return 0;
  let length = 0;
  for (const value of Object.values(node.attribs)) length += value.length;
  return length;
}

function pruneDepth(root: Document): boolean {
  let pruned = false;
  let nodeLevels = MAX_NODE_LEVELS;
  let attributeLevels = MAX_ATTRIBUTE_LEVELS;
  let level: ParentNode[] = [root];
  for (let depth = 0; level.length > 0; depth++) {
    const nextLevel: ParentNode[] = [];
    for (const parent of level) {
      if (depth === MAX_DOM_DEPTH || nodeLevels < 0 || attributeLevels < 0) {
        if (parent.children.length > 0) pruned = true;
        parent.children = [];
        continue;
      }
      for (const [index, child] of parent.children.entries()) {
        if (child.type !== "text") nodeLevels -= depth;
        attributeLevels -= depth * attributeCharacters(child);
        if (nodeLevels < 0 || attributeLevels < 0) {
          parent.children = parent.children.slice(0, index);
          pruned = true;
          break;
        }
        if (hasChildren(child)) nextLevel.push(child);
      }
    }
    level = nextLevel;
  }
  return pruned;
}

/** Text of every node as a range of one string, so nested reads do not copy the text again. */
interface TextIndex {
  text: string;
  ranges: Map<AnyNode, [start: number, end: number]>;
}

function indexText(root: Document): TextIndex {
  const ranges: TextIndex["ranges"] = new Map();
  const parts: string[] = [];
  let offset = 0;
  const stack: { node: AnyNode; range?: [number, number] }[] = [{ node: root }];
  while (stack.length > 0) {
    const entry = stack.pop() as (typeof stack)[number];
    if (entry.range) {
      entry.range[1] = offset;
      continue;
    }
    const { node } = entry;
    if (hasChildren(node)) {
      const range: [number, number] = [offset, offset];
      ranges.set(node, range);
      stack.push({ node, range });
      for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i] });
    } else if (node.type === "text") {
      parts.push(node.data);
      offset += node.data.length;
    }
  }
  return { text: parts.join(""), ranges };
}

/** A selector for elements of one name, without a list or a combinator. */
const ONE_TAG = /^([a-z][a-z0-9-]*)(?:[[.#:][^\s,<>+~]*)?$/;

type Matcher = (node: AnyNode) => boolean;
const matchers = new Map<string, Matcher>();

/** Selectors must be literals in our own code: never build one from page data. */
function matcher(selector: string): Matcher {
  let match = matchers.get(selector);
  if (!match) {
    match = compile<AnyNode, Element>(selector);
    matchers.set(selector, match);
  }
  return match;
}

/**
 * Descendants in document order. As in cheerio, the content of `<template>` (a nested document)
 * is left out when every root has a parent element, and read otherwise.
 */
function findAll(roots: AnyNode[], match: Matcher): AnyNode[] {
  const found: AnyNode[] = [];
  const seen = roots.length > 1 ? new Set<AnyNode>() : undefined;
  const stack: AnyNode[] = [];
  const withTemplates = !roots.every((root) => isTag(root) && root.parent && isTag(root.parent));
  const pushChildren = (node: AnyNode) => {
    if (!hasChildren(node)) return;
    if (isDocument(node) && !withTemplates) return;
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  };
  for (const root of roots) {
    pushChildren(root);
    while (stack.length > 0) {
      const node = stack.pop() as AnyNode;
      if (seen?.has(node)) continue;
      seen?.add(node);
      if (match(node)) found.push(node);
      pushChildren(node);
    }
  }
  return found;
}

function readAttribute(node: AnyNode | undefined, name: string): string | undefined {
  if (!node || !isTag(node)) return undefined;
  if (Object.hasOwn(node.attribs, name)) {
    return BOOLEAN_ATTRIBUTE.test(name) ? name : node.attribs[name];
  }
  if (name !== "value") return undefined;
  if (node.name === "option") return textContent(node);
  const isToggle = node.attribs.type === "radio" || node.attribs.type === "checkbox";
  return node.name === "input" && isToggle ? "on" : undefined;
}

export function loadHtml(
  html: string,
  options: { fragment?: boolean; budget?: ParseBudget } = {},
): LoadedHtml {
  const budget = options.budget ?? { nodes: MAX_DOM_NODES, attributes: MAX_DOM_ATTRIBUTES };
  const { root, truncated } = parseLimited(html, options.fragment === true, budget);
  let textIndex: TextIndex | undefined;
  // Reading a page takes about a hundred searches of the whole document, and most of the cost of
  // each is the walk through the tree. The key "" holds all elements.
  let elements: Map<string, AnyNode[]> | undefined;
  const candidates = (selector: string): AnyNode[] => {
    if (!elements) {
      const all = findAll([root], isTag) as Element[];
      elements = new Map([["", all as AnyNode[]]]);
      for (const element of all) {
        const named = elements.get(element.name);
        if (named) named.push(element);
        else elements.set(element.name, [element]);
      }
    }
    return elements.get(ONE_TAG.exec(selector)?.[1] ?? "") ?? [];
  };

  const textOf = (node: AnyNode): string => {
    if (!hasChildren(node)) return node.type === "text" ? node.data : "";
    textIndex ??= indexText(root);
    const range = textIndex.ranges.get(node);
    // Clones are not part of the document.
    return range ? textIndex.text.slice(range[0], range[1]) : textContent(node);
  };

  const select = (nodes: AnyNode[]): HtmlSelection => {
    const matching = (list: AnyNode[], selector?: string) =>
      select(selector === undefined ? list : list.filter(matcher(selector)));

    const selection: HtmlSelection = {
      length: nodes.length,
      first: () => (nodes.length > 1 ? select([nodes[0]]) : selection),
      find: (selector) => select(findAll(nodes, matcher(selector))),
      filter: (match) =>
        typeof match === "string"
          ? matching(nodes, match)
          : select(nodes.filter((node, index) => match(index, node))),
      add: (others) => select(uniqueSort([...nodes, ...others])),
      is: (selector) => nodes.some(matcher(selector)),
      closest(selector) {
        const match = matcher(selector);
        const found = new Set<AnyNode>();
        for (const start of nodes) {
          let node: AnyNode | null = isTag(start) || isDocument(start) ? start : start.parent;
          while (node && isTag(node) && !match(node)) node = node.parent;
          if (node && isTag(node)) found.add(node);
        }
        return select([...found]);
      },
      parent(selector) {
        const parents = new Set<AnyNode>();
        for (const { parent } of nodes) if (parent && !isDocument(parent)) parents.add(parent);
        return matching([...parents], selector);
      },
      children: (selector) =>
        matching(
          nodes.flatMap((node): AnyNode[] =>
            hasChildren(node) ? node.children.filter(isTag) : [],
          ),
          selector,
        ),
      contents: () =>
        select(nodes.flatMap((node): AnyNode[] => (hasChildren(node) ? node.children : []))),
      next: (selector) =>
        matching(
          nodes.flatMap((node): AnyNode[] => {
            const sibling = nextElementSibling(node);
            return sibling ? [sibling] : [];
          }),
          selector,
        ),
      each(fn) {
        for (let i = 0; i < nodes.length; i++) if (fn(i, nodes[i]) === false) break;
        return selection;
      },
      map: (fn) => {
        const values = nodes.map((node, index) => fn(index, node));
        return { get: () => values };
      },
      get: (index) => nodes[index],
      toArray: () => [...nodes],
      text() {
        if (nodes.length === 1) return textOf(nodes[0]);
        let text = "";
        // Nodes that are not nested never reach the limit: together they hold the page text once.
        const limit = Math.max(MIN_JOINED_TEXT_LIMIT, html.length);
        for (const node of nodes) {
          text += textOf(node);
          if (text.length > limit) return text.slice(0, limit);
        }
        return text;
      },
      html() {
        const node = nodes[0];
        if (!node || !hasChildren(node)) return null;
        return node.children
          .flatMap((child) => (isDocument(child) ? child.children : [child]))
          .map((child) =>
            serializeOuter<DefaultTreeAdapterMap>(child as never, {
              treeAdapter: baseAdapter as never,
            }),
          )
          .join("");
      },
      attr: (name) => readAttribute(nodes[0], name),
      remove() {
        // One pass per parent: a search in the siblings for each node is quadratic on a wide page.
        const removed = new Set(nodes);
        for (const parent of new Set(nodes.map((node) => node.parent))) {
          if (!parent) continue;
          parent.children = parent.children.filter((child) => !removed.has(child));
          parent.children.forEach((child, index) => {
            child.prev = parent.children[index - 1] ?? null;
            child.next = parent.children[index + 1] ?? null;
          });
        }
        for (const node of nodes) node.prev = node.next = node.parent = null;
        textIndex = undefined;
        elements = undefined;
        return selection;
      },
    };
    return selection;
  };

  const query = (input?: string | HtmlNode | HtmlNode[]): HtmlSelection => {
    if (typeof input === "string") {
      return select(candidates(input).filter(matcher(input)));
    }
    if (Array.isArray(input)) return select(input);
    return select(input ? [input] : []);
  };
  return { $: Object.assign(query, { root: () => select([root]) }), budget, truncated };
}
