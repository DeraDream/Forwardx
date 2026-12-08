package api

import (
	"fmt"
	"strconv"
	"strings"
)

// A generated subscription must update from itself, not from an imported
// template's managed URL (or the old generator's scheme-less URL). Keep native
// refresh/strict options, and emit exactly one directive as the first line.
func surgeManagedConfig(profile, updateURL string) string {
	interval, strict := 86400, false
	lines := strings.Split(strings.TrimPrefix(profile, "\uFEFF"), "\n")
	body := make([]string, 0, len(lines))
	for _, line := range lines {
		fields := strings.Fields(line)
		if len(fields) == 0 || fields[0] != "#!MANAGED-CONFIG" {
			body = append(body, line)
			continue
		}
		for _, field := range fields[1:] {
			key, value, ok := strings.Cut(field, "=")
			if !ok {
				continue
			}
			switch key {
			case "interval":
				if parsed, err := strconv.Atoi(value); err == nil && parsed >= 0 {
					interval = parsed
				}
			case "strict":
				if value == "true" || value == "false" {
					strict = value == "true"
				}
			}
		}
	}
	return fmt.Sprintf("#!MANAGED-CONFIG %s interval=%d strict=%t\n%s", updateURL, interval, strict, strings.Join(body, "\n"))
}
