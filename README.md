# one-service-many-languages

**English** | [Polski](README.pl.md)

> The same service written in TypeScript and in Go, a test suite that cannot tell them apart, and measurements of what the difference costs.

"A programming language is an implementation detail" is easy to say. Here it is put to a test that can fail: one service of a running system is replaced by the same service in another language, under traffic, and nobody else in the system may notice.

The service is the inventory of [ecommerce-order-platform](https://github.com/MichalSalek/ecommerce-order-platform). It decides whether an order gets its stock. That sounds small, but it involves everything that makes such a rewrite risky: Kafka messages that arrive twice, buyers who compete for the last units, a database that goes away, and other services that expect every event in exactly one form.

```mermaid
flowchart LR
    O[orders service<br/>TypeScript] --> A[[orders.events.v1]]
    A --> T[inventory<br/>TypeScript]
    A --> G[inventory<br/>Go]
    T & G --> DB[(one PostgreSQL)]
    T & G --> B[[inventory.events.v1]]
    B --> O
    B --> P[payments service<br/>TypeScript]
```

| Implementation | Built with                             | Source                                                                                                                                                                                                    |
| -------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript     | Node.js 24, NestJS, Prisma, librdkafka | [apps/inventory](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/apps/inventory) and the [packages](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/packages) it uses |
| Go             | Go 1.27, net/http, pgx, franz-go       | [inventory-service-go](https://github.com/MichalSalek/inventory-service-go)                                                                                                                               |

## How the sameness is checked

1. [spec/behaviour.md](spec/behaviour.md) says in plain sentences what the service does. It names no language.
2. [conformance/service.test.ts](conformance/service.test.ts) has a test for each of those sentences. It starts a container and talks to it over HTTP, Kafka and SQL, so it knows nothing about the code inside.
3. [conformance/mixed.test.ts](conformance/mixed.test.ts) goes further. It starts one instance of each implementation in **the same consumer group on the same database**, sells 300 units to 600 buyers, and then replaces both instances one after the other while orders keep coming. Every order still gets exactly one answer.

The third step is what a gradual rewrite looks like in practice, and it is the strictest one. Two services can each be correct and still not be able to work together.

## What would have gone wrong

Most of the work was not translating code. It was finding out what the original promised without saying so. Each of these passes a review and breaks a running system:

| What differs                                                                            | What it would have done                                                         |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Go's first JSON package matches field names without regard to case, JavaScript does not | One service accepts a message that the other one sends to the dead-letter topic |
| JavaScript reads `1.0` and `1e3` as whole numbers, a Go integer field refuses them      | Valid orders end up on the dead-letter topic                                    |
| A UUID in braces or without hyphens is fine for Go's parser and invalid for Zod         | The database holds ids the other services cannot read                           |
| Kafka clients choose different defaults for dividing partitions among instances         | The new instance cannot join the group of the old one at all                    |
| Kafka clients may hash a key differently                                                | Two events of one order land on different partitions and overtake each other    |
| `localeCompare` and a byte comparison sort `a-b` and `aa` differently                   | Two instances lock the same two products in opposite order and block each other |
| Node's Kafka client reads new messages only while no handler holds a partition          | A retry inside the handler, harmless in Go, stops every partition in Node       |

Two more were found only by running the tests against both: a timestamp without seconds, which my Go version accepted, and a field given twice, which it refused. The row with `localeCompare` led to a [change in the original](https://github.com/MichalSalek/ecommerce-order-platform/commit/989f5a3): the order of locks is part of the contract between instances, so it must not depend on a locale.

## What stays the same

The design has no trace of a language in it, and it moved over sentence by sentence:

| Decision                                                                       | TypeScript                                                                                                              | Go                                                                                                                  |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| One conditional `UPDATE` per product, all in one transaction                   | [reservations.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/apps/inventory/src/reservations.ts) | [reservation.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/reservation/reservation.go) |
| A message is remembered in the transaction of its effect (inbox)               | [inbox.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/inbox.ts)           | [outbox.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/outbox.go)                |
| An event is stored with the change and published afterwards, in order (outbox) | [relay.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/relay.ts)              | [relay.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/relay.go)                  |
| An outage is waited out, a hopeless message is put aside                       | [transient.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/transient.ts)   | [postgres.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/postgres/postgres.go)          |
| Stop taking work, finish it, publish it, leave                                 | [runtime.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/runtime.ts)          | [service.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/service/service.go)             |

## What a language changes

**Waiting.** In Go every partition has a goroutine, and a failed message simply sleeps in it. Node has one thread and a client with its own rules, so the same wait is spelled out: pause the partition, throw, let the client seek back, resume from a timer. The behaviour is equal, the reasoning you need to trust it is not.

**Checking input.** Zod describes an event in a few lines and TypeScript derives the type from them. In Go the type comes first and the rules are code, longer and more explicit. Neither compiler sees what arrives from Kafka.

**Doing without.** The Go service is one file of 25 MB on an almost empty image, with 39 modules inside. The TypeScript one needs Node.js and 187 packages, but Nest and Prisma also gave it a Swagger page, SQL spans in the traces and a schema tool that the Go version does without.

## What it costs

<!-- results -->
<!-- /results -->

How to read this:

- **The answers are equal, the bill is not.** The Go service does the same work with a fraction of the processor time and memory. With plenty of CPU this is invisible. With a quarter of a CPU, a common setting in a cluster, it decides how many instances you pay for.
- **More speed did not mean faster answers.** Both versions look for new events to publish and then rest for 100 ms when there are none. The Go service finishes sooner, finds nothing left, and rests more often, so at a moderate load its answers can take longer. That is a property of the design, and changing the language does not repair it.
- **This compares two stacks, not two languages.** The TypeScript service uses a framework and an ORM, the Go service neither. A bare Node.js version would sit somewhere in between.

So the language was a detail for everybody who depends on the service, and a real choice for whoever runs it and pays for it.

## Run it yourself

Requirements: Docker, Node.js 24, Go 1.27 for the load generator, and Linux for the measurements.

```bash
npm ci
npm run images           # builds every implementation from the commit in implementations.json
npm run conformance      # both implementations, then both together
npm run bench            # about 30 minutes on an idle machine
npm run report           # puts the newest results into the READMEs
```

`npm run images -- --local` takes the sources from checkouts next to this folder instead of GitHub.

**To add a language**, write the service, add an entry to [implementations.json](implementations.json) and run the same commands. Nothing else in this repository has to change.

## Limits

- One machine, one PostgreSQL, one Kafka broker, everything in containers. The numbers compare the implementations with each other and say nothing about a production system.
- Each part has its own processor cores: two threads for the service, limited to one CPU or a quarter of one, the rest for the database, the broker and the load generator.
- A run starts only on an idle machine and is repeated if the machine was busy at its end. Something that happened only in the middle of a run can still show, which is why the lowest and the highest result stand next to the median.
- Coding agents wrote both implementations to my requirements. The tests, not the authorship, are the reason to believe the table above.

## License

MIT
