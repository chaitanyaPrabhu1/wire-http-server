import type { Middleware, NextFunction, HttpMethod } from "../types.js";
import type { Request } from "../core/request.js";
import type { Response } from "../core/response.js";
import { RouteTrie } from "./trie.js";
import { compose } from "./compose.js";

type Layer =
  | { kind: "mw"; prefix: string; handler: Middleware }
  | { kind: "router"; prefix: string; router: Router };

/**
 * An Express-style router built on a radix trie. Middleware added with `use()`
 * runs in registration order before route dispatch; routes registered with
 * `get()/post()/...` are matched through the trie in O(path length). Routers
 * nest: `app.use("/api", apiRouter)` mounts a sub-router under a path prefix,
 * with `req.baseUrl` and `req.path` rewritten across the boundary.
 */
export class Router {
  protected readonly layers: Layer[] = [];
  protected readonly trie = new RouteTrie();

  // ---- registration -----------------------------------------------------

  /** Register middleware, or mount a sub-router, optionally under a prefix. */
  use(...handlers: Middleware[]): this;
  use(prefix: string, ...handlers: (Middleware | Router)[]): this;
  use(first: string | Middleware, ...rest: (Middleware | Router)[]): this {
    if (typeof first === "string") {
      const prefix = normalizePrefix(first);
      for (const h of rest) {
        if (h instanceof Router) this.layers.push({ kind: "router", prefix, router: h });
        else this.layers.push({ kind: "mw", prefix, handler: h });
      }
    } else {
      this.layers.push({ kind: "mw", prefix: "/", handler: first });
      for (const h of rest) {
        if (h instanceof Router) this.layers.push({ kind: "router", prefix: "/", router: h });
        else this.layers.push({ kind: "mw", prefix: "/", handler: h as Middleware });
      }
    }
    return this;
  }

  get(path: string, ...handlers: Middleware[]): this {
    return this.method("GET", path, handlers);
  }
  post(path: string, ...handlers: Middleware[]): this {
    return this.method("POST", path, handlers);
  }
  put(path: string, ...handlers: Middleware[]): this {
    return this.method("PUT", path, handlers);
  }
  patch(path: string, ...handlers: Middleware[]): this {
    return this.method("PATCH", path, handlers);
  }
  delete(path: string, ...handlers: Middleware[]): this {
    return this.method("DELETE", path, handlers);
  }
  options(path: string, ...handlers: Middleware[]): this {
    return this.method("OPTIONS", path, handlers);
  }
  head(path: string, ...handlers: Middleware[]): this {
    return this.method("HEAD", path, handlers);
  }
  /** Match any method. */
  all(path: string, ...handlers: Middleware[]): this {
    return this.method("ALL", path, handlers);
  }

  /** Fluent route builder: route("/x").get(h).post(h). */
  route(path: string): RouteBuilder {
    return new RouteBuilder(this, path);
  }

  private method(verb: HttpMethod | "ALL", path: string, handlers: Middleware[]): this {
    this.trie.add(verb, path, handlers);
    return this;
  }

  // ---- dispatch ---------------------------------------------------------

  /**
   * Run this router as middleware. Executes the layer chain in order; the
   * innermost step performs trie route matching. If nothing matches, `next()`
   * is invoked so a parent router (or the application's 404) can take over.
   */
  handle = (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const chain: Middleware[] = [];
    for (const layer of this.layers) {
      if (layer.kind === "mw") {
        chain.push(this.wrapPrefixed(layer.prefix, layer.handler));
      } else {
        chain.push(this.wrapMount(layer.prefix, layer.router));
      }
    }
    // Terminal: route matching for this router.
    const terminal: Middleware = (r, s, n) => this.dispatchRoute(r, s, n);
    return compose([...chain, terminal])(req, res, next);
  };

  /** Only invoke middleware when the request path is within its prefix. */
  private wrapPrefixed(prefix: string, handler: Middleware): Middleware {
    if (prefix === "/") return handler;
    return (req, res, next) => {
      if (pathInPrefix(req.path, prefix)) return handler(req, res, next);
      return next();
    };
  }

  /** Mount a sub-router, rewriting baseUrl/path across the boundary. */
  private wrapMount(prefix: string, sub: Router): Middleware {
    return (req, res, next) => {
      if (prefix !== "/" && !pathInPrefix(req.path, prefix)) return next();

      const savedPath = req.path;
      const savedBase = req.baseUrl;
      const remainder = prefix === "/" ? req.path : req.path.slice(prefix.length) || "/";
      req.path = remainder.startsWith("/") ? remainder : "/" + remainder;
      req.baseUrl = savedBase + (prefix === "/" ? "" : prefix);

      return sub.handle(req, res, (err?: unknown) => {
        // Restore the parent's view before continuing the outer chain.
        req.path = savedPath;
        req.baseUrl = savedBase;
        return next(err);
      });
    };
  }

  private dispatchRoute(req: Request, res: Response, next: NextFunction): Promise<void> {
    const match = this.trie.find(req.method, req.path);
    if (!match) {
      // Distinguish "no such path" from "wrong method" for a correct 405.
      const allowed = this.trie.allowedMethods(req.path);
      if (allowed.length > 0 && req.method !== "OPTIONS") {
        res.status(405).set("Allow", allowed.join(", ")).json({
          error: "Method Not Allowed",
          allow: allowed,
        });
        return Promise.resolve();
      }
      return next();
    }
    req.params = { ...req.params, ...match.params };
    return compose(match.handlers)(req, res, next);
  }
}

/** Fluent builder returned by router.route(path). */
class RouteBuilder {
  constructor(
    private router: Router,
    private path: string,
  ) {}
  get(...h: Middleware[]) {
    this.router.get(this.path, ...h);
    return this;
  }
  post(...h: Middleware[]) {
    this.router.post(this.path, ...h);
    return this;
  }
  put(...h: Middleware[]) {
    this.router.put(this.path, ...h);
    return this;
  }
  patch(...h: Middleware[]) {
    this.router.patch(this.path, ...h);
    return this;
  }
  delete(...h: Middleware[]) {
    this.router.delete(this.path, ...h);
    return this;
  }
  all(...h: Middleware[]) {
    this.router.all(this.path, ...h);
    return this;
  }
}

function normalizePrefix(prefix: string): string {
  if (prefix === "" || prefix === "/") return "/";
  let p = prefix.startsWith("/") ? prefix : "/" + prefix;
  if (p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

/** True if `path` is exactly `prefix` or a descendant of it. */
function pathInPrefix(path: string, prefix: string): boolean {
  if (prefix === "/") return true;
  return path === prefix || path.startsWith(prefix + "/");
}

export { RouteBuilder };
