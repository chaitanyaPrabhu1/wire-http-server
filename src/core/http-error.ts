import { reasonPhrase } from "./status.js";

/**
 * An error type that carries an HTTP status code. Throwing one of these from
 * any handler or middleware lets the central error handler produce a correct
 * response without every layer needing to know about status codes.
 *
 * `expose` controls whether `message` is sent to the client. For 5xx errors we
 * default to hiding the message (it may contain internals); 4xx are exposed.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly expose: boolean;
  readonly headers: Record<string, string>;
  readonly details?: unknown;

  constructor(
    status: number,
    message?: string,
    options: { expose?: boolean; headers?: Record<string, string>; details?: unknown; cause?: unknown } = {},
  ) {
    super(message ?? reasonPhrase(status));
    this.name = "HttpError";
    this.status = status;
    this.expose = options.expose ?? status < 500;
    this.headers = options.headers ?? {};
    this.details = options.details;
    if (options.cause !== undefined) this.cause = options.cause;
    Error.captureStackTrace?.(this, HttpError);
  }

  static badRequest(msg?: string, details?: unknown) {
    return new HttpError(400, msg, { details });
  }
  static unauthorized(msg?: string, headers?: Record<string, string>) {
    return new HttpError(401, msg, { headers });
  }
  static forbidden(msg?: string) {
    return new HttpError(403, msg);
  }
  static notFound(msg?: string) {
    return new HttpError(404, msg);
  }
  static methodNotAllowed(allow: string[]) {
    return new HttpError(405, undefined, { headers: { Allow: allow.join(", ") } });
  }
  static conflict(msg?: string) {
    return new HttpError(409, msg);
  }
  static payloadTooLarge(msg?: string) {
    return new HttpError(413, msg);
  }
  static unsupportedMediaType(msg?: string) {
    return new HttpError(415, msg);
  }
  static unprocessable(msg?: string, details?: unknown) {
    return new HttpError(422, msg, { details });
  }
  static tooManyRequests(msg?: string, headers?: Record<string, string>) {
    return new HttpError(429, msg, { headers });
  }
  static internal(msg?: string, cause?: unknown) {
    return new HttpError(500, msg, { expose: false, cause });
  }

  /** Coerce any thrown value into an HttpError. */
  static from(err: unknown): HttpError {
    if (err instanceof HttpError) return err;
    if (err instanceof Error) {
      return new HttpError(500, err.message, { expose: false, cause: err });
    }
    return new HttpError(500, String(err), { expose: false });
  }
}
