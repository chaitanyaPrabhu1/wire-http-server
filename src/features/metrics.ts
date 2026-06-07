import type { Middleware, Handler } from "../types.js";

/**
 * A minimal Prometheus-compatible metrics layer: Counter, Gauge and Histogram
 * primitives with label support, a Registry that renders the text exposition
 * format, and ready-made HTTP instrumentation (request count, in-flight gauge,
 * latency histogram). Point Prometheus at the `/metrics` handler to scrape.
 */

type Labels = Record<string, string | number>;

function labelKey(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}="${escapeLabel(String(labels[k]))}"`).join(",");
}

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

abstract class Metric {
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  abstract type: string;
  abstract render(): string[];

  protected line(suffix: string, labelStr: string, value: number): string {
    const name = this.name + suffix;
    return labelStr ? `${name}{${labelStr}} ${value}` : `${name} ${value}`;
  }
}

export class Counter extends Metric {
  type = "counter";
  private values = new Map<string, number>();

  inc(labels: Labels = {}, amount = 1): void {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + amount);
  }
  get(labels: Labels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }
  render(): string[] {
    const out: string[] = [];
    for (const [key, value] of this.values) out.push(this.line("", key, value));
    if (this.values.size === 0) out.push(this.line("", "", 0));
    return out;
  }
}

export class Gauge extends Metric {
  type = "gauge";
  private values = new Map<string, number>();

  set(value: number, labels: Labels = {}): void {
    this.values.set(labelKey(labels), value);
  }
  inc(labels: Labels = {}, amount = 1): void {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + amount);
  }
  dec(labels: Labels = {}, amount = 1): void {
    this.inc(labels, -amount);
  }
  render(): string[] {
    const out: string[] = [];
    for (const [key, value] of this.values) out.push(this.line("", key, value));
    if (this.values.size === 0) out.push(this.line("", "", 0));
    return out;
  }
}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

interface HistData {
  buckets: number[];
  sum: number;
  count: number;
}

export class Histogram extends Metric {
  type = "histogram";
  private series = new Map<string, HistData>();
  private readonly bounds: number[];

  constructor(name: string, help: string, buckets: number[] = DEFAULT_BUCKETS) {
    super(name, help);
    this.bounds = [...buckets].sort((a, b) => a - b);
  }

  observe(value: number, labels: Labels = {}): void {
    const key = labelKey(labels);
    let data = this.series.get(key);
    if (!data) {
      data = { buckets: new Array(this.bounds.length).fill(0), sum: 0, count: 0 };
      this.series.set(key, data);
    }
    data.sum += value;
    data.count += 1;
    for (let i = 0; i < this.bounds.length; i++) {
      if (value <= this.bounds[i]!) data.buckets[i]!++;
    }
  }

  render(): string[] {
    const out: string[] = [];
    for (const [key, data] of this.series) {
      // Each data.buckets[i] already holds the count of observations <= bound i,
      // which is exactly the cumulative value Prometheus expects per `le`.
      for (let i = 0; i < this.bounds.length; i++) {
        const le = String(this.bounds[i]);
        out.push(this.line("_bucket", joinLabels(key, `le="${le}"`), data.buckets[i]!));
      }
      out.push(this.line("_bucket", joinLabels(key, 'le="+Inf"'), data.count));
      out.push(this.line("_sum", key, data.sum));
      out.push(this.line("_count", key, data.count));
    }
    return out;
  }
}

function joinLabels(base: string, extra: string): string {
  return base ? `${base},${extra}` : extra;
}

export class MetricsRegistry {
  private metrics: Metric[] = [];

  register<M extends Metric>(metric: M): M {
    this.metrics.push(metric);
    return metric;
  }

  counter(name: string, help: string): Counter {
    return this.register(new Counter(name, help));
  }
  gauge(name: string, help: string): Gauge {
    return this.register(new Gauge(name, help));
  }
  histogram(name: string, help: string, buckets?: number[]): Histogram {
    return this.register(new Histogram(name, help, buckets));
  }

  /** Render all metrics in the Prometheus text exposition format. */
  expose(): string {
    const lines: string[] = [];
    for (const metric of this.metrics) {
      lines.push(`# HELP ${metric.name} ${metric.help}`);
      lines.push(`# TYPE ${metric.name} ${metric.type}`);
      lines.push(...metric.render());
    }
    return lines.join("\n") + "\n";
  }
}

/** Bundles the standard HTTP metrics and the middleware/handler to drive them. */
export class HttpMetrics {
  readonly registry: MetricsRegistry;
  private requests: Counter;
  private duration: Histogram;
  private inFlight: Gauge;

  constructor(registry = new MetricsRegistry()) {
    this.registry = registry;
    this.requests = registry.counter("http_requests_total", "Total HTTP requests");
    this.duration = registry.histogram(
      "http_request_duration_seconds",
      "HTTP request latency in seconds",
    );
    this.inFlight = registry.gauge("http_requests_in_flight", "In-flight HTTP requests");
  }

  middleware(): Middleware {
    return (req, res, next) => {
      const start = Date.now();
      this.inFlight.inc();
      res.onFinished(() => {
        this.inFlight.dec();
        const labels = { method: req.method, status: res.statusCodeValue };
        this.requests.inc(labels);
        this.duration.observe((Date.now() - start) / 1000, { method: req.method });
      });
      return next();
    };
  }

  handler(): Handler {
    return (_req, res) => {
      res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
      res.send(this.registry.expose());
    };
  }
}
