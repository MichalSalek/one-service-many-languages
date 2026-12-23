// PostgreSQL, Kafka and any number of service instances, in containers on a network of their own.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import pg from 'pg'
import { docker, until } from './docker.ts'
import { type Implementation, migrateImage, serviceImage } from './implementations.ts'

export const POSTGRES = 'postgres:17.12'
export const KAFKA = 'apache/kafka:4.4.0'

export interface Limits {
  /** CPU numbers, as in docker run --cpuset-cpus. */
  cpuset?: string
  cpus?: number
  memory?: string
}

const flags = ({ cpuset, cpus, memory }: Limits = {}) => [
  ...(cpuset ? ['--cpuset-cpus', cpuset] : []),
  ...(cpus ? ['--cpus', String(cpus)] : []),
  ...(memory ? ['--memory', memory, '--memory-swap', memory] : []),
]

export class Service {
  readonly container: string
  readonly url: string

  constructor(container: string, url: string) {
    this.container = container
    this.url = url
  }

  async ready(limitMs = 60_000): Promise<void> {
    await until(
      `${this.container} to be ready`,
      async () => ((await fetch(`${this.url}/health`)).ok ? true : undefined),
      limitMs,
    ).catch(async (error: unknown) => {
      throw new Error(`${String(error)}\n${await this.logs()}`)
    })
  }

  logs = () => docker('logs', '--tail', '50', this.container)
  /** SIGTERM, then up to 30 s to finish; returns the exit code. */
  async stop(): Promise<number> {
    await docker('stop', '--timeout', '30', this.container)
    return Number(await docker('inspect', '--format', '{{.State.ExitCode}}', this.container))
  }
  kill = () => docker('kill', this.container)

  /** The value of one series on GET /metrics, 0 when it is not there. */
  async metric(series: string): Promise<number> {
    const text = await (await fetch(`${this.url}/metrics`)).text()
    const [name, labels = ''] = series.split('{')
    const wanted = labels.replace('}', '').split(',').filter(Boolean)
    return text
      .split('\n')
      .filter((line) => line.startsWith(`${name}{`) || line.startsWith(`${name} `))
      .filter((line) => wanted.every((label) => line.includes(label)))
      .reduce((sum, line) => sum + Number(line.slice(line.lastIndexOf(' ') + 1)), 0)
  }
}

const running = new Set<Stack>()
// Neither finally nor the after hook of a test runs when somebody presses Ctrl-C.
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    for (const stack of running) stack.remove()
    process.exit(1)
  })

export class Stack {
  readonly name = `one-service-${randomBytes(3).toString('hex')}`
  private readonly containers: string[] = []
  private instances = 0
  brokers = ''
  databaseUrl = ''
  db!: pg.Pool

  async start(limits: { postgres?: Limits; kafka?: Limits } = {}): Promise<void> {
    running.add(this)
    await docker('network', 'create', this.name)
    // Chosen here rather than by Docker: the port has to survive a restart of the database.
    const databasePort = await freePort()
    const [, broker] = await Promise.all([
      this.container('postgres', [
        '--publish',
        `127.0.0.1:${databasePort}:5432`,
        '--env',
        'POSTGRES_PASSWORD=test',
        ...flags(limits.postgres),
        POSTGRES,
      ]),
      this.startKafka(limits.kafka),
    ])
    this.databaseUrl = `postgresql://postgres:test@127.0.0.1:${databasePort}/postgres`
    await until('PostgreSQL', async () => {
      const client = new pg.Client({ connectionString: this.databaseUrl })
      await client.connect()
      await client.end()
      return true
    })
    this.db = new pg.Pool({ connectionString: this.databaseUrl })
    // A restart of the database in a test drops idle connections; the pool replaces them.
    this.db.on('error', () => {})
    await until('Kafka', async () => {
      await docker(
        'exec',
        broker,
        '/opt/kafka/bin/kafka-broker-api-versions.sh',
        '--bootstrap-server',
        'localhost:9092',
      )
      return true
    })
  }

  // The broker has to advertise a port the host can reach, so the port is chosen before the start.
  private async startKafka(limits?: Limits): Promise<string> {
    const free = await freePort()
    this.brokers = `localhost:${free}`
    const env = {
      KAFKA_NODE_ID: '1',
      KAFKA_PROCESS_ROLES: 'broker,controller',
      KAFKA_LISTENERS: 'PLAINTEXT://:9092,CONTROLLER://:9093,EXTERNAL://:9094',
      KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://kafka:9092,EXTERNAL://localhost:${free}`,
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT,EXTERNAL:PLAINTEXT',
      KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
      KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093',
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
      KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: '0',
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'false',
    }
    return this.container('kafka', [
      '--publish',
      `127.0.0.1:${free}:9094`,
      ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      ...flags(limits),
      KAFKA,
    ])
  }

  private async container(alias: string, args: string[]): Promise<string> {
    const name = `${this.name}-${alias}`
    this.containers.push(name)
    await docker('run', '--detach', '--name', name, '--network', this.name, '--network-alias', alias, ...args)
    return name
  }

  async migrate(i: Implementation): Promise<void> {
    const { workdir, command = [] } = i.migrate
    await docker(
      'run',
      '--rm',
      '--pull',
      'never',
      '--network',
      this.name,
      '--env',
      `DATABASE_URL=${DATABASE_URL}`,
      ...(workdir ? ['--workdir', workdir] : []),
      migrateImage(i),
      ...command,
    )
  }

  /** Starts an instance; call ready() on it to wait until it takes part in the consumer group. */
  async service(i: Implementation, limits: Limits = {}): Promise<Service> {
    const name = await this.container(`inventory-${++this.instances}`, [
      '--pull', // built by npm run images, never fetched
      'never',
      '--publish',
      '127.0.0.1::3002',
      '--env',
      `DATABASE_URL=${DATABASE_URL}`,
      '--env',
      'KAFKA_BROKERS=kafka:9092',
      ...flags(limits),
      serviceImage(i),
    ])
    return new Service(name, `http://127.0.0.1:${await port(name, 3002)}`)
  }

  async stop(): Promise<void> {
    await this.db?.end()
    this.remove()
  }

  remove(): void {
    running.delete(this)
    const quietly = { stdio: 'ignore' } as const
    if (this.containers.length > 0) execFileSync('docker', ['rm', '--force', '--volumes', ...this.containers], quietly)
    execFileSync('docker', ['network', 'rm', '--force', this.name], quietly)
  }

  pausePostgres = () => docker('stop', '--timeout', '1', `${this.name}-postgres`)
  async resumePostgres(): Promise<void> {
    await docker('start', `${this.name}-postgres`)
  }
}

const DATABASE_URL = 'postgresql://postgres:test@postgres:5432/postgres'

/** A free port below the range the system hands out by itself, so nobody takes it before the container does. */
async function freePort(): Promise<number> {
  const candidate = 20_000 + Math.floor(Math.random() * 12_000)
  const free = await new Promise<boolean>((resolve) => {
    const server = createServer().once('error', () => resolve(false))
    server.listen(candidate, '127.0.0.1', () => server.close(() => resolve(true)))
  })
  return free ? candidate : freePort()
}

async function port(container: string, inside: number): Promise<string> {
  const address = await docker('port', container, `${inside}/tcp`)
  return address.slice(address.lastIndexOf(':') + 1)
}
