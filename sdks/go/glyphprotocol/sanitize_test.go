package glyphprotocol

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"golang.org/x/text/unicode/norm"
)

type kindRanges struct {
	kind   string
	ranges [][2]rune
}

var sanitizeRangeSpec = []kindRanges{
	{"unicode-tags", [][2]rune{{0xE0000, 0xE007F}}},
	{"zero-width", [][2]rune{
		{0x00AD, 0x00AD}, {0x034F, 0x034F}, {0x115F, 0x1160}, {0x17B4, 0x17B5},
		{0x180B, 0x180F}, {0x200B, 0x200D}, {0x2060, 0x2065}, {0x206A, 0x206F},
		{0x3164, 0x3164}, {0xFE00, 0xFE0F}, {0xFEFF, 0xFEFF}, {0xFFA0, 0xFFA0},
		{0xFFF0, 0xFFFB}, {0x1BCA0, 0x1BCA3}, {0x1D173, 0x1D17A}, {0xE0080, 0xE0FFF},
	}},
	{"bidi-override", [][2]rune{{0x061C, 0x061C}, {0x200E, 0x200F}, {0x202A, 0x202E}, {0x2066, 0x2069}}},
	{"control-char", [][2]rune{{0x00, 0x08}, {0x0B, 0x0C}, {0x0E, 0x1F}, {0x7F, 0x9F}}},
}

func sanitizeStr(t *testing.T, s string) (string, []SanitizationFinding) {
	t.Helper()
	res := Sanitize(s)
	out, ok := res.Value.(string)
	if !ok {
		t.Fatalf("value is not a string: %T", res.Value)
	}
	return out, res.Report.Findings
}

func inSomeRange(r rune) bool {
	for _, k := range sanitizeRangeSpec {
		for _, rg := range k.ranges {
			if r >= rg[0] && r <= rg[1] {
				return true
			}
		}
	}
	return false
}

func TestSanitizeRangeEndpointsStripped(t *testing.T) {
	for _, k := range sanitizeRangeSpec {
		for _, rg := range k.ranges {
			for _, cp := range []rune{rg[0], rg[1]} {
				in := "a" + string(cp) + "b"
				out, f := sanitizeStr(t, in)
				if out != "ab" {
					t.Errorf("U+%04X: got %q, want ab", cp, out)
				}
				if len(f) != 1 || f[0].Kind != k.kind || f[0].Count != 1 {
					t.Errorf("U+%04X: findings %+v, want one %s x1", cp, f, k.kind)
				}
			}
		}
	}
}

func TestSanitizeRangeNeighboursKept(t *testing.T) {
	for _, k := range sanitizeRangeSpec {
		for _, rg := range k.ranges {
			for _, cp := range []rune{rg[0] - 1, rg[1] + 1} {
				if cp < 0 || inSomeRange(cp) {
					continue
				}
				// Skip neighbours that NFKC would rewrite; they are not "kept" verbatim.
				in := "a" + string(cp) + "b"
				out, f := sanitizeStr(t, in)
				for _, fi := range f {
					if fi.Kind != "nfkc-normalized" {
						t.Errorf("U+%04X: unexpected finding %+v", cp, fi)
					}
				}
				if len(f) == 0 && out != in {
					t.Errorf("U+%04X: changed without finding", cp)
				}
				if len(f) == 0 && !strings.ContainsRune(out, cp) {
					t.Errorf("U+%04X: removed", cp)
				}
			}
		}
	}
}

func TestSanitizeWhitespaceControlsKept(t *testing.T) {
	in := "a\tb\nc\rd"
	out, f := sanitizeStr(t, in)
	if out != in || len(f) != 0 {
		t.Errorf("got %q %+v", out, f)
	}
}

func TestSanitizeEmojiVariationSelectors(t *testing.T) {
	var b strings.Builder
	b.WriteRune(0x1F600)
	for cp := rune(0xE0100); cp <= 0xE01EF; cp++ {
		b.WriteRune(cp)
	}
	out, f := sanitizeStr(t, b.String())
	if out != string(rune(0x1F600)) {
		t.Errorf("got %q", out)
	}
	if len(f) != 1 || f[0].Kind != "zero-width" || f[0].Count != 240 {
		t.Errorf("findings %+v", f)
	}
}

func TestSanitizeHangulFillers(t *testing.T) {
	for _, cp := range []rune{0x3164, 0xFFA0} {
		out, f := sanitizeStr(t, "x"+string(cp)+"y")
		if out != "xy" {
			t.Errorf("U+%04X: got %q", cp, out)
		}
		if len(f) != 1 || f[0].Kind != "zero-width" {
			t.Errorf("U+%04X: findings %+v", cp, f)
		}
	}
}

func TestSanitizeFindingOrderAndCounts(t *testing.T) {
	in := string([]rune{0xE0041, 0xE0042, 0x200B, 0x200E, 0x01, 0xFB01})
	out, f := sanitizeStr(t, in)
	if out != "fi" {
		t.Errorf("got %q", out)
	}
	want := []SanitizationFinding{
		{"", "bidi-override", 1}, {"", "control-char", 1}, {"", "nfkc-normalized", 1},
		{"", "unicode-tags", 2}, {"", "zero-width", 1},
	}
	if len(f) != len(want) {
		t.Fatalf("findings %+v", f)
	}
	for i := range want {
		if f[i] != want[i] {
			t.Errorf("finding %d: %+v want %+v", i, f[i], want[i])
		}
	}
}

func TestSanitizeNFKCCountsPerCodePoint(t *testing.T) {
	// Three ligature code points, one untouched letter.
	in := string([]rune{0xFB01, 'a', 0xFB02, 0xFB03})
	_, f := sanitizeStr(t, in)
	if len(f) != 1 || f[0].Kind != "nfkc-normalized" || f[0].Count != 3 {
		t.Errorf("findings %+v", f)
	}
}

func TestSanitizeIdempotent(t *testing.T) {
	var rs []rune
	for _, k := range sanitizeRangeSpec {
		for _, rg := range k.ranges {
			rs = append(rs, 'a', rg[0], rg[1])
		}
	}
	rs = append(rs, 0xFB01, 0x3164, 0xFFA0, 0x1F600, 0xE0100)
	first := Sanitize(string(rs))
	second := Sanitize(first.Value)
	if second.Report.Modified || len(second.Report.Findings) != 0 {
		t.Errorf("second pass modified: %+v", second.Report)
	}
	if second.Value != first.Value {
		t.Errorf("value changed on second pass")
	}
}

// --- Step 0: invalid UTF-8 and unpaired surrogates (spec/protocol.md §8.3) ---
// Every input is built from byte escapes and code points, so this file holds
// no invalid UTF-8 and no invisible characters.

const replacement = "\ufffd"

// wtf8 encodes a surrogate half the way WTF-8/CESU-8 would (ED A0-BF xx):
// three bytes that are not valid UTF-8, the closest a Go string gets to a
// lone surrogate.
func wtf8(u rune) string {
	return string([]byte{0xED, byte(0x80 | (u>>6)&0x3F), byte(0x80 | u&0x3F)})
}

func kindOf(r rune) string {
	for _, k := range sanitizeRangeSpec {
		for _, rg := range k.ranges {
			if r >= rg[0] && r <= rg[1] {
				return k.kind
			}
		}
	}
	return ""
}

func TestSanitizeInvalidUTF8BecomesReplacementPerByte(t *testing.T) {
	cases := []struct{ in, want string }{
		{"a\xffb", "a" + replacement + "b"},
		{"a\xe2\x82b", "a" + strings.Repeat(replacement, 2) + "b"},     // truncated sequence
		{"a\xed\xa0\x80b", "a" + strings.Repeat(replacement, 3) + "b"}, // encoded D800
		{"\x80", replacement},
		{"ok" + replacement, "ok" + replacement}, // a real U+FFFD is kept
	}
	for _, c := range cases {
		out, f := sanitizeStr(t, c.in)
		if out != c.want {
			t.Errorf("%q: got %q, want %q", c.in, out, c.want)
		}
		// Not a finding: encoding/json does the same replacement while
		// decoding, before Sanitize could count it.
		if len(f) != 0 {
			t.Errorf("%q: findings %+v, want none", c.in, f)
		}
	}
}

// The reported bypass, through encoding/json: the unpaired escapes are
// U+FFFD by the time Sanitize runs, and the report matches the TypeScript and
// Python SDKs (shared vector lone-surrogates-joined-by-removal).
func TestSanitizeJSONUnpairedSurrogates(t *testing.T) {
	raw := `{"text":"Hi\udb40\u200b\udc49\udb40\u202e\udc4e"}`
	var v any
	if err := json.Unmarshal([]byte(raw), &v); err != nil {
		t.Fatal(err)
	}
	first := Sanitize(v)
	got := first.Value.(map[string]any)["text"]
	if want := "Hi" + strings.Repeat(replacement, 4); got != want {
		t.Errorf("got %q, want %q", got, want)
	}
	want := []SanitizationFinding{{"/text", "bidi-override", 1}, {"/text", "zero-width", 1}}
	if !reflect.DeepEqual(first.Report.Findings, want) {
		t.Errorf("findings %+v, want %+v", first.Report.Findings, want)
	}
	if second := Sanitize(first.Value); second.Report.Modified {
		t.Errorf("second pass modified: %+v", second.Report)
	}
}

// Brute force over encoded surrogate halves around every strippable BMP code
// point: every high half with 4 spread-out low halves and every low half
// with 4 spread-out high halves (the full grid is in the differential fuzz;
// in Go every byte of an encoded half is invalid on its own, so the value of
// the other half hardly matters). Removing the code point between them must
// never yield a new code point.
func TestSanitizeEncodedHalvesAroundStrippable(t *testing.T) {
	var bmp []rune
	for _, k := range sanitizeRangeSpec {
		for _, rg := range k.ranges {
			for r := rg[0]; r <= rg[1] && r <= 0xFFFF; r++ {
				bmp = append(bmp, r)
			}
		}
	}
	spread := []rune{0x000, 0x155, 0x2AA, 0x3FF}
	check := func(label string, pairs [][2]rune, c rune) {
		var b strings.Builder
		for _, p := range pairs {
			b.WriteString(wtf8(p[0]))
			b.WriteRune(c)
			b.WriteString(wtf8(p[1]))
		}
		out, f := sanitizeStr(t, b.String())
		if out != strings.Repeat(replacement, 6*len(pairs)) {
			t.Fatalf("%s U+%04X: output is not all U+FFFD", label, c)
		}
		want := []SanitizationFinding{{"", kindOf(c), len(pairs)}}
		if !reflect.DeepEqual(f, want) {
			t.Fatalf("%s U+%04X: findings %+v, want %+v", label, c, f, want)
		}
		if again := Sanitize(out); again.Report.Modified {
			t.Fatalf("%s U+%04X: second pass modified", label, c)
		}
	}
	for _, c := range bmp {
		var byHigh, byLow [][2]rune
		for a := rune(0); a < 0x400; a++ {
			for _, s := range spread {
				byHigh = append(byHigh, [2]rune{0xD800 + a, 0xDC00 + s})
				byLow = append(byLow, [2]rune{0xD800 + s, 0xDC00 + a})
			}
		}
		check("every high", byHigh, c)
		check("every low", byLow, c)
	}
}

func TestSanitizeMapKeysMadeValid(t *testing.T) {
	in := map[string]any{
		"k\xff": "a\u200bb",
		"\xfe":  "x\u200b",
		"\xff":  "y\u00ad",
	}
	for i := 0; i < 20; i++ { // map order is random; the result must not be
		res := Sanitize(in)
		// "\xfe" and "\xff" both become U+FFFD; keys are visited in byte
		// order, so "\xff" (the later one) wins.
		wantValue := map[string]any{"k" + replacement: "ab", replacement: "y"}
		if !reflect.DeepEqual(res.Value, wantValue) {
			t.Fatalf("value %q, want %q", res.Value, wantValue)
		}
		want := []SanitizationFinding{{"/k" + replacement, "zero-width", 1}, {"/" + replacement, "zero-width", 1}}
		if !reflect.DeepEqual(res.Report.Findings, want) {
			t.Fatalf("findings %+v, want %+v", res.Report.Findings, want)
		}
	}
}

func TestSanitizeFindingPathsInCodePointOrder(t *testing.T) {
	zw := "a\u200bb"
	lrm := string(rune(0x200E))
	res := Sanitize(map[string]any{
		string(rune(0x1F600)):       zw,
		string(rune(0xFF76)):        zw,
		"z" + string(rune(0x10000)): lrm,
		"z" + string(rune(0xFFFC)):  lrm,
		"z" + string(rune(0xD7FF)):  lrm,
		"z":                         lrm,
	})
	var got []string
	for _, f := range res.Report.Findings {
		got = append(got, f.Path)
	}
	want := []string{
		"/z", "/z" + string(rune(0xD7FF)), "/z" + string(rune(0xFFFC)), "/z" + string(rune(0x10000)),
		"/" + string(rune(0xFF76)), "/" + string(rune(0x1F600)),
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("paths %q, want %q", got, want)
	}
}

// x/text's norm package applies the Stream-Safe Text Format: after 30
// non-starters it inserts U+034F, which is in the strip table and blocks
// reordering. Sanitize must produce full NFKC instead, as TypeScript and
// Python do (spec/protocol.md §8.3), and stay idempotent.
func TestSanitizeLongCombiningRuns(t *testing.T) {
	acute := strings.Repeat("́", 31)
	cases := []struct {
		in, want string
		modified bool
	}{
		{"b" + acute, "b" + acute, false},
		{"e" + acute, "é" + strings.Repeat("́", 30), true},
		{"a" + strings.Repeat("́", 30) + "̖", "á̖" + strings.Repeat("́", 29), true},
		{"a" + acute + "̣", "ạ" + acute, true},
		{strings.Repeat("́", 40), strings.Repeat("́", 40), false},
		{"가" + strings.Repeat("̈", 33) + "ᆨ", "가" + strings.Repeat("̈", 33) + "ᆨ", false},
		{"ﬁ" + strings.Repeat("̈", 35) + "Ａ", "fï" + strings.Repeat("̈", 34) + "A", true},
	}
	for i, c := range cases {
		got, findings := sanitizeStr(t, c.in)
		if got != c.want {
			t.Errorf("case %d: got %+q, want %+q", i, got, c.want)
		}
		if strings.ContainsRune(got, 0x034F) {
			t.Errorf("case %d: output contains U+034F", i)
		}
		if (len(findings) > 0) != c.modified {
			t.Errorf("case %d: findings %v, want modified=%v", i, findings, c.modified)
		}
		again, f2 := sanitizeStr(t, got)
		if again != got || len(f2) != 0 {
			t.Errorf("case %d: not idempotent: %+q %v", i, again, f2)
		}
	}
}

// nfkcUnbounded must equal x/text's NFKC wherever the stream-safe limit does
// not apply: every code point alone, and many short mixed sequences.
func TestNFKCUnboundedMatchesXTextOnShortInput(t *testing.T) {
	for r := rune(0); r <= 0x10FFFF; r++ {
		if r >= 0xD800 && r <= 0xDFFF {
			continue
		}
		s := string(r)
		if got, want := nfkcUnbounded(s), norm.NFKC.String(s); got != want {
			t.Fatalf("U+%04X: got %+q, want %+q", r, got, want)
		}
	}
	pool := []rune{
		'a', 'e', 'o', 'A', ' ', 0x00E9, 0x0300, 0x0301, 0x0308, 0x0316, 0x0323, 0x0327, 0x0345,
		0x05B0, 0x05B4, 0x0591, 0x0B47, 0x0B3E, 0x0B57, 0x0CC6, 0x0CC2, 0x0CD5, 0x0F71, 0x0F72,
		0x0F73, 0x0F80, 0x1100, 0x1161, 0x11A8, 0xAC00, 0x3099, 0x309A, 0x304B, 0x30AB, 0x1E9B,
		0x212B, 0x2126, 0xFB01, 0xFF21, 0x1D15E, 0x1D165, 0x1D16D, 0x0344, 0x0F77, 0x1FBF, 0x0CCB,
	}
	seed := uint32(20261214)
	next := func() uint32 {
		seed ^= seed << 13
		seed ^= seed >> 17
		seed ^= seed << 5
		return seed
	}
	for n := 0; n < 200000; n++ {
		l := int(next()%8) + 1
		rs := make([]rune, l)
		for i := range rs {
			rs[i] = pool[next()%uint32(len(pool))]
		}
		s := string(rs)
		if got, want := nfkcUnbounded(s), norm.NFKC.String(s); got != want {
			t.Fatalf("%+q: got %+q, want %+q", s, got, want)
		}
	}
}
