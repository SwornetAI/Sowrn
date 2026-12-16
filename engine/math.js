// Deterministic math.
//
// The arithmetic contract: every engine (browser, Node, any OS) must produce
// bit-identical results. IEEE-754 rounds + - * / and sqrt exactly, but
// Math.exp, Math.sin, Math.cos, Math.pow and friends are implementation
// defined. So this module builds the transcendental functions from the
// exact operations only, with a fixed evaluation order.

const LN2 = 0.6931471805599453;
const INV_LN2 = 1.4426950408889634;
const TWO_PI = 6.283185307179586;

// 2^k computed by exact multiplication.
function pow2(k) {
  let r = 1;
  let b = k < 0 ? 0.5 : 2;
  let n = k < 0 ? -k : k;
  while (n) {
    if (n & 1) r *= b;
    n >>= 1;
    if (n) b *= b;
  }
  return r;
}

export function exp(x) {
  if (x !== x) return NaN;
  if (x > 709) return Infinity;
  if (x < -745) return 0;
  const k = Math.floor(x * INV_LN2 + 0.5);
  const r = x - k * LN2; // |r| <= ~0.35
  let term = 1;
  let sum = 1;
  for (let i = 1; i <= 14; i++) {
    term = (term * r) / i;
    sum += term;
  }
  return sum * pow2(k);
}

// Reduce x into [-pi, pi].
function reduce(x) {
  const n = Math.floor(x / TWO_PI + 0.5);
  return x - n * TWO_PI;
}

export function sin(x) {
  const r = reduce(x);
  const r2 = r * r;
  let term = r;
  let sum = r;
  for (let i = 1; i <= 13; i++) {
    term = (-term * r2) / ((2 * i) * (2 * i + 1));
    sum += term;
  }
  return sum;
}

export function cos(x) {
  const r = reduce(x);
  const r2 = r * r;
  let term = 1;
  let sum = 1;
  for (let i = 1; i <= 13; i++) {
    term = (-term * r2) / ((2 * i - 1) * (2 * i));
    sum += term;
  }
  return sum;
}

// Natural log, by Newton iteration on exp. Used only off the hot path
// (loss reporting), never inside the replayable forward pass.
export function ln(x) {
  if (x <= 0) return -Infinity;
  let y = 0;
  let m = x;
  let k = 0;
  while (m > 2) { m /= 2; k++; }
  while (m < 1) { m *= 2; k--; }
  y = m - 1;
  for (let i = 0; i < 30; i++) y = y - 1 + m / exp(y);
  return y + k * LN2;
}
