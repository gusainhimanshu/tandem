// Task 10: automatic review triggers (docs/architecture.md, "Triggers").
// Stub from task 1: every hook function passes. Each only notes the event; host calls happen after.
import type { Deps, StatusEvent, ToolEvent } from './deps.ts'

// Called once by src/worker.ts: starts the hourly check's timer.
export function start(_deps: Deps): void {}

// agent.tool.after, step 2: reads the command only as text, never runs it.
export function notePush(_event: ToolEvent, _deps: Deps): void {}

// agent.status.changed, step 2.
export function noteDone(_event: StatusEvent, _deps: Deps): void {}
