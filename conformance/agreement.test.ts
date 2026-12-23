// The lists in service.test.ts hold the messages somebody thought of. This test makes up its own:
// it damages valid messages at random, gives the same ones to two implementations and compares what
// each of them accepts. A message that one side handles and the other gives up on would split the
// system in two. SEED repeats a run, MESSAGES makes it longer.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, it } from 'node:test'
import { until } from '../src/docker.ts'
import { implementation } from '../src/implementations.ts'
import { Platform } from '../src/platform.ts'
import { type Service, Stack } from '../src/stack.ts'

const pair = (process.env.IMPLEMENTATIONS ?? 'typescript,go').split(',').map(implementation)
const SEED = Number(process.env.SEED ?? 20_261_223)
const MESSAGES = Number(process.env.MESSAGES ?? 4_000)

let state = SEED
/** A small generator with a seed (mulberry32), so a difference can be found again. */
function random(below: number): number {
  state = (state + 0x6d2b79f5) | 0
  let t = Math.imul(state ^ (state >>> 15), 1 | state)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * below)
}
const pick = <T>(from: readonly T[]): T => from[random(from.length)]!

/** JSON text that JSON.stringify would not write, such as 1.0. */
class Raw {
  readonly text: string
  constructor(text: string) {
    this.text = text
  }
}
type Json = null | boolean | number | string | Raw | Json[] | { [name: string]: Json }

function write(value: Json): string {
  if (value instanceof Raw) return value.text
  if (Array.isArray(value)) return `[${value.map(write).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .map(([name, member]) => `${JSON.stringify(name)}:${write(member)}`)
      .join(',')}}`
  return JSON.stringify(value)
}

// With ids of their own, since an order id may be used once.
const values = (uuid = randomUUID().replace(/-[89ab]/g, '-8')): Json[] => [
  ...[null, true, false, '', ' ', 'x', '1', [], {}, [null], 'x'.repeat(64), 'x'.repeat(65), '\u{1F4A1}'.repeat(64)],
  ...['\u{1F4A1}'.repeat(65), 'payment_failed', 'payment_timeout', 'PAYMENT_FAILED', 'OrderPlaced', 'OrderConfirmed'],
  ...[0, 1, 2, 10, 11, -1, 1.5, 9007199254740991, 1000000].map((n) => n),
  ...[
    '1.0',
    '1e0',
    '10E-1',
    '0.1e1',
    '-0',
    '-0.0',
    '1e400',
    '9007199254740992',
    '9007199254740993',
    '1.00000000000000000001',
  ].map((text) => new Raw(text)),
  ...[uuid, uuid.toUpperCase(), `{${uuid}}`, `urn:uuid:${uuid}`, uuid.replaceAll('-', ''), `${uuid} `],
  ...[uuid.replace('-4', '-0'), uuid.replace('-4', '-7'), uuid.replace('-4', '-9'), uuid.replace('-8', '-c')],
  ...[
    '00000000-0000-0000-0000-000000000000',
    'ffffffff-ffff-ffff-ffff-ffffffffffff',
    'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF',
  ],
  ...['2026-12-23T10:00:00Z', '2026-12-23T10:00:00.1Z', '2026-12-23T10:00:00.123456789012Z', '2026-12-23T10:00Z'],
  ...['2026-12-23T9:00:00Z', '2026-12-23T10:00:00,5Z', '2026-12-23T10:00:00.Z', '2026-12-23T10:00:00', '2026-12-23'],
  ...[
    '2026-12-23T24:00:00Z',
    '2026-12-23T10:60:00Z',
    '2026-12-23T10:00:60Z',
    '2026-12-23t10:00:00z',
    '2026-13-01T10:00:00Z',
  ],
  ...[
    '2024-02-29T10:00:00Z',
    '2026-02-29T10:00:00Z',
    '2026-04-31T10:00:00Z',
    '0000-01-01T00:00:00Z',
    '2026-12-23 10:00:00Z',
  ],
  ...['2026-12-23T10:00:00+00:00', '2026-12-23T10:00:00-00:00', '12026-12-23T10:00:00Z', '1900-02-29T10:00:00Z'],
]
// Text that is not Unicode, only where nobody reads it: what a database makes of it is its own affair.
const unread = (): Json[] => [...values(), new Raw('"\\ud800"'), new Raw('"\\udc00x"'), new Raw('1E+2')]
const NAMES = [
  'orderId',
  'customerId',
  'items',
  'totalCents',
  'reason',
  'sku',
  'quantity',
  'paymentId',
  'colour',
  'type',
]

function valid(): { [name: string]: Json } {
  const orderId = randomUUID()
  const [type, payload] = pick<() => [string, { [name: string]: Json }]>([
    () => {
      const items = Array.from({ length: 1 + random(3) }, () => ({ sku: 'agreed', quantity: 1, unitPriceCents: 1000 }))
      return ['OrderPlaced', { orderId, customerId: 'customer-1', items, totalCents: items.length * 1000 }]
    },
    () => ['OrderConfirmed', { orderId }],
    () => ['OrderCancelled', { orderId, reason: 'payment_failed' }],
  ])()
  const occurredAt = '2026-12-23T10:00:00.000Z'
  return { id: randomUUID(), type, version: 1, key: orderId, source: 'orders', occurredAt, payload }
}

type Holder = { [name: string]: Json }
/** Every object of a message that has a field, the message itself included. */
function objects(value: Json): Holder[] {
  if (value === null || typeof value !== 'object' || value instanceof Raw) return []
  const own = Array.isArray(value) || Object.keys(value).length === 0 ? [] : [value]
  return [...own, ...Object.values(value).flatMap(objects)]
}

const DAMAGES: ((message: Holder) => string | void)[] = [
  // The first ones come up more often, since they reach the most rules.
  ...Array<(m: Holder) => void>(6).fill((message) => {
    const holder = pick(objects(message))
    const name = pick(Object.keys(holder).concat('version'))
    if (name in holder) holder[name] = pick(values())
  }),
  ...Array<(m: Holder) => void>(2).fill((message) => {
    const holder = pick(objects(message))
    const name = pick(NAMES)
    if (!(name in holder)) holder[name] = pick(unread())
  }),
  (message) => {
    const holder = pick(objects(message))
    delete holder[pick(Object.keys(holder))]
  },
  (message) => {
    const holder = pick(objects(message))
    const name = pick(Object.keys(holder))
    const respelled = pick([
      name.toUpperCase(),
      name.toLowerCase(),
      `${name[0]!.toUpperCase()}${name.slice(1)}`,
      `${name} `,
    ])
    if (respelled in holder) return
    holder[respelled] = holder[name]!
    delete holder[name]
  },
  (message) => {
    message.traceparent = pick(unread())
  },
  (message) => {
    const items = (message.payload as Holder | null | undefined)?.items
    if (Array.isArray(items) && items.length > 0) while (items.length < pick([20, 21])) items.push(items[0]!)
  },
  (message) => write(message).replace(/"(\w+)":/, (name) => `${name}${write(pick(values()))},${name}`),
  (message) =>
    `${pick(['', ' ', '\n\t\r', '\u{FEFF}', '\u{A0}', ','])}${write(message)}${pick(['', ' ', '\n', ',', '}', ' x', '\0'])}`,
  (message) => write(message).slice(0, -1 - random(20)),
  (message) => write(message).replaceAll('"', "'"),
  (message) => write(message).replace('}', ',}'),
]

function damaged(): string {
  const message = valid()
  for (let n = random(3); n > 0; n--) {
    const text = pick(DAMAGES)(message)
    if (typeof text === 'string') return text
    if (Object.keys(message).length === 0) break
  }
  return write(message)
}

const stacks = pair.map(() => new Stack())
let services: Service[]
let platforms: Platform[]

before(async () => {
  services = await Promise.all(
    stacks.map(async (stack, n) => {
      await stack.start()
      await stack.migrate(pair[n]!)
      await stack.db.query("INSERT INTO stock VALUES ('agreed', 1000000)")
      const service = await stack.service(pair[n]!)
      await service.ready()
      return service
    }),
  )
  platforms = stacks.map((stack) => new Platform(stack.brokers))
  await Promise.all(platforms.map((platform) => platform.connect()))
})

after(async () => {
  await Promise.all((platforms ?? []).map((platform) => platform.disconnect()))
  await Promise.all(stacks.map((stack) => stack.stop()))
})

it(`3.5 ${pair.map((i) => i.title).join(' and ')} accept the same of ${MESSAGES} damaged messages`, async (t) => {
  const messages = Array.from({ length: MESSAGES }, () => ({ key: randomUUID(), value: damaged() }))
  const refusedBy = await Promise.all(
    platforms.map(async (platform, n) => {
      for (let i = 0; i < messages.length; i += 500) await platform.sendRaw(...messages.slice(i, i + 500))
      const settled = async () =>
        (await services[n]!.metric('eop_messages_total{outcome="ok"}')) +
        (await services[n]!.metric('eop_messages_total{outcome="dead_letter"}'))
      await until(`${pair[n]!.title} to handle all of them`, async () =>
        (await settled()) === MESSAGES ? true : undefined,
      )
      const refused = await services[n]!.metric('eop_messages_total{outcome="dead_letter"}')
      await until('its dead letters', async () => (platform.dead.length === refused ? true : undefined))
      return new Map(platform.dead.map((d) => [d.key, d.headers['dlq-error']]))
    }),
  )
  const differences = messages.flatMap(({ key, value }) => {
    const [first, second] = refusedBy.map((refused) => refused.get(key))
    if ((first === undefined) === (second === undefined)) return []
    const [by, why] = first === undefined ? [pair[1]!, second] : [pair[0]!, first]
    return [`only ${by.title} refuses ${value}\n    ${String(why).replaceAll('\n', ' ').slice(0, 200)}`]
  })
  t.diagnostic(`seed ${SEED}: ${MESSAGES - refusedBy[0]!.size} accepted, ${refusedBy[0]!.size} refused`)
  assert.equal(differences.length, 0, `${differences.length} differences\n${differences.slice(0, 12).join('\n')}`)
})
