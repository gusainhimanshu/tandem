import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NOT_SHOWN, parsePatch } from './diff.ts'

const file = (patch: string | undefined, additions = 1, deletions = 1) => ({ patch, additions, deletions })

test('a missing patch is "not shown", never an empty diff', () => {
  assert.deepEqual(parsePatch(file(undefined)), { rows: [], notShown: NOT_SHOWN })
  assert.deepEqual(parsePatch(file(undefined, 0, 0)), { rows: [], notShown: NOT_SHOWN }) // binary files have no counts either
})

test('an empty patch is a real empty diff only on a file with no changed lines', () => {
  assert.deepEqual(parsePatch(file('', 0, 0)), { rows: [] }) // a rename or mode change
  assert.deepEqual(parsePatch(file('', 3, 0)), { rows: [], notShown: NOT_SHOWN })
})

test('rows carry old and new line numbers across hunks', () => {
  const patch = [
    '@@ -1,3 +1,3 @@ function a() {',
    ' keep',
    '-old',
    '+new',
    '@@ -10,2 +10,3 @@',
    ' ten',
    '+added',
    ' eleven',
    '\\ No newline at end of file'
  ].join('\n')
  assert.deepEqual(parsePatch(file(patch)).rows, [
    { kind: ' ', oldLine: 1, newLine: 1, text: 'keep' },
    { kind: '-', oldLine: 2, text: 'old' },
    { kind: '+', newLine: 2, text: 'new' },
    { kind: ' ', oldLine: 10, newLine: 10, text: 'ten' },
    { kind: '+', newLine: 11, text: 'added' },
    { kind: ' ', oldLine: 11, newLine: 12, text: 'eleven' }
  ])
})

test('file headers before the first hunk and CRLF line ends are not rows', () => {
  const patch = 'diff --git a/x b/x\r\n--- a/x\r\n+++ b/x\r\n@@ -0,0 +1 @@\r\n+only'
  assert.deepEqual(parsePatch(file(patch)).rows, [{ kind: '+', newLine: 1, text: 'only' }])
})
