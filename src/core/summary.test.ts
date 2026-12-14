import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LIMITS, RECOMMENDATIONS, summaryProblem, TOPIC_MAX, TOPIC_REQUIRED } from './summary.ts'

const valid = () => ({
  headSha: 'a'.repeat(40),
  agent: 'claude',
  recommendation: 'comment',
  notRead: ['docs/big.md'],
  moreRisks: 0,
  bullets: [
    { topic: 'product', text: 'A recipe app.' },
    { topic: 'recent', text: 'Sessions moved to cookies.' },
    { topic: 'change', text: 'Limits share links.' },
    { topic: 'size', text: '1 file.' },
    { topic: 'risk', text: 'Routes run before the session.', where: { path: 'server/app.ts', line: 15 } },
    { topic: 'risk', text: 'No TTL on the key.' },
    { topic: 'check', text: 'The middleware order.' },
  ],
})
const why = (change: (s: any) => void) => {
  const s = valid()
  change(s)
  return summaryProblem(s)
}

const least = () => [{ topic: 'change', text: 'Fixes a typo.' }, { topic: 'size', text: '1 file.' }]

test('a valid summary has no problem: full, the least one, and every recommendation', () => {
  assert.equal(summaryProblem(valid()), null)
  assert.equal(why((s) => ((s.bullets = least()), (s.notRead = []))), null, 'what changed, how big, and nothing unread is a valid answer')
  for (const r of RECOMMENDATIONS) assert.equal(why((s) => (s.recommendation = r)), null, r)
})

test('each limit holds at its edge: the value at the limit is valid, one past it is refused by name', () => {
  const x = (n: number) => 'x'.repeat(n)
  const edges: [string, (s: any, n: number) => void, number][] = [
    ['headSha', (s, n) => (s.headSha = x(n)), LIMITS.headSha],
    ['agent', (s, n) => (s.agent = x(n)), LIMITS.agent],
    ['bullets[0].text', (s, n) => (s.bullets[0].text = x(n)), LIMITS.text],
    ['bullets[4].where.path', (s, n) => (s.bullets[4].where.path = x(n)), LIMITS.path],
    ['notRead[0]', (s, n) => (s.notRead[0] = x(n)), LIMITS.path],
    ['notRead', (s, n) => (s.notRead = Array.from({ length: n }, () => 'a.ts')), LIMITS.notRead],
  ]
  for (const [name, set, max] of edges) {
    assert.equal(why((s) => set(s, max)), null, `${name} at ${max}`)
    assert.ok(why((s) => set(s, max + 1))?.startsWith(`${name} `), `${name} past ${max}: ${why((s) => set(s, max + 1))}`)
  }
  assert.equal(why((s) => (s.moreRisks = LIMITS.moreRisks)), null, 'moreRisks at 99')
  for (const bad of [LIMITS.moreRisks + 1, -1, 0.5, '0', null, NaN]) assert.equal(why((s) => (s.moreRisks = bad)), 'moreRisks is not a whole number from 0 to 99', String(bad))
  assert.equal(why((s) => delete s.moreRisks), 'moreRisks is missing')
  assert.equal(valid().bullets.length, LIMITS.bullets)
  assert.equal(why((s) => s.bullets.push({ topic: 'check', text: 'One more.' })), `bullets has more than ${LIMITS.bullets} items`)
  for (const [topic, max] of Object.entries(TOPIC_MAX)) {
    const of = (n: number) => why((s) => (s.bullets = [...least().filter((b) => b.topic !== topic), ...Array.from({ length: n }, () => ({ topic, text: 'x' }))]))
    assert.equal(of(max), null, `${max} of ${topic}`)
    assert.equal(of(max + 1), `bullets has more than ${max} of topic ${topic}`)
  }
})

test('a summary says what changed and how big: exactly one change and one size bullet', () => {
  assert.deepEqual(TOPIC_REQUIRED, ['change', 'size'])
  assert.equal(why((s) => (s.bullets = [])), 'bullets has no change bullet')
  assert.equal(why((s) => (s.bullets = [least()[1]])), 'bullets has no change bullet')
  assert.equal(why((s) => (s.bullets = [least()[0]])), 'bullets has no size bullet')
  assert.equal(why((s) => (s.bullets = s.bullets.filter((b: any) => b.topic !== 'size'))), 'bullets has no size bullet')
  assert.equal(why((s) => (s.bullets = [...least(), least()[0]])), 'bullets has more than 1 of topic change')
  assert.equal(why((s) => (s.bullets = s.bullets.filter((b: any) => b.topic !== 'product' && b.topic !== 'recent'))), null, 'product and recent may be left out')
})

test('every string says something and stacks no more than 4 combining marks', () => {
  const places: [string, (s: any, v: string) => void][] = [
    ['headSha', (s, v) => (s.headSha = v)],
    ['agent', (s, v) => (s.agent = v)],
    ['bullets[0].text', (s, v) => (s.bullets[0].text = v)],
    ['bullets[4].where.path', (s, v) => (s.bullets[4].where.path = v)],
    ['notRead[0]', (s, v) => (s.notRead[0] = v)],
  ]
  const mark = '\u0301'
  for (const [name, set] of places) {
    for (const blank of ['', ' ', ' \t\n ', '\u00a0\u3000', '\u200b\u2060\ufeff', mark.repeat(3)]) assert.equal(why((s) => set(s, blank)), `${name} is blank`, JSON.stringify(blank))
    assert.equal(why((s) => set(s, `e${mark.repeat(LIMITS.marks)} e${mark.repeat(LIMITS.marks)}`)), null, `${name}: 4 marks in a row, twice`)
    assert.equal(why((s) => set(s, `e${mark.repeat(LIMITS.marks + 1)}`)), `${name} has more than 4 combining marks in a row`)
    assert.equal(why((s) => set(s, 'a\u0336\u0489\u20dd\ufe0f\u0301')), `${name} has more than 4 combining marks in a row`, 'marks of every kind count')
    for (const fine of [' padded ', 'テスト', 'नमस्ते', '🙂', '-']) assert.equal(why((s) => set(s, fine)), null, `${name}: ${fine}`)
  }
  assert.equal(LIMITS.text, 240)
})

test('format characters between combining marks do not split a run', () => {
  const risk = (text: string) => why((s) => (s.bullets[4].text = text))
  const refused = 'bullets[4].text has more than 4 combining marks in a row'
  const M = '\u0301' // a combining acute accent
  const ZWJ = '\u200d'
  assert.equal(risk('e' + [M, M, M, M, M].join(ZWJ)), refused, "the tester's: five marks, a zero-width joiner between each")
  assert.equal(risk('a' + (M + M + M + M + ZWJ).repeat(20)), refused, "the reviewer's: 80 accents on one letter, a joiner after every fourth")
  // Zero-width non-joiner and joiner, word joiner, byte order mark, soft hyphen, Arabic letter mark, left-to-right mark, three at once.
  for (const cf of ['\u200c', ZWJ, '\u2060', '\ufeff', '\u00ad', '\u061c', '\u200e', '\u200d\u200c\u2060'])
    assert.equal(risk('e' + M + M + cf + M + M + cf + M), refused, 'split by U+' + cf.codePointAt(0)!.toString(16))
  assert.equal(risk('e' + [M, M, M, M].join(ZWJ) + ZWJ), null, 'four marks with joiners are still four')
  assert.equal(risk('e' + M + M + M + M + ' ' + M), null, 'a space is not a format character: the fifth mark is on another base')
})

test('real text passes the mark rule: scripts that stack marks, and emoji joined by zero-width joiners', () => {
  const real: Record<string, string> = {
    French: 'Vérifiez la requête déjà reçue à Noël, s’il vous plaît.',
    'Vietnamese, composed': 'Kiểm tra lỗi tiếng Việt ở đường dẫn này: những, ngoằn ngoèo, quyển.'.normalize('NFC'),
    'Vietnamese, decomposed': 'Kiểm tra lỗi tiếng Việt ở đường dẫn này: những, ngoằn ngoèo, quyển.'.normalize('NFD'),
    Hindi: 'कृपया इस फ़ंक्शन की जाँच करें: क्षत्रिय, स्त्री, ज़िंदगी, हूँ।',
    'Hindi, decomposed': 'कृपया इस फ़ंक्शन की जाँच करें: ज़िंदगी, क़िला, हूँ।'.normalize('NFD'),
    Thai: 'กรุณาตรวจสอบที่นี่ น้ำ ผู้ ก็ ที่ ซึ่ง ปั๊ม',
    'Arabic with vowel marks': 'اَلْعَرَبِيَّةُ مُحَمَّدٌ بِسْمِ ٱللَّهِ ٱلرَّحْمَٰنِ ٱلرَّحِيمِ',
    'Hebrew with cantillation': 'בְּרֵאשִׁ֖ית בָּרָ֣א אֱלֹהִ֑ים אֵ֥ת הַשָּׁמַ֖יִם וְאֵ֥ת הָאָֽרֶץ׃',
    Bengali: 'বাংলা ভাষায় পরীক্ষা করুন: ক্ষ্ম, স্ত্রী, চাঁদ, কৃষ্ণ।',
    Myanmar: 'မြန်မာဘာသာ ကျွန်ုပ်တို့ စစ်ဆေးပါ ကြည့်ရှုခြင်း',
    Khmer: 'ភាសាខ្មែរ ស្ត្រី ព្រះរាជាណាចក្រកម្ពុជា សូមពិនិត្យ',
    Tibetan: 'བོད་སྐད་ བསྒྲུབས་ ཧཱུྃ་ བཀྲ་ཤིས་བདེ་ལེགས།',
    'emoji with joiners': '👨‍👩‍👧‍👦 👩🏽‍💻 ❤️‍🔥 🏳️‍🌈 👁️‍🗨️ 1️⃣ 🇮🇳 👍🏽 🧑🏿‍🤝‍🧑🏻',
  }
  for (const [name, text] of Object.entries(real)) {
    assert.equal(why((s) => (s.bullets[4].text = text)), null, name)
    assert.equal(why((s) => (s.notRead[0] = text)), null, `${name}, as a path`)
  }
  assert.ok(real['Vietnamese, decomposed'] !== real['Vietnamese, composed'] && /\p{M}{2}/u.test(real['Vietnamese, decomposed']!), 'the decomposed text does stack marks')
  assert.ok(/\p{M}\u200d/u.test(real['emoji with joiners']!), 'the emoji do put a joiner after a mark')
  // The known cost: a rare seven-mark Sanskrit transliteration stack in Tibetan is refused. The summary is then shown with the warning line.
  assert.equal(why((s) => (s.bullets[4].text = 'ཧྐྵླྺྼཱྀ')), 'bullets[4].text has more than 4 combining marks in a row')
})

test('a reason never repeats a key or a value from the summary', () => {
  const MARK = 'Zz\u0301\u0301\u0301\u0301\u0301' // stands for anything an agent wrote
  const reasons = [
    why((s) => (s[MARK] = 1)),
    why((s) => (s.bullets[2][MARK] = MARK)),
    why((s) => (s.bullets[4].where[MARK] = MARK)),
    why((s) => (s.headSha = MARK.repeat(20))),
    why((s) => (s.agent = MARK)),
    why((s) => (s.recommendation = MARK)),
    why((s) => (s.moreRisks = MARK)),
    why((s) => (s.notRead = [MARK])),
    why((s) => (s.notRead = MARK)),
    why((s) => (s.bullets[0].topic = MARK)),
    why((s) => (s.bullets[0].text = MARK)),
    why((s) => (s.bullets[4].where.path = MARK)),
    why((s) => (s.bullets[4].where.line = MARK)),
    why((s) => (s.bullets = [MARK])),
    why((s) => (s.bullets = { [MARK]: MARK })),
    summaryProblem(MARK),
    summaryProblem({ [MARK]: MARK }),
    summaryProblem([MARK]),
  ]
  for (const [i, reason] of reasons.entries()) assert.match(reason ?? '', /^[a-zA-Z0-9 .,:_[\]]{1,120}$/, `reason ${i}: ${JSON.stringify(reason)}`)
})

test('the reason names the field, in words an agent can act on', () => {
  assert.equal(summaryProblem('x'), 'the summary is not an object')
  assert.equal(summaryProblem([]), 'the summary is not an object')
  assert.equal(why((s) => delete s.notRead), 'notRead is missing')
  assert.equal(why((s) => (s.notRead = [5])), 'notRead[0] is not a string')
  assert.equal(why((s) => (s.risks = [])), 'the summary has an unknown field')
  assert.equal(why((s) => (s.recommendation = 'Approve')), 'recommendation is not one of: approve, request_changes, comment')
  assert.equal(why((s) => (s.bullets[4].topic = 'Risk')), 'bullets[4].topic is not one of: product, recent, change, size, risk, check')
  assert.equal(why((s) => (s.bullets[4].topic = '__proto__')), 'bullets[4].topic is not one of: product, recent, change, size, risk, check')
  assert.equal(why((s) => (s.bullets[4].text = ['SQL injection'])), 'bullets[4].text is not a string')
  assert.equal(why((s) => (s.bullets[1] = null)), 'bullets[1] is not an object')
  assert.equal(why((s) => (s.bullets[4].where.line = 0)), 'bullets[4].where.line is not a line number')
  assert.equal(why((s) => (s.bullets[4].where.side = 'new')), 'bullets[4].where has an unknown field')
  assert.equal(why((s) => (s.bullets[6].where = { path: 'a.ts', line: 1 })), 'bullets[6].where is only for a risk')
  assert.equal(why((s) => (s.bullets = 'x')), 'bullets is not a list')
  assert.equal(why((s) => (s.bullets[2].extra = 1)), 'bullets[2] has an unknown field')
  assert.equal(summaryProblem(JSON.parse('{"__proto__":{"headSha":"a"}}')), 'the summary has an unknown field')
})
