// Turns results/<date>-<time>.json into the table and the chart of the READMEs, so no number is typed by hand.
//
//   npm run report                       the newest file
//   npm run report -- results/x.json     a given one
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { implementations } from './implementations.ts'

interface Results {
  date: string
  machine: { cpu: string; threads: number; memoryGB: number; kernel: string }
  implementations: Record<string, { commit: string; layersMB: number }>
  runs: { scenario: string; implementation: string; run: number; result: Record<string, number> }[]
}

const root = new URL('../', import.meta.url)
const newest = readdirSync(new URL('results/', root))
  .filter((f) => /^\d{4}-\d\d-\d\d-\d{4}\.json$/.test(f))
  .sort()
  .at(-1)
const path = process.argv[2] ?? `results/${newest}`
const results = JSON.parse(readFileSync(new URL(path, root), 'utf8')) as Results

// The file grows while a measurement runs. Half of one must not reach the READMEs.
const RUNS = Math.max(...results.runs.map((r) => r.run))
for (const scenario of ['steady', 'drain', 'drain-quarter', 'http', 'start'])
  for (const { id } of implementations) {
    const n = results.runs.filter((r) => r.scenario === scenario && r.implementation === id).length
    if (n !== RUNS) throw new Error(`${path} has ${n} of ${RUNS} runs of ${scenario} for ${id}`)
  }

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

function measured(implementation: string, scenario: string, key: string, from = results) {
  const values = from.runs
    .filter((r) => r.implementation === implementation && r.scenario === scenario)
    .map((r) => r.result[key]!)
  return { median: median(values), low: Math.min(...values), high: Math.max(...values) }
}

type Language = 'en' | 'pl'
const polish = JSON.parse(readFileSync(new URL('labels.pl.json', import.meta.url), 'utf8')) as Record<string, string>

/** The text itself in English, its translation in Polish; {names} are filled in. */
function say(language: Language, text: string, values: Record<string, string | number> = {}): string {
  const translated = language === 'en' ? text : polish[text]
  if (!translated) throw new Error(`labels.pl.json has no "${text}"`)
  return translated.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]))
}
const number = (language: Language, value: number, digits: number) =>
  language === 'en' ? value.toFixed(digits) : value.toFixed(digits).replace('.', ',')
const link = (file: string) => `[${file}](${file})`

interface Row {
  label: string
  scenario?: string
  key?: string
  digits: number
  unit: string
  higherIsBetter?: boolean
}

const rows: Row[] = [
  {
    label: 'Orders a second, 1 CPU',
    scenario: 'drain',
    key: 'perSecond',
    digits: 0,
    unit: '',
    higherIsBetter: true,
  },
  {
    label: 'Orders a second, a quarter of a CPU',
    scenario: 'drain-quarter',
    key: 'perSecond',
    digits: 0,
    unit: '',
    higherIsBetter: true,
  },
  {
    label: 'CPU time per order at full load',
    scenario: 'drain',
    key: 'cpuMsPerOrder',
    digits: 2,
    unit: ' ms',
  },
  {
    label: 'Time to answer an order at 200 orders/s, median',
    scenario: 'steady',
    key: 'p50Ms',
    digits: 0,
    unit: ' ms',
  },
  {
    label: 'Time to answer an order at 200 orders/s, 99th percentile',
    scenario: 'steady',
    key: 'p99Ms',
    digits: 0,
    unit: ' ms',
  },
  {
    label: 'CPU time per order at 200 orders/s',
    scenario: 'steady',
    key: 'cpuMsPerRequest',
    digits: 2,
    unit: ' ms',
  },
  {
    label: 'Time to answer GET /stock at 1000 requests/s, median',
    scenario: 'http',
    key: 'p50Ms',
    digits: 1,
    unit: ' ms',
  },
  {
    label: 'Time to answer GET /stock at 1000 requests/s, 99th percentile',
    scenario: 'http',
    key: 'p99Ms',
    digits: 1,
    unit: ' ms',
  },
  {
    label: 'CPU time per GET',
    scenario: 'http',
    key: 'cpuMsPerRequest',
    digits: 2,
    unit: ' ms',
  },
  {
    label: 'Peak memory under load',
    scenario: 'drain',
    key: 'peakMemoryMB',
    digits: 0,
    unit: ' MiB',
  },
  {
    label: 'Memory when idle',
    scenario: 'start',
    key: 'idleMemoryMB',
    digits: 0,
    unit: ' MiB',
  },
  {
    label: 'Time from docker start to the first answer',
    scenario: 'start',
    key: 'answersAfterMs',
    digits: 0,
    unit: ' ms',
  },
  { label: 'Image size', digits: 0, unit: ' MB' },
]

function table(language: Language): string {
  const cell = (id: string, row: Row) => {
    if (!row.scenario) return `${number(language, results.implementations[id]!.layersMB, row.digits)}${row.unit}`
    const m = measured(id, row.scenario, row.key!)
    const [middle, low, high] = [m.median, m.low, m.high].map((n) => number(language, n, row.digits))
    return `**${middle}${row.unit}** (${low}-${high})`
  }
  return [
    `| | ${implementations.map((i) => i.title).join(' | ')} |`,
    `| --- | ${implementations.map(() => '---:').join(' | ')} |`,
    ...rows.map(
      (row) => `| ${say(language, row.label)} | ${implementations.map((i) => cell(i.id, row)).join(' | ')} |`,
    ),
  ].join('\n')
}

// Bars that show each implementation as a share of the largest value in the row.
function chart(language: Language): string {
  const shown = rows.filter(
    (r) => ['perSecond', 'cpuMsPerOrder', 'peakMemoryMB'].includes(r.key ?? '') && r.scenario === 'drain',
  )
  const colours = ['#8B62E8', '#0E9F8E', '#E07A1F', '#3B82D6']
  const width = 760
  const bar = 18
  const step = bar + 4
  const value = (id: string, row: Row) => measured(id, row.scenario!, row.key!).median
  let y = 16
  const parts: string[] = []
  for (const row of shown) {
    const most = Math.max(...implementations.map((i) => value(i.id, row)))
    parts.push(
      `<text x="0" y="${y}"><tspan class="label">${say(language, row.label)}</tspan><tspan dx="10" class="hint">${say(language, row.higherIsBetter ? 'more is better' : 'less is better')}</tspan></text>`,
    )
    y += 10
    for (const [n, i] of implementations.entries()) {
      const v = value(i.id, row)
      const length = Math.max(2, (v / most) * (width - 170))
      parts.push(
        `<rect x="0" y="${y}" width="${length.toFixed(1)}" height="${bar}" rx="3" fill="${colours[n]}"/>`,
        `<text x="${(length + 8).toFixed(1)}" y="${y + 14}">${i.title}, ${number(language, v, row.digits)}${row.unit}</text>`,
      )
      y += step
    }
    y += 26
  }
  const height = y - 30
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" role="img">
<style>text{font:14px system-ui,sans-serif;fill:#1f2328}.label{font-weight:600}.hint{font-size:13px;opacity:.75}@media(prefers-color-scheme:dark){text{fill:#e6edf3}}</style>
${parts.join('\n')}
</svg>
`
}

// The runs before and after the relay stopped waiting for its next poll.
const BEFORE = 'results/2026-12-23-1433.json'
const before = JSON.parse(readFileSync(new URL(BEFORE, root), 'utf8')) as Results

function relayTable(language: Language): string {
  const wanted = rows.filter((r) => r.scenario === 'steady')
  const header = [say(language, 'before'), say(language, 'after')]
  const columns = implementations.filter((i) => before.runs.some((r) => r.implementation === i.id))
  const cell = (from: Results, id: string, row: Row) => {
    const { median } = measured(id, row.scenario!, row.key!, from)
    return `${number(language, median, row.digits)}${row.unit}`
  }
  return [
    `| | ${columns.flatMap((i) => header.map((h) => `${i.title}, ${h}`)).join(' | ')} |`,
    `| --- | ${columns.flatMap(() => ['---:', '---:']).join(' | ')} |`,
    ...wanted.map(
      (row) =>
        `| ${say(language, row.label)} | ${columns.flatMap((i) => [cell(before, i.id, row), cell(results, i.id, row)]).join(' | ')} |`,
    ),
  ].join('\n')
}

/** Puts text between two markers of a README. */
function fill(text: string, name: string, content: string): string {
  const [start, end] = [`<!-- ${name} -->`, `<!-- /${name} -->`]
  const [from, to] = [text.indexOf(start), text.indexOf(end)]
  if (from < 0 || to < from) throw new Error(`no ${start} block`)
  return `${text.slice(0, from + start.length)}\n\n${content}\n\n${text.slice(to)}`
}

for (const [file, language] of [
  ['README.md', 'en'],
  ['README.pl.md', 'pl'],
] as const) {
  const url = new URL(file, root)
  const chartFile = `results/chart.${language}.svg`
  const source = say(
    language,
    'Median of {runs} runs, in brackets the lowest and the highest. {cpu}, {date}, raw data in {file}.',
    {
      runs: RUNS,
      cpu: results.machine.cpu,
      date: results.date.slice(0, 10),
      file: link(path),
    },
  )
  const relaySource = say(language, 'Medians, raw data in {before} and {file}.', {
    before: link(BEFORE),
    file: link(path),
  })
  let text = readFileSync(url, 'utf8')
  text = fill(
    text,
    'results',
    `![${say(language, 'Throughput, CPU time and memory')}](${chartFile})\n\n${table(language)}\n\n${source}`,
  )
  text = fill(
    text,
    'relay',
    path === BEFORE
      ? say(language, 'The measurement after this change is still to come.')
      : `${say(language, 'At 200 orders a second, before and after it:')}\n\n${relayTable(language)}\n\n${relaySource}`,
  )
  writeFileSync(url, text)
  writeFileSync(new URL(chartFile, root), chart(language))
}
console.log(table('en'))
