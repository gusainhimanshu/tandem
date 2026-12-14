// Fixtures are made-up data: the build fails if one holds anything shaped like a token.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const TOKEN_SHAPES = [
  /gh[pousr]_[A-Za-z0-9]{20,}/, // GitHub classic and app tokens
  /github_pat_[A-Za-z0-9_]{20,}/,
  /glpat-[A-Za-z0-9_-]{16,}/, // GitLab
  /gl(?:oas|dt|rt|ptt|cbt|imt|agent|soat|ffct|ft)-[A-Za-z0-9_-]{16,}/,
  /ATATT[A-Za-z0-9_=-]{20,}/, // Atlassian API token
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /AKIA[0-9A-Z]{16}/,
  /(?:Bearer|Basic|token)\s+[A-Za-z0-9+/._=-]{20,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/
]

test('no fixture holds anything shaped like a token', () => {
  const dir = new URL('./fixtures/', import.meta.url)
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  assert.ok(files.length > 0)
  for (const entry of files) {
    const text = readFileSync(`${entry.parentPath}/${entry.name}`, 'utf8')
    for (const shape of TOKEN_SHAPES) assert.doesNotMatch(text, shape, `${entry.name} holds something shaped like a token`)
  }
  assert.match('ghp_' + 'a'.repeat(36), TOKEN_SHAPES[0]!) // the scan itself works
})
