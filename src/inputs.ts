import { createHash } from 'node:crypto';

export class InputError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'invalid',
  ) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new InputError(message);
}

export function conflict(message: string): never {
  throw new InputError(message, 409, 'conflict');
}

export function absent(message: string): never {
  throw new InputError(message, 404, 'not_found');
}

export function ensure(test: unknown, detail: string): asserts test {
  if (!test) {
    invalid(detail);
  }
}

export function object(value: unknown, label: string): Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value), label + ' must be an object');
  return value as Record<string, unknown>;
}

export function fields(data: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(data)) {
    ensure(allowed.includes(key), 'unexpected field ' + key);
  }
}

export function identifier(value: unknown, label: string): string {
  ensure(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value), label + ' must be an identifier');
  return value;
}

export function text(value: unknown, label: string, max = 200): string {
  ensure(typeof value === 'string' && value.trim() !== '' && value.length <= max, label + ' must be a nonempty string');
  return value;
}

export function integer(value: unknown, label: string, low: number, high: number): number {
  ensure(typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high,
    label + ' must be an integer from ' + low + ' to ' + high);
  return value;
}

export function oneOf<T extends string>(value: unknown, label: string, options: readonly T[]): T {
  ensure(typeof value === 'string' && options.includes(value as T), label + ' must be one of ' + options.join(', '));
  return value as T;
}

export function list(value: unknown, label: string, max: number, min = 0): unknown[] {
  ensure(Array.isArray(value) && value.length >= min && value.length <= max,
    label + ' must have ' + min + ' to ' + max + ' entries');
  return value;
}

export function unique<T>(rows: readonly T[], key: (row: T) => string, label: string): void {
  const found = new Set<string>();
  for (const row of rows) {
    const id = key(row);
    ensure(!found.has(id), 'duplicate ' + label + ' ' + id);
    found.add(id);
  }
}

export function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function canonical(input: unknown): string {
  if (Array.isArray(input)) {
    return '[' + input.map(canonical).join(',') + ']';
  }
  if (input !== null && typeof input === 'object') {
    const data = input as Record<string, unknown>;
    return '{' + Object.keys(data).sort(order).map(key => JSON.stringify(key) + ':' + canonical(data[key])).join(',') + '}';
  }
  ensure(input === null || typeof input === 'string' || typeof input === 'boolean' ||
    (typeof input === 'number' && Number.isFinite(input)), 'expected a JSON value');
  return JSON.stringify(input);
}

export function digest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function fingerprint(scope: string, data: unknown): string {
  return digest(scope + '\0' + canonical(data));
}

export function key(...parts: (string | number)[]): string {
  return JSON.stringify(parts);
}

export class Serial {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(next: () => Promise<T>): Promise<T> {
    const result = this.tail.then(next);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
