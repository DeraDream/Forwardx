package main

import (
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type diskVolume struct {
	Mount string `json:"mount"`
	Used  uint64 `json:"used"`
	Total uint64 `json:"total"`
	Usage int    `json:"usage"`
}

// GNU df without path arguments omits duplicate/bind mounts. Only include
// device-backed local data volumes, not EFI, loop images or NAS aggregate views.
func parseDiskVolumes(out string) []diskVolume {
	volumes := make([]diskVolume, 0)
	seen := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 5 || !strings.HasPrefix(f[0], "/dev/") || strings.HasPrefix(f[0], "/dev/loop") || seen[f[0]] {
			continue
		}
		// The target is the final column and can contain spaces.
		rest := line
		for _, field := range f[:4] {
			rest = strings.TrimLeft(rest, " \t")[len(field):]
		}
		mount := strings.TrimLeft(rest, " \t")
		if !strings.HasPrefix(mount, "/") || mount == "/" || mount == "/boot" || strings.HasPrefix(mount, "/boot/") || len(mount) > 512 {
			continue
		}
		total, e1 := strconv.ParseUint(f[1], 10, 64)
		used, e2 := strconv.ParseUint(f[2], 10, 64)
		usage, e3 := strconv.Atoi(strings.TrimSuffix(f[3], "%"))
		if e1 != nil || e2 != nil || e3 != nil || total == 0 || used > total || usage < 0 || usage > 100 {
			continue
		}
		seen[f[0]] = true
		volumes = append(volumes, diskVolume{mount, used, total, usage})
		if len(volumes) == 64 {
			break
		}
	}
	sort.Slice(volumes, func(i, j int) bool {
		if volumes[i].Usage == volumes[j].Usage {
			return volumes[i].Mount < volumes[j].Mount
		}
		return volumes[i].Usage > volumes[j].Usage
	})
	return volumes
}

var volumeCache struct {
	sync.Mutex
	checked time.Time
	volumes []diskVolume
}

func reportDiskVolumes(payload map[string]any) {
	if iptablesOnlyBuild {
		return
	}
	volumeCache.Lock()
	defer volumeCache.Unlock()
	if time.Since(volumeCache.checked) >= time.Minute {
		out, err := commandOutputWithTimeout(3*time.Second, "df", "-l", "-B1", "--output=source,size,used,pcent,target")
		volumeCache.volumes = nil
		if err == nil {
			volumeCache.volumes = parseDiskVolumes(string(out))
		}
		volumeCache.checked = time.Now()
	}
	if volumeCache.volumes != nil {
		payload["diskVolumes"] = volumeCache.volumes
	}
}
