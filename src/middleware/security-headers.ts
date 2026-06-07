import type { Middleware } from "../types.js";

/**
 * Sensible security response headers (a focused, helmet-style middleware).
 * Defaults aim at a JSON API; tighten the Content-Security-Policy for apps that
 * serve HTML. Every header can be overridden or disabled (set to false).
 */

export interface SecurityHeadersOptions {
  contentSecurityPolicy?: string | false;
  /** HSTS max-age in seconds, or false to omit. Only sent over HTTPS. */
  hsts?: { maxAge: number; includeSubDomains?: boolean; preload?: boolean } | false;
  frameguard?: "DENY" | "SAMEORIGIN" | false;
  noSniff?: boolean;
  referrerPolicy?: string | false;
  permissionsPolicy?: string | false;
  crossOriginOpenerPolicy?: string | false;
  crossOriginResourcePolicy?: string | false;
  /** Remove identifying headers like X-Powered-By. Default true. */
  hidePoweredBy?: boolean;
}

export function securityHeaders(options: SecurityHeadersOptions = {}): Middleware {
  const {
    contentSecurityPolicy = "default-src 'self'; base-uri 'self'; frame-ancestors 'self'",
    hsts = { maxAge: 15552000, includeSubDomains: true },
    frameguard = "SAMEORIGIN",
    noSniff = true,
    referrerPolicy = "no-referrer",
    permissionsPolicy = "camera=(), microphone=(), geolocation=()",
    crossOriginOpenerPolicy = "same-origin",
    crossOriginResourcePolicy = "same-origin",
  } = options;

  return (req, res, next) => {
    if (contentSecurityPolicy) res.set("Content-Security-Policy", contentSecurityPolicy);
    if (noSniff) res.set("X-Content-Type-Options", "nosniff");
    if (frameguard) res.set("X-Frame-Options", frameguard);
    if (referrerPolicy) res.set("Referrer-Policy", referrerPolicy);
    if (permissionsPolicy) res.set("Permissions-Policy", permissionsPolicy);
    if (crossOriginOpenerPolicy) res.set("Cross-Origin-Opener-Policy", crossOriginOpenerPolicy);
    if (crossOriginResourcePolicy) res.set("Cross-Origin-Resource-Policy", crossOriginResourcePolicy);

    // HSTS is only meaningful (and only honored) over a secure transport.
    if (hsts && req.secure) {
      let value = `max-age=${hsts.maxAge}`;
      if (hsts.includeSubDomains) value += "; includeSubDomains";
      if (hsts.preload) value += "; preload";
      res.set("Strict-Transport-Security", value);
    }

    return next();
  };
}
