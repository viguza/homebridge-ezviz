import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { inspect } from 'util';
import { isRetryableError } from '../../src/api/ezviz-requests';
import { HttpError, httpRequest } from '../../src/utils/http';

describe('httpRequest', () => {
  let server: Server;
  let url: string;
  let answer: (request: IncomingMessage, body: string, response: ServerResponse) => void;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
      }
      answer(request, body, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/path`;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const failure = (promise: Promise<unknown>) => promise.then(() => undefined, (error) => error as HttpError);

  test('sends the headers and body, leaving out headers with no value', async () => {
    answer = (request, body, response) => response.end(JSON.stringify({ method: request.method, headers: request.headers, body }));
    const headers = { 'User-Agent': 'EZVIZ', 'sessionId': 'abc', 'clientType': undefined };
    const { data } = await httpRequest<{ method: string; headers: object; body: string }>({ method: 'PUT', url, headers, data: 'a=1' });

    expect(data).toMatchObject({ method: 'PUT', body: 'a=1', headers: { 'user-agent': 'EZVIZ', 'sessionid': 'abc' } });
    expect(data.headers).not.toHaveProperty('clienttype');
  });

  test('returns pictures untouched, and text that is not JSON as it is', async () => {
    const picture = Buffer.from([0xff, 0xd8, 0x00, 0x80]);
    answer = (_request, _body, response) => response.end(picture);
    expect((await httpRequest<Buffer>({ url, responseType: 'buffer' })).data).toEqual(picture);
    answer = (_request, _body, response) => response.end('<html>');
    expect((await httpRequest({ url })).data).toBe('<html>');
  });

  test('only server errors are worth retrying', async () => {
    answer = (_request, _body, response) => response.writeHead(503).end();
    const unavailable = await failure(httpRequest({ url }));
    expect(unavailable?.status).toBe(503);
    expect(isRetryableError(unavailable)).toBe(true);
    answer = (_request, _body, response) => response.writeHead(401).end();
    const unauthorized = await failure(httpRequest({ url }));
    expect(unauthorized?.status).toBe(401);
    expect(isRetryableError(unauthorized)).toBe(false);
  });

  test('says why there was no answer, and that can be retried', async () => {
    answer = () => undefined;
    const slow = await failure(httpRequest({ url, timeout: 50 }));
    expect(slow?.message).toMatch(/within 50 ms/);
    const refused = await failure(httpRequest({ url: 'http://127.0.0.1:1/' }));
    expect(refused).toBeInstanceOf(HttpError);
    answer = (request) => request.socket.destroy();
    const dropped = await failure(httpRequest({ url }));
    expect([slow, refused, dropped].map(isRetryableError)).toEqual([true, true, true]);
  });

  test('gives up on an answer over the size limit', async () => {
    answer = (_request, _body, response) => response.end(Buffer.alloc(2000));
    expect((await httpRequest<Buffer>({ url, responseType: 'buffer', maxBytes: 2000 })).data).toHaveLength(2000);
    expect((await failure(httpRequest({ url, maxBytes: 1999 })))?.message).toMatch(/larger than 1999 bytes/);
  });

  describe('with httpsOnly', () => {
    afterEach(() => jest.restoreAllMocks());

    test('never contacts an address without HTTPS', async () => {
      const fetched = jest.spyOn(globalThis, 'fetch');
      expect((await failure(httpRequest({ url, httpsOnly: true })))?.message).toMatch(/without HTTPS/);
      expect(fetched).not.toHaveBeenCalled();
    });

    test('follows redirects, but not to an address without HTTPS', async () => {
      const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
      const fetched = jest.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(redirect('/moved'))
        .mockResolvedValueOnce(new Response('{"ok":true}'));
      expect((await httpRequest({ url: 'https://pic.example/a', httpsOnly: true })).data).toEqual({ ok: true });
      expect(String(fetched.mock.calls[1][0])).toBe('https://pic.example/moved');

      fetched.mockReset().mockResolvedValueOnce(redirect(url));
      expect((await failure(httpRequest({ url: 'https://pic.example/a', httpsOnly: true })))?.message).toMatch(/without HTTPS/);
      expect(fetched).toHaveBeenCalledTimes(1);

      fetched.mockReset().mockImplementation(async () => redirect('/again'));
      expect((await failure(httpRequest({ url: 'https://pic.example/a', httpsOnly: true })))?.message).toMatch(/Too many redirects/);
    });
  });

  test('errors never carry the session or password sent', async () => {
    answer = (_request, _body, response) => response.writeHead(500).end();
    const request = { method: 'POST' as const, headers: { sessionId: 's3cr3t' }, data: 'password=s3cr3t' };
    const answered = await failure(httpRequest({ url: `${url}?s3cr3t`, ...request }));
    const unanswered = await failure(httpRequest({ url: 'http://127.0.0.1:1/s3cr3t', ...request }));
    expect(inspect([answered, unanswered], { depth: 9, showHidden: true })).not.toContain('s3cr3t');
  });
});
