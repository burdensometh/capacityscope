import { ensure } from '../inputs.js';

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

export class Ratio {
  readonly n: bigint;
  readonly d: bigint;

  constructor(n: bigint, d = 1n) {
    ensure(d > 0n, 'ratio denominator must be positive');
    const factor = gcd(n, d);
    this.n = n / factor;
    this.d = d / factor;
  }

  static whole(value: number): Ratio {
    return new Ratio(BigInt(value));
  }

  static decimal(value: string): Ratio {
    ensure(/^(0|[1-9]\d{0,5})(\.\d{1,6})?$/.test(value), 'expected a decimal with up to six fractional places');
    const [whole, decimals = ''] = value.split('.');
    return new Ratio(BigInt(whole! + decimals), 10n ** BigInt(decimals.length));
  }

  static fraction(numerator: bigint, denominator: bigint): Ratio {
    return new Ratio(numerator, denominator);
  }

  add(other: Ratio): Ratio {
    return new Ratio(this.n * other.d + other.n * this.d, this.d * other.d);
  }

  subtract(other: Ratio): Ratio {
    return new Ratio(this.n * other.d - other.n * this.d, this.d * other.d);
  }

  multiply(other: Ratio): Ratio {
    return new Ratio(this.n * other.n, this.d * other.d);
  }

  divide(other: Ratio): Ratio {
    ensure(other.n > 0n, 'divisor must be positive');
    return new Ratio(this.n * other.d, this.d * other.n);
  }

  compare(other: Ratio): number {
    const difference = this.n * other.d - other.n * this.d;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  ceil(): bigint {
    if (this.n <= 0n) {
      return this.n / this.d;
    }
    return (this.n + this.d - 1n) / this.d;
  }

  json(): Exact {
    return { numerator: this.n.toString(), denominator: this.d.toString() };
  }
}

export interface Exact {
  numerator: string;
  denominator: string;
}

export interface Fraction {
  numerator: number;
  denominator: number;
}

export const ZERO = Ratio.whole(0);

export function fromExact(value: Exact): Ratio {
  return new Ratio(BigInt(value.numerator), BigInt(value.denominator));
}
