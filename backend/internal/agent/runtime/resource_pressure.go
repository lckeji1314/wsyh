package runtime

import (
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type pressureSample struct {
	at               time.Time
	available, total uint64
	busy, ticks      uint64
	cpuQuota         float64
}

// Windows supplies its native memory/cpu counters in directories_windows.go.
// Unknown platforms keep normal admission and never start speculative work.
var readPressure = linuxPressure

func pressureNumber(path string) uint64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n, _ := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
	return n
}
func pressureKey(text, key string) uint64 {
	for line := range strings.SplitSeq(text, "\n") {
		parts := strings.Fields(line)
		if len(parts) >= 2 && parts[0] == key {
			n, _ := strconv.ParseUint(parts[1], 10, 64)
			return n
		}
	}
	return 0
}

func linuxPressure() pressureSample {
	if runtime.GOOS != "linux" {
		return pressureSample{}
	}
	sample := pressureSample{at: time.Now()}
	data, _ := os.ReadFile("/proc/meminfo")
	mem := string(data)
	sample.total = pressureKey(mem, "MemTotal:") * 1024
	sample.available = pressureKey(mem, "MemAvailable:") * 1024
	if limit := pressureNumber("/sys/fs/cgroup/memory.max"); limit > 0 && limit <= sample.total {
		used := pressureNumber("/sys/fs/cgroup/memory.current")
		sample.total = limit
		if used == 0 {
			sample.available = 0
		} else {
			sample.available = min(sample.available, limit-min(limit, used))
		}
	}
	quota, _ := os.ReadFile("/sys/fs/cgroup/cpu.max")
	if raw := strings.Fields(string(quota)); len(raw) == 2 {
		ceiling, _ := strconv.ParseFloat(raw[0], 64)
		period, _ := strconv.ParseFloat(raw[1], 64)
		if ceiling > 0 && period > 0 {
			cpu, err := os.ReadFile("/sys/fs/cgroup/cpu.stat")
			if err != nil {
				return sample
			}
			sample.cpuQuota = ceiling / period
			sample.busy = pressureKey(string(cpu), "usage_usec")
			return sample
		}
	}
	cpu, _ := os.ReadFile("/proc/stat")
	first, _, _ := strings.Cut(string(cpu), "\n")
	if fields := strings.Fields(first); len(fields) >= 5 && fields[0] == "cpu" {
		for i, v := range fields[1:min(len(fields), 9)] {
			ticks, _ := strconv.ParseUint(v, 10, 64)
			sample.ticks += ticks
			if i != 3 && i != 4 {
				sample.busy += ticks
			}
		}
	}
	return sample
}

type pressureTracker struct {
	last                 pressureSample
	high, low, reduction int
	available            bool
}

func (p *pressureTracker) observe(g *agentProcessGate) {
	g.mu.Lock()
	limit := g.limit
	g.mu.Unlock()
	p.update(readPressure(), limit)
}

func (p *pressureTracker) update(now pressureSample, limit int) {
	prev := p.last
	p.last = now
	p.available = false
	if now.total == 0 || prev.at.IsZero() || now.busy < prev.busy {
		return
	}
	var elapsed float64
	switch {
	case now.cpuQuota > 0 && prev.cpuQuota == now.cpuQuota:
		elapsed = float64(now.at.Sub(prev.at).Microseconds()) * now.cpuQuota
	case now.ticks > prev.ticks:
		elapsed = float64(now.ticks - prev.ticks)
	}
	if elapsed <= 0 {
		return
	}
	use := float64(now.busy-prev.busy) / elapsed
	p.available = use < 0.90 && now.available >= max(uint64(512<<20), now.total*15/100)
	switch {
	case !p.available:
		p.high++
		p.low = 0
		if p.high >= 2 {
			p.reduction = min(max(0, limit-1), p.reduction+1)
			p.high = 0
		}
	case use < 0.75 && now.available > max(uint64(640<<20), now.total/5):
		p.low++
		p.high = 0
		if p.low >= 3 {
			p.reduction = max(0, p.reduction-1)
			p.low = 0
		}
	default:
		p.low, p.high = 0, 0
	}
}
func (p *pressureTracker) adjustment(limit int) int { return min(max(0, limit-1), p.reduction) }
