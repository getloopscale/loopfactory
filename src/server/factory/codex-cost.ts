// Standard USD per million text tokens, https://developers.openai.com/api/docs/models/<model>.
// Bump the revision when rates or accounting change so old estimates are not compared as current.
export const CODEX_PRICING = 1
const rates = new Map<string, [input: number, cached: number, output: number]>([
  ['gpt-6.3-astra', [8, 0.4, 40]],
  ['gpt-6.2-astra', [8, 0.4, 40]],
  ['gpt-6.2-sol', [2, 0.1, 10]],
  ['gpt-6.1-sol', [2, 0.1, 10]],
  ['gpt-6.1-terra', [1, 0.05, 5]],
  ['gpt-6-luna', [0.1, 0.01, 0.5]],
  ['gpt-5.4', [2.5, 0.25, 15]],
  ['gpt-5.3-codex', [1.75, 0.175, 14]],
])
const warned = new Set<string>()

export type CodexUsage = {
  input_tokens?: number
  cached_input_tokens?: number
  output_tokens?: number
}

const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

/** Codex includes cache hits in the input count. The estimate is independent of how the owner pays. */
export function codexCost(model: string | undefined, usage: CodexUsage): number | undefined {
  const name = model ?? '(unspecified)'
  const rate = rates.get(name)
  if (!rate) {
    if (!warned.has(name)) {
      warned.add(name)
      console.warn(`codex_cost_unknown model=${name}`)
    }
    return undefined
  }
  const { input_tokens: input, cached_input_tokens: cached = 0, output_tokens: output } = usage
  if (!count(input) || !count(cached) || cached > input || !count(output)) return undefined
  const [inputRate, cachedRate, outputRate] = rate
  return ((input - cached) * inputRate + cached * cachedRate + output * outputRate) / 1_000_000
}
