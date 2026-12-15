// Tests make the review agent's folders here, not in this computer's own folders, and leave nothing behind.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TEMP = realpathSync(mkdtempSync(join(tmpdir(), 'tandem-tests-')))
process.env.LOCALAPPDATA = process.env.TMPDIR = process.env.TEMP = process.env.TMP = TEMP
process.on('exit', () => rmSync(TEMP, { recursive: true, force: true }))
