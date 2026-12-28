package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func buildBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "gojson")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build gojson: %v\n%s", err, out)
	}
	return bin
}

func runBinary(t *testing.T, bin string, stdin []byte) (stdout, stderr []byte, code int) {
	t.Helper()
	cmd := exec.Command(bin)
	cmd.Stdin = bytes.NewReader(stdin)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	code = 0
	if err != nil {
		var ee *exec.ExitError
		if !errors.As(err, &ee) {
			t.Fatalf("run gojson: %v", err)
		}
		code = ee.ExitCode()
	}
	return outBuf.Bytes(), errBuf.Bytes(), code
}

func TestValidRecordGoldenAndDeterminism(t *testing.T) {
	req, err := os.ReadFile(filepath.Join("testdata", "valid_request.json"))
	if err != nil {
		t.Fatalf("read request fixture: %v", err)
	}
	golden, err := os.ReadFile(filepath.Join("testdata", "valid_response.golden"))
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}

	// Direct handler check.
	var got bytes.Buffer
	if err := handle(req, &got); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if !bytes.Equal(got.Bytes(), golden) {
		t.Fatalf("handler frame differs:\n got: %s\nwant: %s", got.Bytes(), golden)
	}

	// Process check, twice: identical input must produce identical bytes.
	bin := buildBinary(t)
	for i := 0; i < 2; i++ {
		stdout, stderr, code := runBinary(t, bin, req)
		if code != 0 {
			t.Fatalf("valid record exit = %d, stderr = %q", code, stderr)
		}
		if len(stderr) != 0 {
			t.Fatalf("valid record wrote stderr = %q", stderr)
		}
		if !bytes.Equal(stdout, golden) {
			t.Fatalf("stdout differs:\n got: %s\nwant: %s", stdout, golden)
		}
	}
}

func TestOptionalFieldsAndNullOmission(t *testing.T) {
	base := `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p"}`
	baseOut := `{"ok":true,"result":{"author":"a","date":"2026-12-25","key":"k","kind":"n","source_path":"p","text":"x","topic":"t"}}` + "\n"
	withNull := `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p","summary":null,"owner_note":null}`
	withBoth := `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p","summary":"s","owner_note":"n"}`
	bothOut := `{"ok":true,"result":{"author":"a","date":"2026-12-25","key":"k","kind":"n","owner_note":"n","source_path":"p","summary":"s","text":"x","topic":"t"}}` + "\n"

	for _, tc := range []struct {
		name, raw, want string
	}{
		{"absent", base, baseOut},
		{"null", withNull, baseOut},
		{"both", withBoth, bothOut},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got bytes.Buffer
			if err := handle([]byte(makeFrame(t, tc.raw)), &got); err != nil {
				t.Fatalf("handle: %v", err)
			}
			if got.String() != tc.want {
				t.Fatalf("got %q, want %q", got.String(), tc.want)
			}
		})
	}
}

func TestPerTableDispatch(t *testing.T) {
	cases := []struct {
		name, raw, want string
	}{
		{
			"links",
			`{"table":"links","key":"a#b#rel","from_path":"a","to_path":"b","rel":"rel"}`,
			`{"ok":true,"result":{"from_path":"a","key":"a#b#rel","rel":"rel","to_path":"b"}}` + "\n",
		},
		{
			"sessions",
			`{"table":"sessions","key":"p#s1","agent":"ada","date":"2026-12-25","summary":"s","source_path":"p"}`,
			`{"ok":true,"result":{"agent":"ada","date":"2026-12-25","key":"p#s1","source_path":"p","summary":"s"}}` + "\n",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got bytes.Buffer
			if err := handle([]byte(makeFrame(t, tc.raw)), &got); err != nil {
				t.Fatalf("handle: %v", err)
			}
			if got.String() != tc.want {
				t.Fatalf("got %q, want %q", got.String(), tc.want)
			}
		})
	}
}

func makeFrame(t *testing.T, raw string) string {
	t.Helper()
	b, err := json.Marshal(request{
		Op:   "call",
		Fn:   "go.json",
		Args: map[string]json.RawMessage{"raw": mustJSONString(t, raw)},
	})
	if err != nil {
		t.Fatalf("marshal frame: %v", err)
	}
	return string(b) + "\n"
}

func mustJSONString(t *testing.T, s string) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatalf("marshal string: %v", err)
	}
	return b
}

func TestMalformedFailClosed(t *testing.T) {
	bin := buildBinary(t)
	valid := `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p"}`

	cases := []struct {
		name, stdin, diagnostic string
	}{
		{"no-stdin", "", "no request on stdin"},
		{"bad-frame", "not json\n", "invalid request"},
		{"unknown-op", `{"op":"other","fn":"go.json","args":{"raw":"` + escape(valid) + `"}}`, "unknown op"},
		{"wrong-fn", `{"op":"call","fn":"go.other","args":{"raw":"` + escape(valid) + `"}}`, "unexpected fn"},
		{"missing-raw", `{"op":"call","fn":"go.json","args":{}}`, "expected exactly one argument"},
		{"non-string-raw", `{"op":"call","fn":"go.json","args":{"raw":123}}`, "must be a JSON string"},
		{"extra-arg", `{"op":"call","fn":"go.json","args":{"raw":"` + escape(valid) + `","x":1}}`, "exactly one argument"},
		{"raw-not-object", makeFrame(t, `[1,2]`), "record must be a JSON object"},
		{"raw-null", makeFrame(t, `null`), "record must be a JSON object"},
		{"raw-invalid-json", makeFrame(t, `{bad`), "record must be a JSON object"},
		{"raw-trailing", makeFrame(t, valid+` {}`), "record must be a JSON object"},
		{"missing-table", makeFrame(t, `{"key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p"}`), "missing the \"table\" control field"},
		{"unknown-table", makeFrame(t, `{"table":"bogus","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p"}`), "unknown table \"bogus\""},
		{"missing-required", makeFrame(t, `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x"}`), "required field \"source_path\" is missing"},
		{"null-required", makeFrame(t, `{"table":"records","key":null,"kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p"}`), "required field \"key\" must be a string"},
		{"int-required", makeFrame(t, `{"table":"records","key":7,"kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p"}`), "required field \"key\" must be a string"},
		{"unknown-field", makeFrame(t, `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p","smuggled":1}`), "field \"smuggled\" is not a declared records field"},
		{"bad-optional", makeFrame(t, `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p","summary":7}`), "optional field \"summary\" must be a string or null"},
		{"bad-owner-note", makeFrame(t, `{"table":"records","key":"k","kind":"n","topic":"t","date":"2026-12-25","author":"a","text":"x","source_path":"p","owner_note":[]}`), "optional field \"owner_note\" must be a string or null"},
		{"links-missing-required", makeFrame(t, `{"table":"links","key":"a#b#rel","from_path":"a","to_path":"b"}`), "required field \"rel\" is missing"},
		{"sessions-unknown-field", makeFrame(t, `{"table":"sessions","key":"p#s1","agent":"ada","date":"2026-12-25","summary":"s","source_path":"p","smuggled":1}`), "field \"smuggled\" is not a declared sessions field"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stdout, stderr, code := runBinary(t, bin, []byte(tc.stdin))
			if code == 0 {
				t.Fatalf("expected nonzero exit, got 0 (stdout %q)", stdout)
			}
			if !strings.Contains(string(stderr), tc.diagnostic) {
				t.Fatalf("stderr = %q, want diagnostic %q", stderr, tc.diagnostic)
			}
			var resp response
			if err := json.Unmarshal(stdout, &resp); err != nil || resp.OK || resp.Error == "" {
				t.Fatalf("stdout = %q, want protocol error frame (decode err %v)", stdout, err)
			}
		})
	}
}

func escape(s string) string {
	b, _ := json.Marshal(s)
	return string(b[1 : len(b)-1])
}
