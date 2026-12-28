// Command gojson is the deployment's `go.json` trusted foreign binary for
// backend/records.belay (declaration: `foreign trusted go.json (raw: Tainted<String>) -> Row`).
//
// Wire protocol (Belay's foreign harness, one request per process invocation):
//
//	stdin:  {"op":"call","fn":"go.json","args":{"raw":"<JSON record string>"}}\n
//	stdout: {"ok":true,"result":{<field>:<string>, ...}}\n
//	     or {"ok":false,"error":"..."}\n  (plus a diagnostic on stderr, exit 1)
//
// The harness decodes `result` into a Row of plain JSON values (objects become
// Rows, strings become StringValues); it is NOT the dbproto 4-tag i/s/a/b wire.
// The db child receives those StringValues encoded as {"s":"..."} downstream.
//
// Output is deterministic: the field map is marshalled with Go's sorted-key
// encoding and HTML escaping disabled, so identical input yields identical bytes.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
)

// maxRequestBytes bounds one request frame, matching the harness's 1 MiB scale.
const maxRequestBytes = 1 << 20

// tableField is the control field that selects the schema the rest of the
// record is validated against. It mirrors the CLI's per-table JSONL framing:
// every normalized record carries `table` ("records" | "links" | "sessions")
// plus that table's fields. It is consumed for dispatch and never emitted as a
// data field.
const tableField = "table"

// tableSchema is one declared table's field set: required fields must be
// present and string-typed; optional fields (the Records nullable columns) are
// emitted only when present and non-null, which is how a nullable row field
// rides the wire. The spellings are copied verbatim from backend/records.belay
// §2 (docs/design-v1.md).
type tableSchema struct {
	required []string
	optional []string
}

// tableSchemas is the declared-table dispatch for the per-record ingest seam.
// An unknown or missing `table` refuses fail-closed — never a guessed schema.
var tableSchemas = map[string]tableSchema{
	"records": {
		required: []string{"author", "date", "key", "kind", "source_path", "text", "topic"},
		optional: []string{"owner_note", "summary"},
	},
	"links": {
		required: []string{"key", "from_path", "to_path", "rel"},
	},
	"sessions": {
		required: []string{"key", "agent", "date", "summary", "source_path"},
	},
}

type request struct {
	Op   string                     `json:"op"`
	Fn   string                     `json:"fn"`
	Args map[string]json.RawMessage `json:"args"`
}

type response struct {
	OK     bool              `json:"ok"`
	Result map[string]string `json:"result,omitempty"`
	Error  string            `json:"error,omitempty"`
}

func main() {
	frame, err := readFrame(os.Stdin, maxRequestBytes)
	if err != nil {
		fail("protocol: %v", err)
	}
	if err := handle(frame, os.Stdout); err != nil {
		// handle already emitted the protocol error frame; the diagnostic goes
		// to stderr and the process exits non-zero so the harness refuses the
		// call (E_FOREIGN) instead of treating it as a value.
		fmt.Fprintf(os.Stderr, "gojson: %v\n", err)
		os.Exit(1)
	}
}

// readFrame reads one newline-terminated (or EOF-terminated) request frame,
// refusing frames longer than max.
func readFrame(r io.Reader, max int) ([]byte, error) {
	br := bufio.NewReader(io.LimitReader(r, int64(max)+2))
	line, err := br.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if len(line) > max+1 {
		return nil, fmt.Errorf("frame exceeds %d bytes", max)
	}
	line = bytes.TrimSuffix(line, []byte{'\n'})
	line = bytes.TrimSuffix(line, []byte{'\r'})
	if len(bytes.TrimSpace(line)) == 0 {
		return nil, errors.New("no request on stdin")
	}
	return line, nil
}

// handle validates one request frame and writes exactly one response frame.
func handle(frame []byte, out io.Writer) error {
	var req request
	if err := decodeStrict(frame, &req); err != nil {
		return emitError(out, "protocol: invalid request: %v", err)
	}
	if req.Op != "call" {
		return emitError(out, "protocol: unknown op %q", req.Op)
	}
	if req.Fn != "go.json" {
		return emitError(out, "protocol: unexpected fn %q (expected go.json)", req.Fn)
	}
	if len(req.Args) != 1 {
		return emitError(out, "protocol: expected exactly one argument `raw`, got %d", len(req.Args))
	}
	rawArg, ok := req.Args["raw"]
	if !ok {
		return emitError(out, "protocol: missing argument `raw`")
	}
	var raw string
	if err := decodeStrict(rawArg, &raw); err != nil {
		return emitError(out, "go.json: `raw` must be a JSON string")
	}
	fields, err := mapRecord(raw)
	if err != nil {
		return emitError(out, "go.json: %v", err)
	}
	return emit(out, response{OK: true, Result: fields})
}

// decodeStrict decodes one JSON value with no trailing content.
func decodeStrict(data []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("trailing data after JSON value")
	}
	return nil
}

// mapRecord parses the Tainted<String> JSON record and validates it against the
// declared-table schema named by its `table` control field (the per-table
// ingest seam — the three tables live in backend/records.belay). Unknown keys,
// mistyped fields, and an unknown/missing `table` are refused fail-closed; an
// optional field carrying JSON null is omitted, which is how a nullable row
// field rides the wire.
func mapRecord(raw string) (map[string]string, error) {
	var obj map[string]json.RawMessage
	if err := decodeStrict([]byte(raw), &obj); err != nil {
		return nil, fmt.Errorf("record must be a JSON object: %v", err)
	}
	if obj == nil {
		return nil, errors.New("record must be a JSON object, got null")
	}

	tableRaw, ok := obj[tableField]
	if !ok {
		return nil, fmt.Errorf("record is missing the %q control field", tableField)
	}
	table, err := decodeString(tableRaw)
	if err != nil {
		return nil, fmt.Errorf("control field %q must be a string: %v", tableField, err)
	}
	schema, ok := tableSchemas[table]
	if !ok {
		return nil, fmt.Errorf("control field %q names an unknown table %q (want records, links, or sessions)", tableField, table)
	}

	allowed := make(map[string]bool, len(schema.required)+len(schema.optional)+1)
	allowed[tableField] = true
	for _, k := range schema.required {
		allowed[k] = true
	}
	for _, k := range schema.optional {
		allowed[k] = true
	}
	keys := make([]string, 0, len(obj))
	for k := range obj {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !allowed[k] {
			return nil, fmt.Errorf("field %q is not a declared %s field", k, table)
		}
	}

	fields := make(map[string]string, len(obj)-1)
	for _, k := range schema.required {
		v, ok := obj[k]
		if !ok {
			return nil, fmt.Errorf("required field %q is missing", k)
		}
		s, err := decodeString(v)
		if err != nil {
			return nil, fmt.Errorf("required field %q must be a string: %v", k, err)
		}
		fields[k] = s
	}
	for _, k := range schema.optional {
		v, ok := obj[k]
		if !ok || bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
			continue
		}
		s, err := decodeString(v)
		if err != nil {
			return nil, fmt.Errorf("optional field %q must be a string or null: %v", k, err)
		}
		fields[k] = s
	}
	return fields, nil
}

// decodeString decodes exactly one JSON string (rejecting null, numbers, etc.).
func decodeString(raw json.RawMessage) (string, error) {
	// json.Unmarshal of `null` into a string is a no-op success in Go, so the
	// null literal must be rejected explicitly.
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return "", errors.New("null is not a string")
	}
	var s string
	if err := decodeStrict(raw, &s); err != nil {
		return "", err
	}
	return s, nil
}

func emit(out io.Writer, resp response) error {
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	return enc.Encode(resp)
}

// emitError writes the protocol's failure frame and returns the diagnostic used
// for stderr and the non-zero exit.
func emitError(out io.Writer, format string, args ...any) error {
	msg := fmt.Sprintf(format, args...)
	_ = emit(out, response{OK: false, Error: msg})
	return errors.New(msg)
}

func fail(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	_ = emit(os.Stdout, response{OK: false, Error: msg})
	fmt.Fprintf(os.Stderr, "gojson: %s\n", msg)
	os.Exit(1)
}
