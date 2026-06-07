import type { Middleware } from "../types.js";

/**
 * A radix/prefix tree for route matching. Paths are split into segments and
 * stored as a tree, giving O(number-of-segments) lookup independent of how many
 * routes are registered — far better than scanning a flat list per request.
 *
 * Each node may have:
 *   - static children, keyed by literal segment (fastest, highest priority)
 *   - a single parameterized child ":name" (captures one segment)
 *   - a single wildcard child "*" (captures the entire remaining path)
 *
 * Match priority at every node is: static > param > wildcard, which makes
 * "/users/me" win over "/users/:id" when both are registered.
 */

export interface RouteRecord {
  /** method -> ordered handler chain for that method at this node. */
  handlers: Map<string, Middleware[]>;
}

interface TrieNode {
  staticChildren: Map<string, TrieNode>;
  paramChild?: { name: string; node: TrieNode };
  wildcardChild?: { name: string; node: TrieNode };
  record?: RouteRecord;
}

export interface MatchResult {
  handlers: Middleware[];
  params: Record<string, string>;
}

function newNode(): TrieNode {
  return { staticChildren: new Map() };
}

export class RouteTrie {
  private root: TrieNode = newNode();

  /** Register a handler chain for a method + path pattern. */
  add(method: string, pattern: string, handlers: Middleware[]): void {
    const segments = splitPath(pattern);
    let node = this.root;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg.startsWith(":")) {
        const name = seg.slice(1);
        if (!node.paramChild) node.paramChild = { name, node: newNode() };
        else if (node.paramChild.name !== name) {
          throw new Error(
            `Conflicting param names at the same position: ":${node.paramChild.name}" vs ":${name}"`,
          );
        }
        node = node.paramChild.node;
      } else if (seg === "*" || seg.startsWith("*")) {
        const name = seg.length > 1 ? seg.slice(1) : "wildcard";
        if (!node.wildcardChild) node.wildcardChild = { name, node: newNode() };
        node = node.wildcardChild.node;
        // A wildcard consumes the rest of the path; stop descending.
        break;
      } else {
        let child = node.staticChildren.get(seg);
        if (!child) {
          child = newNode();
          node.staticChildren.set(seg, child);
        }
        node = child;
      }
    }

    if (!node.record) node.record = { handlers: new Map() };
    node.record.handlers.set(method, handlers);
  }

  /** Find a handler chain for method + concrete path. */
  find(method: string, path: string): MatchResult | null {
    const segments = splitPath(path);
    const params: Record<string, string> = {};
    const record = this.walk(this.root, segments, 0, params);
    if (!record) return null;

    const handlers = record.handlers.get(method) ?? record.handlers.get("ALL");
    if (!handlers) return null;
    return { handlers, params };
  }

  /** Which methods are registered for this path (used to build a 405 Allow). */
  allowedMethods(path: string): string[] {
    const segments = splitPath(path);
    const params: Record<string, string> = {};
    const record = this.walk(this.root, segments, 0, params);
    if (!record) return [];
    return [...record.handlers.keys()].filter((m) => m !== "ALL");
  }

  private walk(
    node: TrieNode,
    segments: string[],
    index: number,
    params: Record<string, string>,
  ): RouteRecord | undefined {
    if (index === segments.length) {
      return node.record;
    }
    const seg = segments[index]!;

    // 1. Static match (highest priority).
    const staticChild = node.staticChildren.get(seg);
    if (staticChild) {
      const found = this.walk(staticChild, segments, index + 1, params);
      if (found) return found;
    }

    // 2. Param match.
    if (node.paramChild) {
      const saved = params[node.paramChild.name];
      params[node.paramChild.name] = decodeSegment(seg);
      const found = this.walk(node.paramChild.node, segments, index + 1, params);
      if (found) return found;
      // Backtrack so sibling branches don't see a stale param.
      if (saved === undefined) delete params[node.paramChild.name];
      else params[node.paramChild.name] = saved;
    }

    // 3. Wildcard match (captures the rest of the path).
    if (node.wildcardChild) {
      params[node.wildcardChild.name] = segments.slice(index).map(decodeSegment).join("/");
      return node.wildcardChild.node.record;
    }

    return undefined;
  }
}

/** Split a path into non-empty segments. "/" -> [], "/a/b" -> ["a","b"]. */
function splitPath(path: string): string[] {
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return [];
  return trimmed.split("/");
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}
