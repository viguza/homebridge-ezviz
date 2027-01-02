export type HttpMethod = 'GET' | 'POST' | 'PUT';

export interface HttpRequest {
  method?: HttpMethod;
  url: string;
  /** Headers with no value are left out. */
  headers?: Record<string, string | undefined>;
  data?: string;
  timeout?: number;
  responseType?: 'json' | 'buffer';
  /** Refuse anything but HTTPS, also when redirected. For addresses that come from elsewhere. */
  httpsOnly?: boolean;
  /** Give up on answers larger than this. */
  maxBytes?: number;
}

export interface HttpResponse<T> {
  status: number;
  data: T;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;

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

/** Like fetch, but checks the address of every redirect before following it. */
async function fetchHttpsOnly(url: string, options: RequestInit): Promise<Response> {
  let target = new URL(url);
  for (let redirects = 0; ; redirects++) {
    if (target.protocol !== 'https:') {
      throw new HttpError(`Refused to use ${target.host} without HTTPS`);
    }
    const response = await fetch(target, { ...options, redirect: 'manual' });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!location) {
      return response;
    }
    await response.body?.cancel();
    if (redirects >= MAX_REDIRECTS) {
      throw new HttpError(`Too many redirects from ${target.host}`);
    }
    target = new URL(location, target);
  }
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let received = 0;
  // Node's streams can be iterated, but TypeScript's web types don't say so.
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    received += chunk.length;
    if (received > maxBytes) {
      throw new HttpError(`The answer is larger than ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function httpRequest<T>(request: HttpRequest): Promise<HttpResponse<T>> {
  const { method = 'GET', url, data, timeout = DEFAULT_TIMEOUT_MS, responseType = 'json', httpsOnly, maxBytes = Infinity } = request;
  const { host } = new URL(url);
  const headers = Object.entries(request.headers ?? {})
    .filter((header): header is [string, string] => header[1] !== undefined);

  let status: number;
  let body: Buffer;
  try {
    const options = { method, headers, body: data, signal: AbortSignal.timeout(timeout) };
    const response = await (httpsOnly ? fetchHttpsOnly(url, options) : fetch(url, options));
    status = response.status;
    body = await readBody(response, maxBytes);
  } catch (error) {
    throw error instanceof HttpError ? error : toHttpError(error, host, timeout);
  }
  if (status < 200 || status >= 300) {
    throw new HttpError(`${host} answered with status ${status}`, status);
  }
  return { status, data: (responseType === 'buffer' ? body : parseJson(body.toString())) as T };
}
