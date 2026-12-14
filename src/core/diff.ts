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
  let inHunk = false
  for (const line of patch.split(/\r?\n/)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      inHunk = true
      continue
    }
    if (!inHunk) continue // file headers (diff --git, ---, +++) before the first hunk
    const kind = line[0]
    if (kind === '+') rows.push({ kind, newLine: newLine++, text: line.slice(1) })
    else if (kind === '-') rows.push({ kind, oldLine: oldLine++, text: line.slice(1) })
    else if (kind === ' ') rows.push({ kind, oldLine: oldLine++, newLine: newLine++, text: line.slice(1) })
    // '\ No newline at end of file' and a trailing empty line carry no row
  }
  return { rows }
}
