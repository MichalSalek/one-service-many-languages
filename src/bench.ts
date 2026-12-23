// Measures every implementation the same way and writes the raw numbers to results/<date>-<time>.json.
//
//   npm run bench                 five runs of everything, about 45 minutes on an idle machine
//   npm run bench -- --runs 1     a quick look
//   npm run bench -- --force      even when the machine is busy; such numbers are worth little
//
// Each run starts with new containers. The implementations take turns, so a machine that gets
// slower or warmer over time does so for all of them. A run starts only when the machine is idle
// and is thrown away when it is not idle at the end, so this can be left running in the background.
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus, release, totalmem } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { docker, until } from './docker.ts'
import { type Implementation, implementations, serviceImage } from './implementations.ts'
import { KAFKA, POSTGRES, type Service, Stack } from './stack.ts'

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '5' },
    only: { type: 'string' },
    force: { type: 'boolean', default: false },
  },
})
const RUNS = Number(values.runs)
const PRODUCTS = 500

// The service gets one core of its own (two hardware threads) and at most the CPU time a scenario
// allows. The database, the broker and the load generator never compete with it.
const SERVICE_CPUS = '0,1'
const POSTGRES_CPUS = '2-7'
const KAFKA_CPUS = '8-11'
const BENCH_CPUS = '12-15'
const MEMORY = '512m'

export type Scenario =
  | { name: string; kind: 'drain'; cpus: number; orders: number }
  | { name: string; kind: 'steady' | 'http'; cpus: number; rate: number; seconds: number }
  | { name: string; kind: 'start'; cpus: number }

interface Run {
  scenario: string
  implementation: string
  run: number
  idleBefore: number
  idleAfter: number
  result: Record<string, number>
}

const scenarios: Scenario[] = [
  { name: 'steady', kind: 'steady', cpus: 1, rate: 200, seconds: 30 },
  { name: 'drain', kind: 'drain', cpus: 1, orders: 10_000 },
  { name: 'drain-quarter', kind: 'drain', cpus: 0.25, orders: 3_000 },
  { name: 'http', kind: 'http', cpus: 1, rate: 1_000, seconds: 20 },
  { name: 'start', kind: 'start', cpus: 1 },
]

const binary = fileURLToPath(new URL('../bench/bench', import.meta.url))
const exec = promisify(execFile)
async function bench(command: string, options: Record<string, string | number>): Promise<Record<string, number>> {
  const args = Object.entries(options).flatMap(([name, value]) => [`-${name}`, String(value)])
  const { stdout } = await exec('taskset', ['--cpu-list', BENCH_CPUS, binary, command, ...args])
  return stdout ? (JSON.parse(stdout) as Record<string, number>) : {}
}

async function withStack<T>(i: Implementation, use: (stack: Stack) => Promise<T>): Promise<T> {
  const stack = new Stack()
  try {
    await stack.start({ postgres: { cpuset: POSTGRES_CPUS }, kafka: { cpuset: KAFKA_CPUS } })
    await stack.migrate(i)
    await stack.db.query(
      `INSERT INTO stock SELECT 'bench-' || lpad(n::text, 4, '0'), 1000000 FROM generate_series(0, $1) n`,
      [PRODUCTS - 1],
    )
    return await use(stack)
  } finally {
    await stack.stop()
  }
}

async function measure(i: Implementation, s: Scenario): Promise<Record<string, number>> {
  const limits = { cpuset: SERVICE_CPUS, cpus: s.cpus, memory: MEMORY }
  return withStack(i, async (stack) => {
    // The first instance creates the topics.
    const first: Service = await stack.service(i, limits)
    await first.ready()
    if (s.kind === 'steady' || s.kind === 'http') {
      const { rate, seconds } = s
      return bench(s.kind, {
        brokers: stack.brokers,
        url: first.url,
        container: first.container,
        products: PRODUCTS,
        rate,
        seconds,
      })
    }
    if (s.kind === 'drain') {
      await first.stop()
      await bench('fill', { brokers: stack.brokers, products: PRODUCTS, orders: s.orders })
      const container = `${stack.name}-inventory-2`
      const result = bench('drain', { brokers: stack.brokers, container, products: PRODUCTS, orders: s.orders })
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      await stack.service(i, limits)
      return result
    }
    // Memory is read once the service has had nothing to do for a while.
    await new Promise((resolve) => setTimeout(resolve, 10_000))
    const idleMemoryMB = await memoryOf(first.container)
    await first.stop()
    const started = performance.now()
    await docker('start', first.container)
    const address = await docker('port', first.container, '3002/tcp')
    const live = async () => ((await fetch(`http://${address}/health/live`)).ok ? true : undefined)
    await until('the health check', live, 60_000, 5)
    return { answersAfterMs: Math.round(performance.now() - started), idleMemoryMB }
  })
}

async function memoryOf(container: string): Promise<number> {
  const text = await docker('stats', '--no-stream', '--format', '{{.MemUsage}}', container)
  const [, value, unit] = /^([\d.]+)(\w+)/.exec(text)!
  return Number(value) * ({ KiB: 1 / 1024, MiB: 1, GiB: 1024 }[unit!] ?? NaN)
}

const QUIET = 0.9
// Another job on the same machine can hold the measurement back by creating this file.
const WAIT = fileURLToPath(new URL('../.wait', import.meta.url))
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The share of all CPU time that nobody used during three seconds. */
async function idleShare(): Promise<number> {
  const read = () => {
    const fields = readFileSync('/proc/stat', 'utf8').split('\n')[0]!.split(/\s+/).slice(1).map(Number)
    return { idle: fields[3]! + fields[4]!, all: fields.reduce((a, b) => a + b, 0) }
  }
  const before = read()
  await pause(3_000)
  const after = read()
  return (after.idle - before.idle) / (after.all - before.all)
}

async function measureUndisturbed(i: Implementation, scenario: Scenario) {
  for (;;) {
    let said = false
    while (!values.force && (existsSync(WAIT) || (await idleShare()) < QUIET)) {
      if (!said) console.log(`${scenario.name} ${i.id}: waiting for an idle machine (--force measures anyway)`)
      said = true
      await pause(5_000)
    }
    const idleBefore = await idleShare()
    const result = await measure(i, scenario)
    const idleAfter = await idleShare()
    if (values.force || (idleBefore >= QUIET && idleAfter >= QUIET)) return { idleBefore, idleAfter, result }
    console.log(`${scenario.name} ${i.id}: disturbed (idle ${idleBefore.toFixed(2)}, ${idleAfter.toFixed(2)}), again`)
  }
}

const chosen = scenarios.filter((s) => !values.only || values.only.split(',').includes(s.name))
execFileSync('go', ['build', '-o', 'bench', '.'], {
  cwd: fileURLToPath(new URL('../bench', import.meta.url)),
  stdio: 'inherit',
})
const images: Record<string, { layersMB: number }> = {}
for (const i of implementations) {
  // The sum of the layers. The size in docker image inspect depends on how Docker stores images.
  const layers = await docker('history', '--human=false', '--format', '{{.Size}}', serviceImage(i))
  images[i.id] = { layersMB: layers.split('\n').reduce((sum, size) => sum + Number(size), 0) / 1e6 }
}

const results = {
  date: new Date().toISOString(),
  machine: {
    cpu: cpus()[0]!.model.trim(),
    threads: cpus().length,
    memoryGB: Math.round(totalmem() / 2 ** 30),
    kernel: release(),
  },
  versions: { postgres: POSTGRES, kafka: KAFKA, docker: await docker('version', '--format', '{{.Server.Version}}') },
  limits: { service: SERVICE_CPUS, postgres: POSTGRES_CPUS, kafka: KAFKA_CPUS, bench: BENCH_CPUS, memory: MEMORY },
  implementations: Object.fromEntries(implementations.map((i) => [i.id, { commit: i.commit, ...images[i.id] }])),
  scenarios: chosen,
  runs: [] as Run[],
}
mkdirSync(new URL('../results/', import.meta.url), { recursive: true })
const file = new URL(`../results/${results.date.slice(0, 16).replace('T', '-').replace(':', '')}.json`, import.meta.url)
for (const scenario of chosen) {
  for (let run = 1; run <= RUNS; run++) {
    // Every other round starts with the other one, so neither always runs right after the other.
    const order = run % 2 ? implementations : implementations.toReversed()
    for (const i of order) {
      const done = await measureUndisturbed(i, scenario)
      results.runs.push({ scenario: scenario.name, implementation: i.id, run, ...done })
      console.log(`${run}/${RUNS} ${scenario.name.padEnd(14)} ${i.id.padEnd(11)} ${JSON.stringify(done.result)}`)
      writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`)
    }
  }
}
