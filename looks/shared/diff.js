import { esc } from './icons.js'

// Renders one hunk as a <table>. commentRows(file, newNo) returns extra <tr> markup to put under a line;
// mark(hunk, newNo) returns markup put before the new line number (a risk icon, so risk is not colour alone).
export function renderHunk(h, { commentRows = () => '', lineClass = () => '', mark = () => '' } = {}) {
  const rows = h.lines.map(([t, o, n, text]) => {
    const cls = t === '+' ? 'add' : t === '-' ? 'del' : ''
    return `<tr class="line ${cls} ${lineClass(h, n)}" data-line="${n ?? ''}">
      <td class="no">${o ?? ''}</td><td class="no">${n ? mark(h, n) : ''}${n ?? ''}</td><td class="sign">${t.trim()}</td><td class="code">${esc(text)}</td>
    </tr>${n ? commentRows(h.file, n) : ''}`
  }).join('')
  return `<table class="diff" aria-label="Diff of ${esc(h.file)}"><tbody>
    <tr class="hunk"><td colspan="4">${esc(h.header)}</td></tr>${rows}</tbody></table>`
}
