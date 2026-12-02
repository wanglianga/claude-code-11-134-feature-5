/**
 * 精确有理数：分子/分母均为安全整数，分母恒正。
 *
 * 对齐费用的「区间中心」可能是半毫秒（start+end 为奇数），
 * 题目要求中心先用有理数不取整、累加精确比较，因此所有费用
 * 运算都走本模块，绝不先转浮点。
 */

export interface Rational {
  /** 分子（可为负） */
  readonly num: number;
  /** 分母（恒为正整数） */
  readonly den: number;
}

export const ZERO: Rational = { num: 0, den: 1 };

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

/** 由整数构造（自动约分）。 */
export function fromInt(n: number): Rational {
  if (!Number.isSafeInteger(n)) throw new Error(`有理数分子必须是安全整数：${n}`);
  if (n === 0) return ZERO;
  return { num: n, den: 1 };
}

/** 由分子/分母构造；分母必须为非零整数，统一约分并保证 den>0。 */
export function make(num: number, den: number): Rational {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den)) {
    throw new Error(`有理数分子分母必须是安全整数：${num}/${den}`);
  }
  if (den === 0) throw new Error('有理数分母不能为 0');
  if (num === 0) return ZERO;
  const sign = den < 0 ? -1 : 1;
  const n = num * sign;
  const d = Math.abs(den);
  const g = gcd(n, d);
  return { num: n / g, den: d / g };
}

/** 精确加法（交叉相乘后约分）。 */
export function add(a: Rational, b: Rational): Rational {
  return make(a.num * b.den + b.num * a.den, a.den * b.den);
}

/** 精确减法。 */
export function sub(a: Rational, b: Rational): Rational {
  return make(a.num * b.den - b.num * a.den, a.den * b.den);
}

/** 乘整数（长度权等参数本身是非负整数）。 */
export function mulInt(a: Rational, k: number): Rational {
  if (!Number.isSafeInteger(k)) throw new Error(`乘数必须是安全整数：${k}`);
  return make(a.num * k, a.den);
}

/** 绝对值。 */
export function abs(a: Rational): Rational {
  return a.num < 0 ? { num: -a.num, den: a.den } : a;
}

/** 精确比较：负数 / 0 / 正数。 */
export function compare(a: Rational, b: Rational): -1 | 0 | 1 {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

export function equal(a: Rational, b: Rational): boolean {
  return compare(a, b) === 0;
}

export function lessThan(a: Rational, b: Rational): boolean {
  return compare(a, b) < 0;
}

/** 转数字仅用于界面展示（比较与累加绝不使用此值）。 */
export function toNumber(a: Rational): number {
  return a.num / a.den;
}

/** 展示字符串：保留精确分数，并附三位小数近似。 */
export function formatExact(a: Rational): string {
  if (a.den === 1) return String(a.num);
  const approx = (a.num / a.den).toFixed(3);
  return `${a.num}/${a.den}（≈${approx}）`;
}
