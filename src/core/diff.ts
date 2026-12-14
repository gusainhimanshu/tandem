// The diff parser: one file's unified-diff patch (as a host gives it) into the rows the review tab
// shows. No patch means the host did not send this file's diff: "not shown", never "empty". An empty
// patch is a real empty diff only when the file has no changed lines (a rename or a mode change);
// on a file with changed lines it is "not shown" too.
import type { ChangedFile } from './model.ts'

export type DiffRow = { kind: '+' | '-' | ' '; oldLine?: number; newLine?: number; text: string }

export const NOT_SHOWN = 'Not shown: the host sent no diff for this file (binary, too large, or renamed with no line changes). Open it on the host.'

export function parsePatch(file: Pick<ChangedFile, 'patch' | 'additions' | 'deletions'>): { rows: DiffRow[]; notShown?: string } {
  const patch = file.patch
  if (typeof patch !== 'string' || (patch === '' && file.additions + file.deletions > 0)) return { rows: [], notShown: NOT_SHOWN }
  const rows: DiffRow[] = []
  let oldLine = 0
  let newLine = 0
  let oldLeft = 0 // lines the hunk header says are still to come on each side
  let newLeft = 0
  let inHunk = false
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      oldLeft = Number(hunk[2] ?? 1)
      newLine = Number(hunk[3])
      newLeft = Number(hunk[4] ?? 1)
      inHunk = true
      continue
    }
    if (!inHunk) continue // file headers (diff --git, ---, +++) before the first hunk
    const kind = line[0]
    // An empty line inside a hunk is a blank context line whose space was stripped; past the
    // header's counts it is the patch's trailing newline.
    if (kind === ' ' || (line === '' && oldLeft > 0 && newLeft > 0)) {
      rows.push({ kind: ' ', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) })
      oldLeft--
      newLeft--
    } else if (kind === '+') {
      rows.push({ kind, newLine: newLine++, text: line.slice(1) })
      newLeft--
    } else if (kind === '-') {
      rows.push({ kind, oldLine: oldLine++, text: line.slice(1) })
      oldLeft--
    }
    // '\ No newline at end of file' carries no row
  }
  return { rows }
}
