// Command bench puts load on one inventory service and measures what comes back and what it costs.
// It knows the service only as a container, so it cannot tell which language it is written in.
//
//	bench fill   -brokers B -orders N                             write orders and exit
//	bench drain  -brokers B -container C -orders N                wait for the answers to N waiting orders
//	bench steady -brokers B -container C -rate R -seconds S       send R orders a second, measure latency
//	bench http   -url U     -container C -rate R -seconds S       read stock levels R times a second
//
// The result is one JSON object on standard output.
package main

import (
	"context"
	"encoding/json/v2"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"slices"
	"sync"
	"time"
	"uuid"

	"github.com/twmb/franz-go/pkg/kgo"
)

const (
	orders    = "orders.events.v1"
	inventory = "inventory.events.v1"
	// The answers skipped at the start of a drain, while the service warms up and the consumer group forms.
	warmUp = 0.2
	// Long enough for the slowest service; without a limit a crashed one would be waited for forever.
	drainLimit = 5 * time.Minute
)

var (
	brokers   = flag.String("brokers", "", "address of Kafka")
	container = flag.String("container", "", "container of the service")
	url       = flag.String("url", "", "address of the service")
	number    = flag.Int("orders", 0, "how many orders")
	rate      = flag.Int("rate", 0, "requests or orders a second")
	seconds   = flag.Int("seconds", 0, "how long to measure")
	products  = flag.Int("products", 500, "how many products the orders choose from")
)

func main() {
	if len(os.Args) < 2 {
		fail(fmt.Errorf("name a command: fill, drain, steady or http"))
	}
	command := os.Args[1]
	if err := flag.CommandLine.Parse(os.Args[2:]); err != nil {
		fail(err)
	}
	ctx := context.Background()
	var result any
	var err error
	switch command {
	case "fill":
		err = fill(ctx)
	case "drain":
		result, err = drain(ctx)
	case "steady":
		result, err = steady(ctx)
	case "http":
		result, err = reads(ctx)
	default:
		err = fmt.Errorf("unknown command %q", command)
	}
	if err != nil {
		fail(err)
	}
	if result != nil {
		encoded, err := json.Marshal(result)
		if err != nil {
			fail(err)
		}
		fmt.Println(string(encoded))
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, "bench:", err)
	os.Exit(1)
}

func client(options ...kgo.Opt) (*kgo.Client, error) {
	return kgo.NewClient(append(options, kgo.SeedBrokers(*brokers), kgo.ProducerLinger(0))...)
}

// order is one of the platform's OrderPlaced events: three lines of different products.
func order() *kgo.Record {
	id := uuid.NewV4().String()
	type item struct {
		SKU            string `json:"sku"`
		Quantity       int    `json:"quantity"`
		UnitPriceCents int    `json:"unitPriceCents"`
	}
	items := make([]item, 3)
	for i, n := range rand.Perm(*products)[:3] {
		items[i] = item{fmt.Sprintf("bench-%04d", n), 1, 1000}
	}
	value, err := json.Marshal(map[string]any{
		"id": uuid.NewV4().String(), "type": "OrderPlaced", "version": 1, "key": id, "source": "orders",
		"occurredAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		"payload":    map[string]any{"orderId": id, "customerId": "bench", "items": items, "totalCents": 3000},
	})
	if err != nil {
		fail(err)
	}
	return &kgo.Record{Topic: orders, Key: []byte(id), Value: value}
}

func fill(ctx context.Context) error {
	c, err := client()
	if err != nil {
		return err
	}
	defer c.Close()
	records := make([]*kgo.Record, *number)
	for i := range records {
		records[i] = order()
	}
	return c.ProduceSync(ctx, records...).FirstErr()
}

type drained struct {
	Orders         int     `json:"orders"`
	Seconds        float64 `json:"seconds"`
	PerSecond      float64 `json:"perSecond"`
	CPUMillisecond float64 `json:"cpuMsPerOrder"`
	MemoryMB       float64 `json:"peakMemoryMB"`
}

// drain starts before the service does and follows its answers until the last one.
func drain(ctx context.Context) (drained, error) {
	c, err := client(kgo.ConsumeTopics(inventory), kgo.ConsumeResetOffset(kgo.NewOffset().AtEnd()))
	if err != nil {
		return drained{}, err
	}
	defer c.Close()
	skip := int(float64(*number) * warmUp)
	var from time.Time
	var before usage
	usage := watch(ctx)
	waiting, cancel := context.WithTimeout(ctx, drainLimit)
	defer cancel()
	answered := make(map[string]bool, *number) // an answer can arrive twice
	for len(answered) < *number {
		fetches := c.PollFetches(waiting)
		if err := fetches.Err(); err != nil {
			return drained{}, fmt.Errorf("after %d of %d answers: %w", len(answered), *number, err)
		}
		already := len(answered)
		fetches.EachRecord(func(r *kgo.Record) { answered[string(r.Key)] = true })
		if already < skip && len(answered) >= skip {
			from, before = time.Now(), usage.now()
			skip = len(answered)
		}
	}
	elapsed := time.Since(from).Seconds()
	after := usage.now()
	measured := float64(*number - skip)
	return drained{
		Orders: *number - skip, Seconds: elapsed, PerSecond: measured / elapsed,
		CPUMillisecond: (after.cpu - before.cpu).Seconds() * 1000 / measured, MemoryMB: usage.peak(),
	}, nil
}

type paced struct {
	Rate           int     `json:"rate"`
	Sent           int     `json:"sent"`
	Median         float64 `json:"p50Ms"`
	P95            float64 `json:"p95Ms"`
	P99            float64 `json:"p99Ms"`
	Max            float64 `json:"maxMs"`
	CPUMillisecond float64 `json:"cpuMsPerRequest"`
	CPUShare       float64 `json:"cpuShare"`
	MemoryMB       float64 `json:"peakMemoryMB"`
}

// pace calls send at a fixed rate whether or not earlier calls have finished, as users do: a slow
// service then shows up as latency, not as fewer requests. Every latency counts from the moment
// the request was due. The first ten seconds are sent and not measured.
func pace(ctx context.Context, send func(n int, due time.Time)) (from time.Time, begin usage, watcher *watcher) {
	const lead = 10
	watcher = watch(ctx)
	total := (*seconds + lead) * *rate
	started := time.Now()
	for n := range total {
		due := started.Add(time.Duration(n) * time.Second / time.Duration(*rate))
		waitUntil(due)
		if n == lead**rate {
			from, begin = due, watcher.now()
		}
		send(n-lead**rate, due)
	}
	return from, begin, watcher
}

// waitUntil sleeps for most of the time and spins for the rest. Sleep alone wakes up to a
// millisecond late, which would be counted as the latency of the service.
func waitUntil(due time.Time) {
	time.Sleep(time.Until(due) - 2*time.Millisecond)
	for time.Now().Before(due) {
	}
}

func summarize(latencies []time.Duration, begin usage, w *watcher) paced {
	end := w.now()
	slices.Sort(latencies)
	at := func(q float64) float64 {
		return float64(latencies[min(len(latencies)-1, int(q*float64(len(latencies))))].Microseconds()) / 1000
	}
	cpu := (end.cpu - begin.cpu).Seconds()
	return paced{
		Rate: *rate, Sent: len(latencies), Median: at(.5), P95: at(.95), P99: at(.99), Max: at(1),
		CPUMillisecond: cpu * 1000 / float64(len(latencies)), CPUShare: cpu / end.at.Sub(begin.at).Seconds(), MemoryMB: w.peak(),
	}
}

func steady(ctx context.Context) (paced, error) {
	producer, err := client()
	if err != nil {
		return paced{}, err
	}
	defer producer.Close()
	answers, err := client(kgo.ConsumeTopics(inventory), kgo.ConsumeResetOffset(kgo.NewOffset().AtEnd()), kgo.FetchMaxWait(100*time.Millisecond))
	if err != nil {
		return paced{}, err
	}
	defer answers.Close()

	measured := *rate * *seconds
	var mu sync.Mutex
	due := make(map[string]time.Time, measured)
	latencies := make([]time.Duration, 0, measured)
	done := make(chan struct{})
	go func() {
		for {
			fetches := answers.PollFetches(ctx)
			now := time.Now()
			mu.Lock()
			fetches.EachRecord(func(r *kgo.Record) {
				if sent, ok := due[string(r.Key)]; ok {
					delete(due, string(r.Key))
					latencies = append(latencies, now.Sub(sent))
				}
			})
			finished := len(latencies) == measured
			mu.Unlock()
			if finished {
				close(done)
				return
			}
		}
	}()
	time.Sleep(2 * time.Second) // the reader has found the end of the topic
	_, begin, watcher := pace(ctx, func(n int, at time.Time) {
		record := order()
		if n >= 0 {
			mu.Lock()
			due[string(record.Key)] = at
			mu.Unlock()
		}
		producer.Produce(ctx, record, func(_ *kgo.Record, err error) {
			if err != nil {
				fail(err)
			}
		})
	})
	select {
	case <-done:
	case <-time.After(time.Minute):
		mu.Lock()
		defer mu.Unlock()
		return paced{}, fmt.Errorf("%d orders without an answer", len(due))
	}
	return summarize(latencies, begin, watcher), nil
}

func reads(ctx context.Context) (paced, error) {
	transport := &http.Transport{MaxIdleConnsPerHost: 256, MaxConnsPerHost: 256}
	caller := &http.Client{Transport: transport, Timeout: 30 * time.Second}
	latencies := make([]time.Duration, *rate**seconds)
	var group sync.WaitGroup
	_, begin, watcher := pace(ctx, func(n int, due time.Time) {
		sku := fmt.Sprintf("bench-%04d", rand.IntN(*products))
		group.Go(func() {
			response, err := caller.Get(*url + "/stock/" + sku)
			if err != nil {
				fail(err)
			}
			_, _ = io.Copy(io.Discard, response.Body)
			response.Body.Close()
			if response.StatusCode != http.StatusOK {
				fail(fmt.Errorf("GET /stock/%s: %s", sku, response.Status))
			}
			if n >= 0 {
				latencies[n] = time.Since(due)
			}
		})
	})
	group.Wait()
	return summarize(latencies, begin, watcher), nil
}
