# one-service-many-languages

**English** | [Polski](README.pl.md)

> The same service written in TypeScript and in Go, a test suite that cannot tell them apart, and measurements of what the difference costs.

"A programming language is an implementation detail" is easy to say. Here it is put to a test: in a running system, while orders keep coming, one service is replaced by the same service in another language, and nobody else in the system may notice.

**What came out:** both versions pass the same tests and can replace each other in the middle of the work. The Go version handles almost four times as many orders a second, with a third of the CPU time per order and a fifth of the memory. The design is the same in both.

The service is the inventory of [ecommerce-order-platform](https://github.com/MichalSalek/ecommerce-order-platform), the backend of an online shop. It decides whether an order gets its stock. That sounds small, but it contains what makes such a rewrite risky: messages that arrive twice, buyers who compete for the last units, a database that goes away, and other services that expect every event in exactly one form.

| Implementation | Built with                             | Source                                                                                                                                                                                                    |
| -------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript     | Node.js 24, NestJS, Prisma, librdkafka | [apps/inventory](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/apps/inventory) and the [packages](https://github.com/MichalSalek/ecommerce-order-platform/tree/main/packages) it uses |
| Go             | Go 1.27, net/http, pgx, franz-go       | [inventory-service-go](https://github.com/MichalSalek/inventory-service-go)                                                                                                                               |

Coding agents wrote both implementations to my requirements.

## What it costs

<!-- results -->

![Throughput, CPU time and memory](results/chart.en.svg)

|                                                               |              TypeScript |                      Go |
| ------------------------------------------------------------- | ----------------------: | ----------------------: |
| Orders a second, 1 CPU                                        |       **393** (385-420) |    **1538** (1492-1550) |
| Orders a second, a quarter of a CPU                           |       **107** (103-112) |       **391** (386-393) |
| CPU time per order at full load                               | **2.06 ms** (1.98-2.10) | **0.64 ms** (0.64-0.66) |
| Time to answer an order at 200 orders/s, median               |       **16 ms** (16-20) |          **4 ms** (4-4) |
| Time to answer an order at 200 orders/s, 99th percentile      |      **32 ms** (29-391) |       **11 ms** (10-11) |
| CPU time per order at 200 orders/s                            | **3.00 ms** (2.92-3.52) | **2.24 ms** (2.20-2.36) |
| Time to answer GET /stock at 1000 requests/s, median          |    **1.0 ms** (0.9-1.0) |    **0.8 ms** (0.7-0.8) |
| Time to answer GET /stock at 1000 requests/s, 99th percentile |    **1.4 ms** (1.3-1.8) |    **1.0 ms** (0.9-1.0) |
| CPU time per GET                                              | **0.45 ms** (0.42-0.46) | **0.32 ms** (0.31-0.32) |
| Peak memory under load                                        |   **117 MiB** (116-121) |      **24 MiB** (24-26) |
| Memory when idle                                              |      **82 MiB** (82-88) |         **5 MiB** (5-6) |
| Time from docker start to the first answer                    | **1548 ms** (1543-1595) |    **287 ms** (271-290) |
| Image size                                                    |                  444 MB |                   31 MB |

Median of 5 runs, in brackets the lowest and the highest. AMD Ryzen 9 5950X 16-Core Processor, 2026-12-23, raw data in [results/2026-12-23-2005.json](results/2026-12-23-2005.json).

<!-- /results -->

- **As long as both keep up, the choice changes little for the users.** The difference appears when a service reaches its CPU limit, both at one CPU and at a quarter of one, a common limit in a cluster. It then decides how many instances you pay for.
- **This compares two sets of tools, not only two languages.** The TypeScript service uses a framework and an ORM, the Go service neither.

## What the measurement changed

In the first measurement the faster service had the longer response time. At 200 orders a second half of its answers took over 50 ms, three times as long as in the TypeScript version.

Both versions store an event in a table together with the change of the stock, and publish it from there. Both looked at that table every 100 ms. The TypeScript service was busy enough to find something almost every time, so it rarely had to wait. The Go service finished early, found the table empty and waited, while the next event was already coming in. Another language does not repair that, because the pause was part of the design.

Now a service looks at the table as soon as it has committed an event. The pause remains only for events that another process left behind. [Both](https://github.com/MichalSalek/ecommerce-order-platform/commit/d253966) [versions](https://github.com/MichalSalek/inventory-service-go/commit/6ea9fe5) got the same change.

<!-- relay -->

At 200 orders a second, before and after it:

|                                                          | TypeScript, before | TypeScript, after | Go, before | Go, after |
| -------------------------------------------------------- | -----------------: | ----------------: | ---------: | --------: |
| Time to answer an order at 200 orders/s, median          |              17 ms |             16 ms |      53 ms |      4 ms |
| Time to answer an order at 200 orders/s, 99th percentile |              56 ms |             32 ms |     104 ms |     11 ms |
| CPU time per order at 200 orders/s                       |            2.83 ms |           3.00 ms |    1.16 ms |   2.24 ms |

Medians, raw data in [results/2026-12-23-1433.json](results/2026-12-23-1433.json) and [results/2026-12-23-2005.json](results/2026-12-23-2005.json).

<!-- /relay -->

Half of the Go answers now take 4 ms instead of 53. The price is processor time: the Go service used to publish about twenty events in one go and now publishes them in much smaller groups, so at this load an order costs it almost twice as much as before. Under full load the events gather by themselves and the cost per order hardly changes. The load generator was corrected between the two measurements as well, which accounts for up to a millisecond.

## How the sameness is checked

1. **A description without a language.** [spec/behaviour.md](spec/behaviour.md) says in plain sentences what the service does.
2. **One suite for every version.** [service.test.ts](conformance/service.test.ts) has a test for every sentence about a single instance. It starts a container and talks to it over HTTP, Kafka and SQL, so it knows nothing about the code inside.
3. **Damaged messages.** [agreement.test.ts](conformance/agreement.test.ts) damages 4000 valid messages at random, gives the same ones to both versions and compares which they accept.
4. **Both at once.** [mixed.test.ts](conformance/mixed.test.ts) runs one instance of each version on the same database and in the same consumer group, so every order goes to one of them. They sell 300 units to 600 buyers, and then each is replaced by the other while orders keep coming. Every order gets exactly one answer.

```mermaid
flowchart LR
    O[orders service<br/>TypeScript] --> A[[orders.events.v1]]
    A -->|some of the orders| T[inventory<br/>TypeScript]
    A -->|the rest| G[inventory<br/>Go]
    T & G --> DB[(one PostgreSQL)]
    T & G --> B[[inventory.events.v1]]
    B --> O
    B --> P[payments service<br/>TypeScript]
```

The last step is what a gradual rewrite looks like in practice. Two services can each be correct and still not be able to work together.

The same exchange also ran on Kubernetes, in the whole platform. A rolling update put the Go service in place of the TypeScript one while 315 orders were placed, and another one brought the original back during the next 343. Every order was confirmed and paid once, and the stock went down by exactly that many units ([raw result](results/2026-12-23-cluster.json)).

## What would have gone wrong

Translating the code was the smaller part of the work. The larger part was finding out what the original promised without saying so. Each of these is easy to miss in a review and breaks a running system:

| What differs                                                                             | What it would have done                                                                          |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Go's older package `encoding/json` ignores the case of field names, JavaScript does not  | One service accepts a message that the other one refuses                                         |
| JavaScript reads `1.0` and `1e3` as whole numbers, a Go integer field does not           | Valid orders are put aside as broken                                                             |
| Go's parser accepts a UUID in braces or without hyphens, Zod does not                    | The answers carry ids that the other services refuse                                             |
| The two Kafka clients divide the partitions among instances in different ways by default | The new instance cannot join the group of the old one                                            |
| `localeCompare` and a comparison of bytes sort `a_b` and `a-b` differently               | Two instances lock the same two products in opposite order and block each other                  |
| The Kafka client of Node.js fetches new messages only when no handler is busy            | A handler that waits before it tries again is harmless in Go and stops all partitions in Node.js |

The row with `localeCompare` was a fault of the original. Before the [fix](https://github.com/MichalSalek/ecommerce-order-platform/commit/989f5a3), the test with both versions and shared products (6.2 in [mixed.test.ts](conformance/mixed.test.ts)) counted from 9 to 66 deadlocks in a run and took up to a minute. Now it counts none and takes seconds. To see it, put `eb626f6` as the TypeScript commit in [implementations.json](implementations.json).

The damaged messages found two faults that the list of cases had missed: for a field given twice, the Go version judged the first copy although only the last one counts, and it measured the length of a text in the wrong unit. After the fixes both versions agree on all 16,000 messages from four runs.

## What a language changes

- **Waiting.** In Go every partition has a goroutine, and a message that failed simply waits in it. Node.js has one thread and a client with rules of its own, so the same wait has to be spelled out: pause the partition, throw, let the client go back to the message, resume after a time. It behaves the same, but it is harder to convince yourself that it is correct.
- **Checking input.** Zod describes an event in a few lines, and TypeScript derives the type from them. In Go the type comes first and the rules are code, longer and more explicit. Neither compiler sees what arrives from Kafka.
- **Dependencies.** The Go service is one binary of 25 MB with 39 modules inside. The TypeScript one needs Node.js and about 170 packages, but Nest and Prisma also gave it a Swagger page, SQL queries in the traces and a schema tool, which the Go version does without.

Article with charts: [The same service in TypeScript and Go: measurements and pitfalls](https://michalsalek.com/blog/same-service-in-typescript-and-go/).

## What stays the same

The design does not depend on the language, so the Go version keeps the same decisions:

| Decision                                                                                           | TypeScript                                                                                                              | Go                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| One conditional `UPDATE` per product, all in one transaction                                       | [reservations.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/apps/inventory/src/reservations.ts) | [reservation.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/reservation/reservation.go) |
| A message is remembered in the transaction of its effect (inbox)                                   | [inbox.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/inbox.ts)           | [outbox.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/outbox.go), `Claim`       |
| An event is stored with the change and published after it, in order (outbox)                       | [relay.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/relay.ts)              | [relay.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/outbox/relay.go)                  |
| During an outage the service waits; a message that can never succeed goes to the dead-letter topic | [transient.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/messaging/src/transient.ts)   | [postgres.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/postgres/postgres.go)          |
| On shutdown it stops taking messages, finishes the ones in hand, publishes their events and exits  | [runtime.ts](https://github.com/MichalSalek/ecommerce-order-platform/blob/main/packages/outbox/src/runtime.ts)          | [service.go](https://github.com/MichalSalek/inventory-service-go/blob/main/internal/service/service.go)             |

So the change was invisible to everybody who depends on the service, and it mattered to whoever runs it and pays for it.

## Run it yourself

You need Docker and Node.js 24. The measurements also need Go 1.27 for the load generator, and Linux with 16 processor threads.

```bash
npm ci
npm run images           # builds every version from the commit in implementations.json
npm run conformance      # every version, then every pair
npm run bench            # about 45 minutes on an idle machine
npm run report           # puts the newest results into the READMEs
```

`npm run images -- --local` takes the sources from checkouts next to this folder instead of GitHub.

**To add a language**, write the service, add an entry to [implementations.json](implementations.json) and run the same commands. Nothing else in this repository has to change.

## Limits

- One machine, one PostgreSQL, one Kafka broker, everything in containers.
- Each part has its own processor cores: two threads for the service, limited to one CPU or a quarter of one, and the rest for the database, the broker and the load generator.
- A run starts only on an idle machine and is repeated if the machine was busy at its end. A short disturbance in the middle can still affect a result, which is why the lowest and the highest one stand next to the median.

## License

MIT
