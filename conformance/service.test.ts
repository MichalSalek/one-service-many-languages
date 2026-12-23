// What a service has to do to be the inventory of the platform, seen from the outside. The numbers
// refer to spec/behaviour.md. IMPLEMENTATION names an entry of implementations.json.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { until } from '../src/docker.ts'
import { implementation } from '../src/implementations.ts'
import { type Envelope, event, line, PARTITIONS, partitionOf, placed, Platform } from '../src/platform.ts'
import { describeSchema } from '../src/schema.ts'
import { type Service, Stack } from '../src/stack.ts'

const subject = implementation(process.env.IMPLEMENTATION ?? 'go')
const stack = new Stack()
let service: Service
let platform: Platform

const setStock = async (sku: string, available: number) => {
  await stack.db.query(
    'INSERT INTO stock VALUES ($1, $2) ON CONFLICT (sku) DO UPDATE SET available = EXCLUDED.available',
    [sku, available],
  )
}
const stockOf = async (sku: string): Promise<number> =>
  (await stack.db.query('SELECT available FROM stock WHERE sku = $1', [sku])).rows[0].available
const statusOf = async (order: Envelope): Promise<string | undefined> =>
  (await stack.db.query('SELECT status::text FROM reservation WHERE order_id = $1', [order.key])).rows[0]?.status
const reaches = (order: Envelope, status: string) =>
  until(`order to be ${status}`, async () => ((await statusOf(order)) === status ? true : undefined))
const count = (orders: Envelope[], type: string) =>
  orders.filter((o) => platform.answersTo(o.key).some((a) => a.headers['event-type'] === type)).length

before(async () => {
  await stack.start()
  await stack.migrate(subject)
  service = await stack.service(subject)
  await service.ready()
  platform = new Platform(stack.brokers)
  await platform.connect()
})

after(async () => {
  await platform?.disconnect()
  await stack.stop()
})

describe('schema', () => {
  it('1.1 is the schema of the platform', async () => {
    const expected = JSON.parse(readFileSync(new URL('../spec/schema.json', import.meta.url), 'utf8'))
    assert.deepEqual(await describeSchema(stack.db), expected)
  })
})

describe('HTTP', () => {
  const call = async (method: string, path: string, body?: string, type = 'application/json') => {
    const response = await fetch(service.url + path, { method, body, headers: body ? { 'content-type': type } : {} })
    const text = await response.text()
    return {
      status: response.status,
      type: response.headers.get('content-type') ?? '',
      body: text ? JSON.parse(text) : undefined,
    }
  }
  const refused = async (status: number, ...args: Parameters<typeof call>) => {
    const answer = await call(...args)
    assert.equal(answer.status, status, `${args[0]} ${args[1].slice(0, 40)}`)
    assert.equal(answer.body.statusCode, status)
    assert.ok(answer.body.message, 'the answer says what is wrong')
  }

  it('2.1 sets and reads a stock level', async () => {
    const put = await call('PUT', '/stock/http-item', '{"available":7}')
    assert.equal(put.status, 200)
    assert.deepEqual(put.body, { sku: 'http-item', available: 7 })
    const get = await call('GET', '/stock/http-item')
    assert.deepEqual(get.body, { sku: 'http-item', available: 7 })
    assert.equal(get.type, 'application/json; charset=utf-8')
  })
  it('2.1 reads every spelling of a whole number that JSON allows', async () => {
    for (const [text, available] of [
      ['7.0', 7],
      ['1e3', 1000],
    ])
      assert.deepEqual((await call('PUT', '/stock/http-item', `{"available":${text}}`)).body, {
        sku: 'http-item',
        available,
      })
    await call('PUT', '/stock/http-item', '{"available":7}')
  })
  it('2.2 answers 404 for an unknown product and an unknown route', async () => {
    await refused(404, 'GET', '/stock/nothing-here')
    await refused(404, 'GET', '/nowhere')
    await refused(404, 'DELETE', '/stock/http-item')
  })
  it('2.3 refuses a level that is not a whole number from 0 to 1000000', async () => {
    for (const body of [
      '{"available":-1}',
      '{"available":1.5}',
      '{"available":1000001}',
      '{"available":"7"}',
      '{"available":null}',
      '{}',
      '{',
    ])
      await refused(400, 'PUT', '/stock/http-item', body)
    await refused(400, 'PUT', '/stock/http-item', 'available=7', 'application/x-www-form-urlencoded')
    assert.equal(await stockOf('http-item'), 7)
  })
  it('2.4 reads field names literally', () => refused(400, 'PUT', '/stock/http-item', '{"Available":1}'))
  it('2.5 limits the SKU to 64 characters and the body to 100 kB', async () => {
    await refused(400, 'PUT', `/stock/${'x'.repeat(65)}`, '{"available":1}')
    await refused(413, 'PUT', '/stock/http-item', JSON.stringify({ available: 1, padding: 'x'.repeat(101 * 1024) }))
  })
  it('2.6 reports that it is alive and ready', async () => {
    assert.deepEqual((await call('GET', '/health/live')).body, { status: 'ok' })
    assert.deepEqual((await call('GET', '/health')).body, { status: 'ok' })
  })
  it('2.7 describes itself with OpenAPI', async () => {
    const { body } = await call('GET', '/docs-json')
    assert.deepEqual(Object.keys(body.paths).sort(), ['/health', '/health/live', '/stock/{sku}'])
  })
  it('2.8 counts requests by route, not by path', async () => {
    await call('GET', '/stock/http-item')
    const series = 'http_server_request_duration_seconds_count{method="GET",route="/stock/:sku",status_code="200"}'
    assert.ok((await service.metric(series)) >= 1)
  })
})

describe('messages', () => {
  const valid = placed(line('message-item'))
  const change = (edit: (e: any) => void) => {
    const copy = { ...structuredClone(valid), id: randomUUID(), key: randomUUID() }
    copy.payload.orderId = copy.key
    edit(copy)
    return { key: copy.key, value: JSON.stringify(copy) }
  }

  it('3.1 accepts what the other services can write', async () => {
    await setStock('message-item', 100)
    const respell = (from: string, to: string) => {
      const message = change(() => {})
      return { ...message, value: message.value.replace(from, to) }
    }
    const accepted: Record<string, { key: string; value: string }> = {
      'as documented': change(() => {}),
      'unknown field': change((e) => (e.colour = 'red')),
      'malformed trace context': change((e) => (e.traceparent = 7)),
      'timestamp without a fraction': change((e) => (e.occurredAt = '2026-12-23T10:00:00Z')),
      'price of zero': change((e) => (e.payload.items[0].unitPriceCents = 0)),
      'whole number with a fraction part': respell('"quantity":1', '"quantity":1.0'),
      'whole number with an exponent': respell('"totalCents":1000', '"totalCents":1e3'),
      'the same field twice': respell('"totalCents":1000', '"totalCents":7,"totalCents":1000'),
      'spaces around': respell('{', '\n  {'),
      'field of another event': change((e) => (e.payload.reason = 5)),
      'broken text in an unknown field': respell('{', '{"colour":"\\ud800",'),
    }
    await platform.sendRaw(...Object.values(accepted))
    const missing = async () => {
      const { rows } = await stack.db.query('SELECT order_id::text AS id FROM reservation')
      const reserved = new Set(rows.map((r) => r.id))
      return Object.entries(accepted).flatMap(([name, m]) => (reserved.has(m.key) ? [] : [name]))
    }
    await until('all of them', async () => ((await missing()).length === 0 ? true : undefined), 15_000).catch(
      async () => assert.fail(`refused: ${(await missing()).join(', ')}`),
    )
  })

  it('3.2 moves a message that breaks the contract to the dead-letter topic at once', async () => {
    const broken: Record<string, { key: string; value: string }> = {
      'not JSON': { key: randomUUID(), value: '{not json' },
      'unknown type': change((e) => (e.type = 'OrderShipped')),
      'unknown version': change((e) => (e.version = 2)),
      'id without hyphens': change((e) => (e.id = e.id.replaceAll('-', ''))),
      'field in another case': change((e) => {
        e.payload.OrderId = e.payload.orderId
        delete e.payload.orderId
      }),
      'timestamp without seconds': change((e) => (e.occurredAt = '2026-12-23T10:00Z')),
      'timestamp with a short hour': change((e) => (e.occurredAt = '2026-12-23T9:00:00Z')),
      'timestamp with a comma': change((e) => (e.occurredAt = '2026-12-23T10:00:00,5Z')),
      'timestamp with an offset': change((e) => (e.occurredAt = '2026-12-23T10:00:00+01:00')),
      'quantity of zero': change((e) => (e.payload.items[0].quantity = 0)),
      'quantity of eleven': change((e) => (e.payload.items[0].quantity = 11)),
      'half a product': change((e) => (e.payload.items[0].quantity = 1.5)),
      'price as text': change((e) => (e.payload.items[0].unitPriceCents = '5')),
      'missing price': change((e) => delete e.payload.items[0].unitPriceCents),
      'null price': change((e) => (e.payload.items[0].unitPriceCents = null)),
      'no lines': change((e) => (e.payload.items = [])),
      'twenty-one lines': change((e) => (e.payload.items = Array(21).fill(e.payload.items[0]))),
      'long SKU': change((e) => (e.payload.items[0].sku = 'x'.repeat(65))),
      'empty customer': change((e) => (e.payload.customerId = '')),
      'amount no double can hold': change(() => {}),
    }
    const large = broken['amount no double can hold']!
    large.value = large.value.replace('"totalCents":1000', '"totalCents":9007199254740993')
    await platform.sendRaw(...Object.values(broken))
    await until('all of them on the dead-letter topic', async () =>
      Object.values(broken).every((m) => platform.dead.some((d) => d.key === m.key)) ? true : undefined,
    ).catch((error: unknown) => {
      const kept = Object.entries(broken).filter(([, m]) => !platform.dead.some((d) => d.key === m.key))
      throw new Error(`accepted: ${kept.map(([name]) => name).join(', ')}`, { cause: error })
    })
    for (const [name, message] of Object.entries(broken)) {
      const found = platform.dead.find((d) => d.key === message.key)!
      assert.equal(found.value, message.value, `${name}: the message is kept as it came`)
      assert.equal(found.headers['dlq-attempts'], '1', name)
      assert.equal(found.headers['dlq-consumer'], 'inventory', name)
      assert.match(found.headers['dlq-source']!, /^orders\.events\.v1\/\d\/\d+$/, name)
      assert.ok(found.headers['dlq-error'], name)
    }
  })

  it('3.3 answers with an event the other services can read', async () => {
    const order = placed(line('message-item'))
    await platform.send(order)
    await platform.answered([order])
    const [answer] = platform.answersTo(order.key)
    const { id, occurredAt, ...rest } = JSON.parse(answer!.value)
    assert.deepEqual(rest, {
      type: 'InventoryReserved',
      version: 1,
      key: order.key,
      source: 'inventory',
      payload: { orderId: order.key, customerId: 'customer-1', totalCents: 1000 },
    })
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(new Date(occurredAt).toISOString(), occurredAt)
    assert.equal(answer!.headers['event-type'], 'InventoryReserved@1')
    assert.equal(answer!.headers['event-id'], id)
  })

  it('3.4 puts the events of an order on the partition its key belongs to', async () => {
    const orders = Array.from({ length: 30 }, () => placed(line('message-item')))
    await platform.send(...orders)
    await platform.answered(orders)
    for (const order of orders)
      for (const answer of platform.answersTo(order.key)) assert.equal(answer.partition, partitionOf(order.key))
  })
})

describe('reservations', () => {
  it('4.1 sells exactly the stock when 200 orders arrive for 10 units', async () => {
    await setStock('flash-item', 10)
    const orders = Array.from({ length: 200 }, () => placed(line('flash-item')))
    await platform.send(...orders)
    await platform.answered(orders)
    assert.equal(count(orders, 'InventoryReserved@1'), 10)
    assert.equal(count(orders, 'InventoryRejected@1'), 190)
    assert.equal(await stockOf('flash-item'), 0)
  })
  it('4.2 takes all lines of an order or none, and says which one was missing', async () => {
    await setStock('line-a', 5)
    await setStock('line-b', 1)
    const order = placed(line('line-a', 2), line('line-b', 2))
    const unknown = placed(line('line-a', 1), line('never-heard-of', 1))
    await platform.send(order, unknown)
    await platform.answered([order, unknown])
    assert.deepEqual(JSON.parse(platform.answersTo(order.key)[0]!.value).payload, {
      orderId: order.key,
      sku: 'line-b',
      reason: 'out_of_stock',
    })
    assert.deepEqual(JSON.parse(platform.answersTo(unknown.key)[0]!.value).payload, {
      orderId: unknown.key,
      sku: 'never-heard-of',
      reason: 'unknown_sku',
    })
    assert.equal(await stockOf('line-a'), 5)
    assert.equal(await statusOf(order), 'REJECTED')
  })
  it('4.3 finishes orders that list the same products in opposite order', async () => {
    await setStock('pair-a', 1000)
    await setStock('pair-b', 1000)
    const orders = Array.from({ length: 200 }, (_, n) =>
      n % 2 ? placed(line('pair-a'), line('pair-b')) : placed(line('pair-b'), line('pair-a')),
    )
    await platform.send(...orders)
    await platform.answered(orders)
    assert.equal(count(orders, 'InventoryReserved@1'), 200)
    assert.deepEqual([await stockOf('pair-a'), await stockOf('pair-b')], [800, 800])
    // A deadlock is retried and would not show in the result.
    const { rows } = await stack.db.query(
      'SELECT deadlocks::int FROM pg_stat_database WHERE datname = current_database()',
    )
    assert.equal(rows[0].deadlocks, 0)
  })
  it('4.4 applies a message once, however often it is delivered', async () => {
    await setStock('repeated', 10)
    const order = placed(line('repeated', 3))
    const before = await service.metric('eop_inbox_duplicates_total{consumer="inventory-reservations"}')
    await platform.send(order, order, order)
    await until('two duplicates', async () =>
      (await service.metric('eop_inbox_duplicates_total{consumer="inventory-reservations"}')) === before + 2
        ? true
        : undefined,
    )
    assert.equal(await stockOf('repeated'), 7)
  })
  it('4.5 gives the stock back once when the order is cancelled, and keeps it once it is confirmed', async () => {
    await setStock('returned', 10)
    const cancelled = placed(line('returned', 4))
    const confirmed = placed(line('returned', 1))
    await platform.send(cancelled, confirmed)
    await platform.answered([cancelled, confirmed])
    assert.equal(await stockOf('returned'), 5)
    const cancel = () => event('OrderCancelled', cancelled.key, { reason: 'payment_failed' })
    await platform.send(cancel(), cancel(), event('OrderConfirmed', confirmed.key))
    await reaches(cancelled, 'RELEASED')
    await reaches(confirmed, 'COMMITTED')
    await platform.send(
      event('OrderConfirmed', cancelled.key),
      event('OrderCancelled', confirmed.key, { reason: 'payment_timeout' }),
    )
    // One more order behind each of them on the same partition shows that both were handled.
    const behind = [cancelled, confirmed].map((o) => ({ ...placed(line('returned')), key: o.key }))
    await platform.send(...behind)
    for (const { payload } of behind) await reaches({ key: payload.orderId } as Envelope, 'RESERVED')
    assert.equal(await stockOf('returned'), 7)
    assert.equal(await statusOf(cancelled), 'RELEASED')
    assert.equal(await statusOf(confirmed), 'COMMITTED')
    const released = platform.answersTo(cancelled.key).filter((a) => a.headers['event-type'] === 'InventoryReleased@1')
    assert.equal(released.length, 1)
  })
})

describe('trouble', () => {
  it('5.1 waits for the database to come back and loses nothing', async () => {
    await setStock('outage', 1000)
    const buried = platform.dead.length
    const orders = Array.from({ length: 60 }, () => placed(line('outage')))
    await platform.send(...orders.slice(0, 30))
    await stack.pausePostgres()
    await platform.send(...orders.slice(30))
    assert.equal((await fetch(`${service.url}/health/live`)).status, 200)
    assert.equal((await fetch(`${service.url}/health`)).status, 503)
    await new Promise((resolve) => setTimeout(resolve, 3000))
    await stack.resumePostgres()
    await platform.answered(orders)
    assert.equal(await stockOf('outage'), 940)
    assert.equal(platform.dead.length, buried, 'an outage is no reason to give up on a message')
  })
  it('5.2 finishes its work when it is told to stop, and the next instance goes on', async () => {
    await setStock('restart', 1000)
    const orders = Array.from({ length: 600 }, () => placed(line('restart')))
    await platform.send(...orders.slice(0, 300))
    const stopped = service.stop()
    await platform.send(...orders.slice(300))
    assert.equal(await stopped, 0, 'exit code')
    const { rows } = await stack.db.query('SELECT count(*)::int AS n FROM outbox_event WHERE published_at IS NULL')
    assert.equal(rows[0].n, 0, 'events left in the outbox')
    service = await stack.service(subject)
    await service.ready()
    await platform.answered(orders)
    // Whatever the new instance reads again on a partition comes before an order sent now.
    const behind = Array.from({ length: PARTITIONS }, (_, n) => {
      let order = placed(line('restart'))
      while (partitionOf(order.key) !== n) order = placed(line('restart'))
      return order
    })
    await platform.send(...behind)
    await platform.answered(behind)
    assert.equal(await stockOf('restart'), 1000 - orders.length - behind.length)
    assert.equal(await service.metric('eop_inbox_duplicates_total'), 0, 'messages handled twice across a clean restart')
  })
  it('5.3 stays correct when it is killed in the middle of its work', async () => {
    await setStock('killed', 1000)
    const orders = Array.from({ length: 300 }, () => placed(line('killed')))
    await platform.send(...orders)
    await until('some of the orders', async () => ((await stockOf('killed')) < 1000 ? true : undefined))
    await service.kill()
    service = await stack.service(subject)
    await service.ready()
    await platform.answered(orders)
    assert.equal(await stockOf('killed'), 700)
    for (const order of orders) {
      const ids = new Set(platform.answersTo(order.key).map((a) => a.headers['event-id']))
      assert.equal(ids.size, 1, 'one decision per order, whatever was published twice')
    }
  })
})
