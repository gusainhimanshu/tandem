// Tasks 6, 7, 9: the tool list and Tandem's exact full tool names.
// TOOL_NAMES is the one list hooks.ts (failSafe) and the tickets match against: exact names, one entry per
// tool and per spelling an agent sends, no prefix or pattern. Task 6 adds each spelling it records.
const TOOLS = ['get_pull_request', 'get_diff', 'get_context', 'comment', 'review', 'submit_review', 'approve']
export const TOOL_NAMES: ReadonlySet<string> = new Set(TOOLS.map((tool) => `mcp__tandem__tandem_${tool}`))
