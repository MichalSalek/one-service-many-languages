// The rest of the platform, as far as the service can see it: it sends orders and reads the answers.
import { randomUUID } from 'node:crypto'
import { KafkaJS } from '@confluentinc/kafka-javascript'
import { until } from './docker.ts'

export const ORDERS = 'orders.events.v1'
export const INVENTORY = 'inventory.events.v1'
export const DEAD = `${ORDERS}.dlq`
export const PARTITIONS = 6

export interface Line {
  sku: string
  quantity: number
  unitPriceCents: number
}

export interface Envelope {
  id: string
  type: string
  version: number
  key: string
  source: string
  occurredAt: string
  payload: Record<string, unknown>
}

export interface Received {
  partition: number
  offset: string
  key: string
  headers: Record<string, string>
  value: string
}

export const line = (sku: string, quantity = 1): Line => ({ sku, quantity, unitPriceCents: 1000 })

export function event(type: string, orderId: string, payload: Record<string, unknown> = {}): Envelope {
  return {
    id: randomUUID(),
    type,
    version: 1,
    key: orderId,
    source: 'orders',
    occurredAt: new Date().toISOString(),
    payload: { orderId, ...payload },
  }
}

export function placed(...items: Line[]): Envelope {
  const totalCents = items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0)
  return event('OrderPlaced', randomUUID(), { customerId: 'customer-1', items, totalCents })
}

export class Platform {
  readonly answers: Received[] = []
  readonly dead: Received[] = []
  private readonly kafka: KafkaJS.Kafka
  private readonly producer: KafkaJS.Producer
  private readonly consumer: KafkaJS.Consumer

  constructor(brokers: string) {
    this.kafka = new KafkaJS.Kafka({ kafkaJS: { brokers: [brokers], logLevel: KafkaJS.logLevel.NOTHING } })
    this.producer = this.kafka.producer({ kafkaJS: { idempotent: true, acks: -1 } })
    this.consumer = this.kafka.consumer({ kafkaJS: { groupId: `platform-${randomUUID()}`, fromBeginning: true } })
  }

  /** Call once a service has created the topics. */
  async connect(): Promise<void> {
    await this.producer.connect()
    await this.consumer.connect()
    await this.consumer.subscribe({ topics: [INVENTORY, DEAD] })
    await this.consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        const received = {
          partition,
          offset: message.offset,
          key: message.key?.toString() ?? '',
          headers: Object.fromEntries(
            Object.entries(message.headers ?? {}).map(([name, value]) => [name, String(value)]),
          ),
          value: message.value?.toString() ?? '',
        }
        ;(topic === INVENTORY ? this.answers : this.dead).push(received)
      },
    })
  }

  async send(...events: Envelope[]): Promise<void> {
    await this.sendRaw(...events.map((e) => ({ key: e.key, value: JSON.stringify(e) })))
  }

  async sendRaw(...messages: { key: string; value: string }[]): Promise<void> {
    await this.producer.send({ topic: ORDERS, messages })
  }

  /** The answers to one order, duplicates included. */
  answersTo = (orderId: string) => this.answers.filter((a) => a.key === orderId)

  async answered(orders: Envelope[], limitMs = 60_000): Promise<void> {
    await until(
      `answers to ${orders.length} orders`,
      async () => {
        const keys = new Set(this.answers.map((a) => a.key))
        return orders.every((o) => keys.has(o.key)) ? true : undefined
      },
      limitMs,
    )
  }

  async disconnect(): Promise<void> {
    await Promise.allSettled([this.producer.disconnect(), this.consumer.disconnect()])
  }
}

/** The partition Kafka's own Java client picks for a key: murmur2, the sign bit cleared, modulo. */
export function partitionOf(key: string, partitions = PARTITIONS): number {
  const data = Buffer.from(key)
  const m = 0x5bd1e995
  let h = 0x9747b28c ^ data.length
  let i = 0
  for (; i + 4 <= data.length; i += 4) {
    let k = data.readInt32LE(i)
    k = Math.imul(k, m)
    k ^= k >>> 24
    k = Math.imul(k, m)
    h = Math.imul(h, m) ^ k
  }
  const rest = data.length - i
  if (rest >= 3) h ^= data[i + 2]! << 16
  if (rest >= 2) h ^= data[i + 1]! << 8
  if (rest >= 1) h = Math.imul(h ^ data[i]!, m)
  h ^= h >>> 13
  h = Math.imul(h, m)
  h ^= h >>> 15
  return (h & 0x7fffffff) % partitions
}
