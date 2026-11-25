import { createServer, request } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InputError, invalid } from './inputs.js';

export async function requestBody(input: IncomingMessage, max = 2 * 1024 * 1024): Promise<unknown> {
  const type = input.headers['content-type']?.split(';')[0];
  if (type !== 'application/json') {
    throw new InputError('expected application/json', 415, 'media_type');
  }
  if (Number(input.headers['content-length'] ?? 0) > max) {
    throw new InputError('request too large', 413, 'body_limit');
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > max) {
      throw new InputError('request too large', 413, 'body_limit');
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
  } catch {
    invalid('request body is not UTF-8 JSON');
  }
}

export function json(response: ServerResponse, value: unknown, status = 200): void {
  const body = JSON.stringify(value) + '\n';
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

export function listener(handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>): Server {
  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.destroyed || res.headersSent) {
        return;
      }
      if (error instanceof InputError) {
        if (error.status === 413 || error.status === 415) {
          res.setHeader('connection', 'close');
        }
        json(res, { error: error.code, message: error.message }, error.status);
      } else {
        console.error(error);
        json(res, { error: 'internal', message: 'operation could not complete' }, 500);
      }
    });
  });
  server.requestTimeout = 12_000;
  server.headersTimeout = 5_000;
  return server;
}

export async function onLoopback(server: Server, port: number): Promise<number> {
  await start(server, () => server.listen({ host: '127.0.0.1', port }));
  return (server.address() as AddressInfo).port;
}

export async function onSocket(server: Server, socketPath: string): Promise<void> {
  await start(server, () => server.listen(socketPath));
}

function start(server: Server, begin: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      server.off('listening', ready);
      reject(error);
    };
    const ready = (): void => {
      server.off('error', fail);
      resolve();
    };
    server.once('error', fail);
    server.once('listening', ready);
    begin();
  });
}

export function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

export async function localRpc<T>(socketPath: string, path: string, token: string, payload?: unknown): Promise<T> {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const connection = request({
      socketPath,
      path,
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined
        ? { 'x-fixture-token': token }
        : { 'x-fixture-token': token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(3_000),
      agent: false,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (bytes: Buffer) => chunks.push(bytes));
      res.on('error', reject);
      res.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as T & { message?: string };
          const code = res.statusCode ?? 500;
          if (code >= 400) {
            reject(new InputError(value.message ?? 'fixture returned an error', code, 'fixture'));
          } else {
            resolve(value);
          }
        } catch (error) {
          reject(error);
        }
      });
    });
    connection.on('error', reject);
    connection.end(body);
  });
}
