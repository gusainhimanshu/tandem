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

// Some patches lose the single space of a blank context line. The hunk header's counts tell such a
// line from the patch's trailing newline.
const rowsOf = (patch: string) => parsePatch(file(patch)).rows.map((r) => [r.kind, r.oldLine, r.newLine, r.text])

test('a blank context line with its space stripped keeps the line numbers after it right', () => {
  assert.deepEqual(rowsOf('@@ -1,3 +1,3 @@\n\n-b\n+c\n d\n'), [
    [' ', 1, 1, ''], ['-', 2, undefined, 'b'], ['+', undefined, 2, 'c'], [' ', 3, 3, 'd']
  ]) // at the start
  assert.deepEqual(rowsOf('@@ -1,4 +1,4 @@\n a\n\n-b\n+c\n d'), [
    [' ', 1, 1, 'a'], [' ', 2, 2, ''], ['-', 3, undefined, 'b'], ['+', undefined, 3, 'c'], [' ', 4, 4, 'd']
  ]) // in the middle
  assert.deepEqual(rowsOf('@@ -1,2 +1,2 @@\n-a\n+b\n\n@@ -9 +9 @@\n x\n'), [
    ['-', 1, undefined, 'a'], ['+', undefined, 1, 'b'], [' ', 2, 2, ''], [' ', 9, 9, 'x']
  ]) // at the end, before the next hunk
  assert.deepEqual(rowsOf('@@ -5,4 +5,4 @@\n a\n\n\n d\n'), [
    [' ', 5, 5, 'a'], [' ', 6, 6, ''], [' ', 7, 7, ''], [' ', 8, 8, 'd']
  ]) // two in a row; the trailing newline is no row
})

test('a blank added and a blank removed line count on their own side only', () => {
  assert.deepEqual(rowsOf('@@ -1,3 +1,3 @@\n a\n-\n+\n b'), [
    [' ', 1, 1, 'a'], ['-', 2, undefined, ''], ['+', undefined, 2, ''], [' ', 3, 3, 'b']
  ])
})
