package glyphprotocol

import (
	"strings"
	"testing"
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
