package main

import (
	"context"
	"encoding/json/v2"
	"fmt"
	"net"
	"net/http"
	"sync"
	"time"
)

// usage is what a container has consumed since it started.
type usage struct {
	at     time.Time
	cpu    time.Duration
	memory float64 // MB, without the page cache, as docker stats shows it
}

// watcher reads the usage of the service from the Docker API, on demand and twice a second for the
// peak of its memory.
type watcher struct {
	api  *http.Client
	mu   sync.Mutex
	most float64
}

func watch(ctx context.Context) *watcher {
	w := &watcher{api: &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/docker.sock")
		},
	}}}
	go func() {
		for ctx.Err() == nil {
			if u, err := w.read(); err == nil {
				w.mu.Lock()
				w.most = max(w.most, u.memory)
				w.mu.Unlock()
			}
			time.Sleep(500 * time.Millisecond)
		}
	}()
	return w
}

func (w *watcher) read() (usage, error) {
	response, err := w.api.Get("http://docker/containers/" + *container + "/stats?stream=false&one-shot=true")
	if err != nil {
		return usage{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return usage{}, fmt.Errorf("stats of %s: %s", *container, response.Status)
	}
	var stats struct {
		CPU struct {
			Usage struct {
				Total int64 `json:"total_usage"`
			} `json:"cpu_usage"`
		} `json:"cpu_stats"`
		Memory struct {
			Usage int64            `json:"usage"`
			Stats map[string]int64 `json:"stats"`
		} `json:"memory_stats"`
	}
	if err := json.UnmarshalRead(response.Body, &stats); err != nil {
		return usage{}, err
	}
	return usage{time.Now(), time.Duration(stats.CPU.Usage.Total), float64(stats.Memory.Usage-stats.Memory.Stats["inactive_file"]) / (1 << 20)}, nil
}

func (w *watcher) now() usage {
	u, err := w.read()
	if err != nil {
		fail(err)
	}
	return u
}

func (w *watcher) peak() float64 {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.most
}
