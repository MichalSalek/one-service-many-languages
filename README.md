# one-service-many-languages

**English** | [Polski](README.pl.md)

> The same service written in TypeScript and in Go, a test suite that cannot tell them apart, and measurements of what the difference costs.

"A programming language is an implementation detail" is easy to say. Here it is put to a test: in a running system, under traffic, one service is replaced by the same service in another language, and nobody else in the system may notice.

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
2. [conformance/service.test.ts](conformance/service.test.ts) has a test for every sentence about a single instance. It starts a container and talks to it over HTTP, Kafka and SQL, so it knows nothing about the code inside.
3. [conformance/agreement.test.ts](conformance/agreement.test.ts) does not rely on a list of cases. It damages 4000 valid messages at random, gives the same ones to both implementations and compares which they accept.
4. [conformance/mixed.test.ts](conformance/mixed.test.ts) starts one instance of each implementation in **the same consumer group on the same database**, sells 300 units to 600 buyers, and then replaces both instances one after the other while orders keep coming. Every order still gets exactly one answer.

The last step is what a gradual rewrite looks like in practice. Two services can each be correct and still not be able to work together.

The same exchange also ran on Kubernetes, in the whole platform. A rolling update put the Go service in place of the TypeScript one while 315 orders were placed, and a second one brought the original back during another 343. Every order was confirmed and paid once, and the stock went down by exactly that many units ([raw result](results/2026-12-23-cluster.json)).

## What would have gone wrong

Translating the code was the smaller part of the work. The larger part was finding out what the original promised without saying so. Each of these is easy to miss in a review and breaks a running system:

| What differs                                                                                       | What it would have done                                                         |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Go's older package `encoding/json` matches field names without regard to case, JavaScript does not | One service accepts a message that the other one sends to the dead-letter topic |
| JavaScript reads `1.0` and `1e3` as whole numbers, a Go integer field refuses them                 | Valid orders end up on the dead-letter topic                                    |
| A UUID in braces or without hyphens is fine for Go's parser and invalid for Zod                    | The answers carry ids that the other services refuse                            |
| The two Kafka clients divide partitions among instances in different ways by default               | The new instance cannot join the group of the old one at all                    |
| `localeCompare` and a byte comparison sort `a_b` and `a-b` differently                             | Two instances lock the same two products in opposite order and block each other |
| Node's Kafka client reads new messages only while no handler holds a partition                     | A retry inside the handler, harmless in Go, stops every partition in Node       |

The row with `localeCompare` was a fault of the original. With the version before the [fix](https://github.com/MichalSalek/ecommerce-order-platform/commit/989f5a3), test 6.2 counts between 9 and 66 deadlocks from run to run, and the orders take up to a minute; now there are none, and they take seconds. (To see it, put `eb626f6` as the TypeScript commit in [implementations.json](implementations.json).) The order of locks is part of the contract between instances, so it must not depend on a locale.

The damaged messages found what the list of cases had missed: a field given twice, where Go judged the first copy although only the last one counts, and a length limit that I had counted in the wrong unit. After the fixes the two agree on all 16 000 messages of the four seeds I ran.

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

**Doing without.** The Go service is one file of 25 MB on an almost empty image, with 39 modules inside. The TypeScript one needs Node.js and about 170 packages, but Nest and Prisma also gave it a Swagger page, SQL spans in the traces and a schema tool that the Go version does without.

## What it costs

<!-- results -->

![Throughput, CPU time and memory](results/chart.en.svg)

|                                              |              TypeScript |                      Go |
| -------------------------------------------- | ----------------------: | ----------------------: |
| Orders a second, 1 CPU                       |       **445** (411-463) |    **1590** (1569-1600) |
| Orders a second, a quarter of a CPU          |       **120** (117-126) |       **398** (393-405) |
| CPU time for one order                       | **1.86 ms** (1.83-1.93) | **0.62 ms** (0.62-0.62) |
| Answer to an order at 200/s, median          |       **17 ms** (17-17) |       **53 ms** (53-54) |
| Answer to an order at 200/s, 99th percentile |       **56 ms** (32-82) |    **104 ms** (104-104) |
| CPU time for one order at 200/s              | **2.83 ms** (2.82-2.88) | **1.16 ms** (1.15-1.19) |
| GET /stock at 1000/s, median                 |    **1.1 ms** (1.1-1.2) |    **1.2 ms** (1.2-1.2) |
| GET /stock at 1000/s, 99th percentile        |    **2.5 ms** (2.5-4.1) |    **1.9 ms** (1.9-1.9) |
| CPU time for one GET                         | **0.42 ms** (0.42-0.46) | **0.28 ms** (0.28-0.29) |
| Peak memory under load                       |    **117 MB** (116-119) |       **24 MB** (24-25) |
| Memory when idle                             |       **81 MB** (81-81) |          **5 MB** (5-5) |
| From start to the first answer               | **1598 ms** (1551-1604) |    **305 ms** (299-322) |
| Image size                                   |                  567 MB |                   40 MB |

Median of 5 runs, in brackets the lowest and the highest. AMD Ryzen 9 5950X 16-Core Processor, 2026-12-23, raw data in [results/2026-12-23-1433.json](results/2026-12-23-1433.json).

<!-- /results -->

How to read this:

- **The answers are equal, the bill is not.** The Go service does the same work with about a third of the processor time and a fraction of the memory. As long as both keep up, nobody outside sees a difference. At the limit it shows, with a whole CPU as well as with a quarter of one, a common setting in a cluster, and then it decides how many instances you pay for.
- **This compares two stacks, not two languages.** The TypeScript service uses a framework and an ORM, the Go service neither. A bare Node.js version would sit somewhere in between.

## What the measurement changed

In the first measurement the faster service answered later. At 200 orders a second half of its answers took over 50 ms, three times as long as those of the TypeScript one.

Both versions store an event in a table and publish it from there, and both looked at that table every 100 ms. The TypeScript service was busy enough to find something almost every time, so it hardly ever paused. The Go service was done early, found the table empty and slept while the next event came in. No language repairs that, because the pause was part of the design.

Now the service looks at the table as soon as it has committed an event, and the pause remains only for events another process has left behind. The change is the same in [both](https://github.com/MichalSalek/ecommerce-order-platform/commit/d253966) [versions](https://github.com/MichalSalek/inventory-service-go/commit/6ea9fe5):

<!-- relay -->

<!-- /relay -->

So the language was a detail for everybody who depends on the service, and a real choice for whoever runs it and pays for it.

## Run it yourself

Requirements: Docker and Node.js 24. The measurements also need Go 1.27 for the load generator, and Linux with 16 processor threads.

```bash
npm ci
npm run images           # builds every implementation from the commit in implementations.json
npm run conformance      # every implementation, then every pair
npm run bench            # about 45 minutes on an idle machine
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
