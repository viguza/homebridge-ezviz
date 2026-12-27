export type HttpMethod = 'GET' | 'POST' | 'PUT';

export interface HttpRequest {
  method?: HttpMethod;
  url: string;
  /** Headers with no value are left out. */
  headers?: Record<string, string | undefined>;
  data?: string;
  timeout?: number;
  responseType?: 'json' | 'buffer';
}

export interface HttpResponse<T> {
  status: number;
  data: T;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * A request that got no answer, or one with an error status. These end up in users' logs,
 * so it never carries the request itself: its headers and body hold the account's session,
 * email and password hash.
 */
export class HttpError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Why fetch failed. Its own message is just "fetch failed", with the reason in `cause`. */
function toHttpError(error: unknown, host: string, timeout: number): HttpError {
  const { name, message, cause } = error as Error & { cause?: Error & { code?: string } };
  if (name === 'TimeoutError') {
    return new HttpError(`No answer from ${host} within ${timeout} ms`, undefined, 'ETIMEDOUT');
  }
  // Trying several addresses at once fails with an error that has a code but no message.
  const reason = cause?.message || cause?.code || message;
  return new HttpError(`Could not reach ${host}: ${reason}`, undefined, cause?.code);
}

/** The parsed body, or its text when it isn't JSON, so callers can report what they got. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function httpRequest<T>(request: HttpRequest): Promise<HttpResponse<T>> {
  const { method = 'GET', url, data, timeout = DEFAULT_TIMEOUT_MS, responseType = 'json' } = request;
  const { host } = new URL(url);
  const headers = Object.entries(request.headers ?? {})
    .filter((header): header is [string, string] => header[1] !== undefined);

  let status: number;
  let body: Buffer;
  try {
    const response = await fetch(url, { method, headers, body: data, signal: AbortSignal.timeout(timeout) });
    status = response.status;
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw toHttpError(error, host, timeout);
  }
  if (status < 200 || status >= 300) {
    throw new HttpError(`${host} answered with status ${status}`, status);
  }
  return { status, data: (responseType === 'buffer' ? body : parseJson(body.toString())) as T };
}
