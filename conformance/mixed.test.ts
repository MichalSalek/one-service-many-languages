// Two implementations as two instances of one service: same consumer group, same database, same
// topics. This is what a gradual rewrite looks like in production, and the strictest test of
// "the same behaviour": every assumption one side makes about the other is exercised.
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { until } from '../src/docker.ts'
import { implementation } from '../src/implementations.ts'
import { type Envelope, line, partitionOf, placed, Platform } from '../src/platform.ts'
import { type Service, Stack } from '../src/stack.ts'

const [first, second] = (process.env.IMPLEMENTATIONS ?? 'typescript,go').split(',').map(implementation)
if (!first || !second) throw new Error('IMPLEMENTATIONS must name two implementations')

const stack = new Stack()
let platform: Platform
let one: Service
let other: Service

const handled = (service: Service) => service.metric('eop_messages_total{outcome="ok"}')
const stockOf = async (sku: string): Promise<number> =>
  (await stack.db.query('SELECT available FROM stock WHERE sku = $1', [sku])).rows[0].available
const setStock = (sku: string, available: number) =>
  stack.db.query('INSERT INTO stock VALUES ($1, $2)', [sku, available])

function decisions(orders: Envelope[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const order of orders) {
    const answers = platform.answersTo(order.key)
    assert.equal(new Set(answers.map((a) => a.headers['event-id'])).size, 1, 'one decision per order')
    for (const { partition } of answers) assert.equal(partition, partitionOf(order.key), 'one partition per order')
    const type = answers[0]!.headers['event-type']!
    counts[type] = (counts[type] ?? 0) + 1
  }
  return counts
}

before(async () => {
  await stack.start()
  await stack.migrate(first)
  one = await stack.service(first)
  await one.ready()
  other = await stack.service(second)
  await other.ready()
  platform = new Platform(stack.brokers)
  await platform.connect()
})

after(async () => {
  await platform?.disconnect()
  await stack.stop()
})

describe(`${first.title} and ${second.title} as one service`, () => {
  it('6.1 share the partitions and sell exactly the stock', async (t) => {
    await setStock('shared', 300)
    const before = [await handled(one), await handled(other)]
    const orders = Array.from({ length: 600 }, () => placed(line('shared')))
    await platform.send(...orders)
    await platform.answered(orders)
    const shares = [(await handled(one)) - before[0]!, (await handled(other)) - before[1]!]
    assert.ok(
      shares.every((n) => n > 100),
      `messages handled by each: ${shares.join(' and ')}`,
    )
    t.diagnostic(`handled by ${first.title}: ${shares[0]}, by ${second.title}: ${shares[1]}`)
    assert.deepEqual(decisions(orders), { 'InventoryReserved@1': 300, 'InventoryRejected@1': 300 })
    assert.equal(await stockOf('shared'), 0)
  })

  it('6.2 never wait for each other in a circle', async () => {
    // Sorted by a locale, a_b comes before a-b; sorted by bytes, after it. The second pair is in one
    // order as UTF-8 and in the other as the UTF-16 of a JavaScript string. Two sides that disagree
    // about the order would lock the rows crosswise.
    const pairs = [
      ['a_b', 'a-b'],
      ['\uff01', '\u{1f600}'],
    ] as const
    for (const sku of pairs.flat()) await setStock(sku, 1000)
    const orders = Array.from({ length: 800 }, (_, n) => {
      const [one, other] = pairs[n % 4 < 2 ? 0 : 1]
      return n % 2 ? placed(line(one), line(other)) : placed(line(other), line(one))
    })
    await platform.send(...orders)
    await platform.answered(orders)
    assert.deepEqual(decisions(orders), { 'InventoryReserved@1': 800 })
    const { rows } = await stack.db.query(
      'SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()',
    )
    assert.equal(rows[0].deadlocks, 0)
  })

  it('6.3 replace each other under traffic', async () => {
    await setStock('rolling', 5000)
    const orders: Envelope[] = []
    let sending = true
    const traffic = (async () => {
      while (sending) {
        const batch = Array.from({ length: 10 }, () => placed(line('rolling')))
        await platform.send(...batch)
        orders.push(...batch)
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    })()
    assert.equal(await one.stop(), 0)
    one = await stack.service(second)
    await one.ready()
    assert.equal(await other.stop(), 0)
    other = await stack.service(first)
    await other.ready()
    sending = false
    await traffic
    await platform.answered(orders)
    assert.deepEqual(decisions(orders), { 'InventoryReserved@1': orders.length })
    assert.equal(await stockOf('rolling'), 5000 - orders.length)
    assert.equal(platform.dead.length, 0)
    await until('an empty outbox', async () => {
      const { rows } = await stack.db.query('SELECT count(*)::int AS n FROM outbox_event WHERE published_at IS NULL')
      return rows[0].n === 0 ? true : undefined
    })
  })
})
