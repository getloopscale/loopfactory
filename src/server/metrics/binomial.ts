/**
 * The binomial tail a monitor's threshold is set from (#1669). Pure: numbers in, numbers out.
 */

/** C(n, i), exact for the windows a monitor uses (LoopTrace allows at most 1000), computed as a product. */
function choose(n: number, i: number): number {
  let c = 1
  for (let j = 1; j <= i; j++) c = (c * (n - i + j)) / j
  return c
}

/** P(X >= k) for X ~ Binomial(n, p). */
export function binomialTail(n: number, p: number, k: number): number {
  if (k <= 0) return 1
  if (k > n) return 0
  let sum = 0
  for (let i = k; i <= n; i++) sum += choose(n, i) * p ** i * (1 - p) ** (n - i)
  return Math.min(1, sum)
}

/**
 * The smallest count k with P(X >= k) <= alpha for X ~ Binomial(n, p): a window of n passes at the rate p reaches
 * k bad ones with a chance of at most alpha. At least 1, and n when even a whole window of bad passes is likelier.
 */
export function breachCount(n: number, p: number, alpha: number): number {
  for (let k = 1; k <= n; k++) if (binomialTail(n, p, k) <= alpha) return k
  return n
}
