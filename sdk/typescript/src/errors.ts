/**
 * Every failure the client raises. API errors carry the HTTP status and the API's own `code`
 * (`validation_failed`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `unprocessable`, `rate_limited`, …):
 * branch on `code`, not on `message`. A request that got no answer has status 0 and code `network_error` or `timeout`.
 */
export class CloudanaError extends Error {
  /** HTTP status; 0 when no answer arrived. */
  readonly status: number;
  /** The API's error code, or `network_error` / `timeout` / `aborted` / `invalid_response` / `unexpected_redirect`. */
  readonly code: string;
  /** The API's `error.details`, when it sent any (validation issues, retryAfterSec, …). */
  readonly details?: unknown;
  /** Seconds to wait before retrying, from the Retry-After header, when the API sent one. */
  readonly retryAfter?: number;
  /** The API's X-Request-Id, for support. */
  readonly requestId?: string;
  /** The Idempotency-Key the request carried: retry with it to repeat the same request safely. */
  idempotencyKey?: string;

  constructor(init: { status: number; code: string; message: string; details?: unknown; retryAfter?: number; requestId?: string; cause?: unknown }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "CloudanaError";
    this.status = init.status;
    this.code = init.code;
    if (init.details !== undefined) this.details = init.details;
    if (init.retryAfter !== undefined) this.retryAfter = init.retryAfter;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }
}
