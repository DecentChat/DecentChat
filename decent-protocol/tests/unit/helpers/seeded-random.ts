/**
 * Deterministic, seedable PRNG for tests.
 *
 * Replaces unseeded `Math.random()` in tests that need pseudo-randomness (e.g.
 * shuffles, random byte fills). With a fixed seed, a failing run reproduces
 * exactly instead of being a one-in-a-thousand heisenbug.
 *
 * Algorithm: mulberry32 — tiny, fast, good enough statistical quality for test
 * fixtures. NOT for cryptographic use.
 */

/** Returns a function that yields the next float in [0, 1) for the given seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Convenience: a seeded RNG with helpers used across tests. */
export class SeededRandom {
  private readonly next: () => number;

  constructor(seed: number) {
    this.next = mulberry32(seed);
  }

  /** Next float in [0, 1). */
  random(): number {
    return this.next();
  }

  /** Next integer in [0, maxExclusive). */
  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive);
  }

  /** Deterministic Fisher-Yates shuffle (returns a new array). */
  shuffle<T>(items: readonly T[]): T[] {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  /** Fill a Uint8Array with deterministic pseudo-random bytes. */
  fillBytes(target: Uint8Array): Uint8Array {
    for (let i = 0; i < target.length; i++) {
      target[i] = this.int(256);
    }
    return target;
  }
}
