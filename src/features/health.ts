import type { Handler } from "../types.js";

/**
 * Health and readiness checks. Register named probes (DB connectivity, cache,
 * downstream APIs...); the handler runs them in parallel with a timeout and
 * returns 200 when all pass or 503 when any fails, alongside a per-check JSON
 * report. Liveness (process is up) and readiness (dependencies are ready) are
 * separated, matching Kubernetes conventions.
 */

export type CheckResult = { status: "pass" | "fail"; detail?: string };
export type HealthCheckFn = () => Promise<CheckResult> | CheckResult | Promise<boolean> | boolean;

interface RegisteredCheck {
  name: string;
  fn: HealthCheckFn;
  critical: boolean;
}

export class HealthRegistry {
  private checks: RegisteredCheck[] = [];
  private readonly startedAt = Date.now();

  /** Register a readiness probe. Critical failures flip the overall status. */
  register(name: string, fn: HealthCheckFn, options: { critical?: boolean } = {}): this {
    this.checks.push({ name, fn, critical: options.critical ?? true });
    return this;
  }

  private async run(timeoutMs: number): Promise<{
    healthy: boolean;
    checks: Record<string, CheckResult>;
  }> {
    const entries = await Promise.all(
      this.checks.map(async (check): Promise<[string, CheckResult, boolean]> => {
        try {
          const result = await withTimeout(check.fn(), timeoutMs);
          const normalized: CheckResult =
            typeof result === "boolean"
              ? { status: result ? "pass" : "fail" }
              : result;
          return [check.name, normalized, check.critical];
        } catch (err) {
          return [check.name, { status: "fail", detail: (err as Error).message }, check.critical];
        }
      }),
    );

    let healthy = true;
    const checks: Record<string, CheckResult> = {};
    for (const [name, result, critical] of entries) {
      checks[name] = result;
      if (result.status === "fail" && critical) healthy = false;
    }
    return { healthy, checks };
  }

  /** Readiness handler: runs all checks; 200 if healthy, else 503. */
  readiness(timeoutMs = 3000): Handler {
    return async (_req, res) => {
      const { healthy, checks } = await this.run(timeoutMs);
      res.status(healthy ? 200 : 503).json({
        status: healthy ? "healthy" : "unhealthy",
        uptime: Math.floor((Date.now() - this.startedAt) / 1000),
        checks,
      });
    };
  }

  /** Liveness handler: the process is running and able to serve. Always 200. */
  liveness(): Handler {
    return (_req, res) => {
      res.json({
        status: "alive",
        uptime: Math.floor((Date.now() - this.startedAt) / 1000),
        pid: process.pid,
        memory: process.memoryUsage().rss,
      });
    };
  }
}

function withTimeout<T>(value: Promise<T> | T, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(value),
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`health check timed out after ${ms}ms`)), ms).unref(),
    ),
  ]);
}
