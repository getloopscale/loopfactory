/** Standard short-context USD per million tokens, checked 2026-12-23.
 * https://developers.openai.com/api/docs/pricing/
 * https://developers.openai.com/api/docs/models/gpt-6.1-sol
 * An API-equivalent estimate even when the pass used a subscription.
 */
const prices = new Map([
  ['gpt-6.3-astra', { input: 8, cached: 0.4, output: 40 }],
  ['gpt-6.2-sol', { input: 2, cached: 0.1, output: 10 }],
  ['gpt-6.1-sol', { input: 2, cached: 0.1, output: 10 }],
  ['gpt-6.1-terra', { input: 1, cached: 0.05, output: 5 }],
  ['gpt-6-luna', { input: 0.1, cached: 0.01, output: 0.5 }],
])

export type CodexUsage = {
  model: string
  tokensIn: number
  tokensCached: number
  tokensOut: number
}

export function validCounts(input: number | undefined, cached: number, output: number | undefined) {
  return (
    input !== undefined &&
    output !== undefined &&
    [input, cached, output].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    cached <= input
  )
}

const warned = new Set<string>()

export function codexPrice(model: string) {
  const price = prices.get(model)
  if (!price && !warned.has(model)) {
    warned.add(model)
    console.warn(`codex_price_missing model=${JSON.stringify(model)}`)
  }
  return price
}

export function codexCost(usage: CodexUsage): number | undefined {
  const { model, tokensIn, tokensCached, tokensOut } = usage
  const price = codexPrice(model)
  if (!price) return undefined
  if (!validCounts(tokensIn, tokensCached, tokensOut)) return undefined
  return (
    ((tokensIn - tokensCached) * price.input +
      tokensCached * price.cached +
      tokensOut * price.output) /
    1_000_000
  )
}
