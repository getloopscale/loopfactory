import type { HookHandlers } from 'loopzero-agents'

import { enforcementEvent, type ReportEnforcement } from '../../trust/enforcement'

/**
 * The only tools an agent may call. The SDK gives every agent its own built-in tools (a shell, file
 * access) beside the ones declared with `.tool()`, and the assistant runs inside the server's own
 * process, so a built-in it was never meant to have is a shell on the machine that holds the factory's
 * credentials. Anything not named here is refused, and the message tells the model so it stops asking.
 * Each refusal is handed to `report` as one `only_tools` event of the run (#1960), keyed by the call and
 * carrying neither the tool's name nor its arguments.
 */
export function onlyTools(allowed: readonly string[], report?: ReportEnforcement): HookHandlers {
  const names = new Set(allowed)
  // A call the SDK gave no id is told apart by its order among this hook's refusals.
  let refused = 0
  return {
    pre_tool_call: (ctx) => {
      if (names.has(ctx.name)) return undefined
      refused += 1
      try {
        report?.(
          enforcementEvent(
            'only_tools',
            { sessionId: ctx.runId },
            `${ctx.runId}/${ctx.toolUseId ?? `refusal-${refused}`}`,
          ),
        )
      } catch {
        // The refusal never depends on its report: a report that fails still blocks the call.
      }
      return {
        block: true,
        message: `The tool "${ctx.name}" is not available to you. You can only use: ${allowed.join(', ')}.`,
      }
    },
  }
}
