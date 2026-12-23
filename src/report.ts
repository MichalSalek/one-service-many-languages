// Turns results/<date>-<time>.json into the table and the chart of the READMEs, so no number is typed by hand.
//
//   npm run report                       the newest file
//   npm run report -- results/x.json     a given one
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { implementations } from './implementations.ts'

interface Results {
  date: string
  machine: { cpu: string; threads: number; memoryGB: number; kernel: string }
  implementations: Record<string, { commit: string; imageMB: number }>
  runs: { scenario: string; implementation: string; result: Record<string, number> }[]
}

const root = new URL('../', import.meta.url)
const newest = readdirSync(new URL('results/', root))
  .filter((f) => /^\d{4}-\d\d-\d\d-\d{4}\.json$/.test(f))
  .sort()
  .at(-1)
const path = process.argv[2] ?? `results/${newest}`
const results = JSON.parse(readFileSync(new URL(path, root), 'utf8')) as Results

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

function measured(implementation: string, scenario: string, key: string) {
  const values = results.runs
    .filter((r) => r.implementation === implementation && r.scenario === scenario)
    .map((r) => r.result[key]!)
  return { median: median(values), low: Math.min(...values), high: Math.max(...values) }
}

type Text = Record<'en' | 'pl', string>
interface Row {
  label: Text
  scenario?: string
  key?: string
  digits: number
  unit: string
  higherIsBetter?: boolean
}

const rows: Row[] = [
  {
    label: { en: 'Orders a second, 1 CPU', pl: 'Zamówienia na sekundę, 1 procesor' },
    scenario: 'drain',
    key: 'perSecond',
    digits: 0,
    unit: '',
    higherIsBetter: true,
  },
  {
    label: { en: 'Orders a second, a quarter of a CPU', pl: 'Zamówienia na sekundę, ćwierć procesora' },
    scenario: 'drain-quarter',
    key: 'perSecond',
    digits: 0,
    unit: '',
    higherIsBetter: true,
  },
  {
    label: { en: 'CPU time for one order', pl: 'Czas procesora na jedno zamówienie' },
    scenario: 'drain',
    key: 'cpuMsPerOrder',
    digits: 2,
    unit: ' ms',
  },
  {
    label: { en: 'Answer to an order at 200/s, median', pl: 'Odpowiedź na zamówienie przy 200/s, mediana' },
    scenario: 'steady',
    key: 'p50Ms',
    digits: 0,
    unit: ' ms',
  },
  {
    label: {
      en: 'Answer to an order at 200/s, 99th percentile',
      pl: 'Odpowiedź na zamówienie przy 200/s, 99. percentyl',
    },
    scenario: 'steady',
    key: 'p99Ms',
    digits: 0,
    unit: ' ms',
  },
  {
    label: { en: 'GET /stock at 1000/s, median', pl: 'GET /stock przy 1000/s, mediana' },
    scenario: 'http',
    key: 'p50Ms',
    digits: 1,
    unit: ' ms',
  },
  {
    label: { en: 'GET /stock at 1000/s, 99th percentile', pl: 'GET /stock przy 1000/s, 99. percentyl' },
    scenario: 'http',
    key: 'p99Ms',
    digits: 1,
    unit: ' ms',
  },
  {
    label: { en: 'CPU time for one GET', pl: 'Czas procesora na jedno GET' },
    scenario: 'http',
    key: 'cpuMsPerRequest',
    digits: 2,
    unit: ' ms',
  },
  {
    label: { en: 'Peak memory under load', pl: 'Najwięcej pamięci pod obciążeniem' },
    scenario: 'drain',
    key: 'peakMemoryMB',
    digits: 0,
    unit: ' MB',
  },
  {
    label: { en: 'Memory when idle', pl: 'Pamięć w spoczynku' },
    scenario: 'start',
    key: 'idleMemoryMB',
    digits: 0,
    unit: ' MB',
  },
  {
    label: { en: 'From start to the first answer', pl: 'Od startu do pierwszej odpowiedzi' },
    scenario: 'start',
    key: 'answersAfterMs',
    digits: 0,
    unit: ' ms',
  },
  { label: { en: 'Image size', pl: 'Rozmiar obrazu' }, digits: 0, unit: ' MB' },
]

function table(language: 'en' | 'pl'): string {
  const number = (n: number, digits: number) => {
    const text = n.toFixed(digits)
    return language === 'pl' ? text.replace('.', ',') : text
  }
  const cell = (id: string, row: Row) => {
    if (!row.scenario) return `${number(results.implementations[id]!.imageMB, row.digits)}${row.unit}`
    const m = measured(id, row.scenario, row.key!)
    return `**${number(m.median, row.digits)}${row.unit}** (${number(m.low, row.digits)}-${number(m.high, row.digits)})`
  }
  return [
    `| | ${implementations.map((i) => i.title).join(' | ')} |`,
    `| --- | ${implementations.map(() => '---:').join(' | ')} |`,
    ...rows.map((row) => `| ${row.label[language]} | ${implementations.map((i) => cell(i.id, row)).join(' | ')} |`),
  ].join('\n')
}

// Bars that show each implementation as a share of the largest value in the row.
function chart(language: 'en' | 'pl'): string {
  const shown = rows.filter(
    (r) => ['perSecond', 'cpuMsPerOrder', 'peakMemoryMB'].includes(r.key ?? '') && r.scenario === 'drain',
  )
  const colours = ['#6D3FD1', '#0E9F8E', '#E07A1F', '#256CC0']
  const width = 760
  const left = 250
  const bar = 18
  const gap = 34
  const height = shown.length * (implementations.length * (bar + 4) + gap) + 10
  const value = (id: string, row: Row) => measured(id, row.scenario!, row.key!).median
  let y = 10
  const parts: string[] = []
  for (const row of shown) {
    const most = Math.max(...implementations.map((i) => value(i.id, row)))
    parts.push(`<text x="0" y="${y + 14}" class="label">${row.label[language]}</text>`)
    for (const [n, i] of implementations.entries()) {
      const v = value(i.id, row)
      const length = Math.max(2, (v / most) * (width - left - 150))
      parts.push(
        `<rect x="${left}" y="${y}" width="${length.toFixed(1)}" height="${bar}" rx="3" fill="${colours[n]}"/>`,
        `<text x="${left + length + 8}" y="${y + 14}" class="value">${i.title}, ${language === 'pl' ? v.toFixed(row.digits).replace('.', ',') : v.toFixed(row.digits)}${row.unit}</text>`,
      )
      y += bar + 4
    }
    y += gap - 12
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" role="img">
<style>text{font:14px system-ui,sans-serif;fill:#1f2328}.label{font-weight:600}@media(prefers-color-scheme:dark){text{fill:#e6edf3}}</style>
${parts.join('\n')}
</svg>
`
}

const source = {
  en: `Median of ${results.runs.filter((r) => r.scenario === 'drain').length / implementations.length} runs, in brackets the lowest and the highest. ${results.machine.cpu}, ${results.date.slice(0, 10)}, raw data in [${path}](${path}).`,
  pl: `Mediana z ${results.runs.filter((r) => r.scenario === 'drain').length / implementations.length} przebiegów, w nawiasie najniższy i najwyższy wynik. ${results.machine.cpu}, ${results.date.slice(0, 10)}, surowe dane w [${path}](${path}).`,
}
for (const [file, language] of [
  ['README.md', 'en'],
  ['README.pl.md', 'pl'],
] as const) {
  const url = new URL(file, root)
  const text = readFileSync(url, 'utf8')
  const [before, rest] = text.split('<!-- results -->\n')
  const [, after] = (rest ?? '').split('<!-- /results -->')
  if (after === undefined) throw new Error(`${file} has no <!-- results --> block`)
  const alt = language === 'en' ? 'Throughput, CPU time and memory' : 'Przepustowość, czas procesora i pamięć'
  writeFileSync(
    url,
    `${before}<!-- results -->\n\n![${alt}](results/chart.${language}.svg)\n\n${table(language)}\n\n${source[language]}\n\n<!-- /results -->${after}`,
  )
  writeFileSync(new URL(`results/chart.${language}.svg`, root), chart(language))
}
console.log(table('en'))
