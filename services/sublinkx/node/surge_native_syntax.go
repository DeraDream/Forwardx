package node

import "strings"

// Commas inside quoted parameters, escaped strings and logical expressions are
// data, not policy/parameter separators. Also used by the legacy Loon helpers.
func splitNativeSurgeCSV(value string) []string {
	var items []string
	start, depth := 0, 0
	var quote byte
	escaped := false
	appendItem := func(end int) {
		if item := strings.TrimSpace(value[start:end]); item != "" {
			items = append(items, item)
		}
	}
	for index := 0; index < len(value); index++ {
		char := value[index]
		if escaped {
			escaped = false
			continue
		}
		if char == '\\' {
			escaped = true
			continue
		}
		if quote != 0 {
			if char == quote {
				quote = 0
			}
			continue
		}
		switch char {
		case '\'', '"':
			quote = char
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				appendItem(index)
				start = index + 1
			}
		}
	}
	appendItem(len(value))
	return items
}

func splitSurgeInlineComment(line string) (string, string) {
	var quote byte
	escaped := false
	for index := 0; index < len(line); index++ {
		char := line[index]
		if escaped {
			escaped = false
			continue
		}
		if char == '\\' {
			escaped = true
			continue
		}
		if quote != 0 {
			if char == quote {
				quote = 0
			}
			continue
		}
		if char == '\'' || char == '"' {
			quote = char
			continue
		}
		if index != 0 && line[index-1] != ' ' && line[index-1] != '\t' {
			continue
		}
		if char == '#' || char == ';' || (char == '/' && index+1 < len(line) && line[index+1] == '/') {
			return strings.TrimRight(line[:index], " \t"), line[index:]
		}
	}
	return line, ""
}
