// Standard USD per million tokens of the Claude API, as Anthropic listed them on 2026-12-29.
// Bump the revision when rates or accounting change so old estimates are not compared as current.
export const CLAUDE_PRICING = 1
// Cache writes of five minutes cost 1.25 times the input rate and of one hour twice it.
type Rate = [input: number, cacheRead: number, output: number]
const rates = new Map<string, Rate>([
  ['claude-fable-5-2', [8, 0.2, 40]],
  ['claude-fable-5-1', [10, 0.25, 50]],
  ['claude-fable-5', [10, 1, 50]],
  ['claude-opus-5-6', [4, 0.2, 20]],
  ['claude-opus-5-5', [4, 0.2, 20]],
  ['claude-opus-5', [5, 0.5, 25]],
  ['claude-sonnet-5-6', [2, 0.1, 10]],
  ['claude-sonnet-5-5', [2, 0.1, 10]],
  ['claude-sonnet-5', [2, 0.2, 10]],
  ['claude-sonnet-4-6', [3, 0.3, 15]],
  ['claude-haiku-5-5', [0.1, 0.01, 0.5]],
])
// A message whose prompt (input, cache reads and cache writes together) is over a limit pays a higher tier.
const longPrompt = new Map<string, { over: number; rate: Rate }>([
  ['claude-haiku-5-5', { over: 100_000, rate: [0.5, 0.05, 2.5] }],
])
const warned = new Set<string>()

/** The `usage` of one message, as the Claude API and Claude Code's `assistant` events report it. */
export type ClaudeUsage = {
  input_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  output_tokens?: number
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }
}

const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

/** The tokens written to the cache for an hour, of all those written; the rest are for five minutes. */
function hourWrites(usage: ClaudeUsage, written: number): number | undefined {
  const hour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  return count(hour) && hour <= written ? hour : undefined
}

/** Claude counts cache hits and writes apart from input. The estimate is independent of how the owner pays. */
export function claudeCost(model: string | undefined, usage: ClaudeUsage): number | undefined {
  const name = model ?? '(unspecified)'
  const rate = rates.get(name)
  if (!rate) {
    if (!warned.has(name)) {
      warned.add(name)
      console.warn(`claude_cost_unknown model=${name}`)
    }
    return undefined
  }
  const {
    input_tokens: input,
    cache_creation_input_tokens: written = 0,
    cache_read_input_tokens: read = 0,
    output_tokens: output,
  } = usage
  if (!count(input) || !count(written) || !count(read) || !count(output)) return undefined
  const hour = hourWrites(usage, written)
  if (hour === undefined) return undefined
  const long = longPrompt.get(name)
  const [inputRate, readRate, outputRate] =
    long && input + written + read > long.over ? long.rate : rate
  const writes = (written - hour) * inputRate * 1.25 + hour * inputRate * 2
  return (input * inputRate + writes + read * readRate + output * outputRate) / 1_000_000
}
