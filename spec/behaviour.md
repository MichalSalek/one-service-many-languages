# What every implementation does

The inventory service of [ecommerce-order-platform](https://github.com/MichalSalek/ecommerce-order-platform)
answers one question: does an order get its stock? It reads `OrderPlaced`, `OrderConfirmed` and
`OrderCancelled` from `orders.events.v1` and writes `InventoryReserved`, `InventoryRejected` and
`InventoryReleased` to `inventory.events.v1`. It owns one PostgreSQL database.

Every rule below has a test with the same number in [conformance](../conformance). A rule without a
test is a wish, so there are none here.

## 1. Data

1.1 The tables, constraints, indexes and enums are those in [schema.json](schema.json). Any
implementation can open a database that another one has created.

## 2. HTTP

2.1 `PUT /stock/{sku}` with `{"available": n}` sets a level, `GET /stock/{sku}` reads it.
2.2 An unknown product, route or method is a 404 with `statusCode` and `message` in JSON.
2.3 A level is a whole number from 0 to 1000000, also written as `7.0` or `1e3`, sent as `application/json`; anything else is a 400
and changes nothing.
2.4 Field names are matched literally: `Available` is not `available`.
2.5 A SKU has at most 64 characters, a body at most 100 kB.
2.6 `GET /health/live` answers as long as the process does. `GET /health` answers 200 only when the
database does too and the consumer has joined its group.
2.7 `GET /docs-json` returns an OpenAPI document.
2.8 `GET /metrics` counts requests by route template, never by path.

Not specified: a path with a trailing slash, a double slash or capital letters, and a compressed body.
The frameworks differ there, and no client of the platform sends one.

## 3. Messages

3.1 Accepted: unknown fields whatever is in them, a malformed `traceparent`, whole numbers written as `1.0` or `1e3`, a
field given twice (the last one counts), white space around the message.
3.2 Refused: whatever breaks the contract, from a missing price to a UUID without hyphens. The
message goes to `orders.events.v1.dlq` at once and unchanged, with the reason in its headers.
3.3 An answer has the envelope of the platform, a random UUID, a UTC timestamp with milliseconds and
the headers `event-type` and `event-id`.
3.4 The key is the order id, and its partition is the one Kafka's Java client would choose.
3.5 Two implementations accept and refuse the same messages. The test makes up thousands of damaged
ones and compares. Not specified: an event of another service on this topic, and text that is not
valid Unicode in a field that is used.

## 4. Reservations

4.1 200 orders for 10 units reserve exactly 10.
4.2 All lines of an order are taken or none. The rejection names the first missing product and says
`out_of_stock` or `unknown_sku`.
4.3 Stock rows are locked in the byte order of their SKU, so orders that share products cannot
deadlock.
4.4 A message delivered again changes nothing and is counted.
4.5 A cancellation gives the stock back once. After a confirmation it gives nothing back, and a
confirmation after a cancellation changes nothing.

## 5. Trouble

5.1 While the database is away the service stays alive, reports that it is not ready and retries for
as long as it takes. No message is given up.
5.2 On SIGTERM it finishes the messages in hand, publishes what it has committed, commits its offsets
and exits with 0. The next instance handles nothing twice.
5.3 After a kill in the middle of its work the next instance finishes it: every order gets one
decision, however often it was published.

## 6. Two at once

6.1 Instances written in different languages share one consumer group and one database, and together
sell exactly the stock.
6.2 They never lock each other's rows crosswise.
6.3 They can replace each other one by one under traffic.
