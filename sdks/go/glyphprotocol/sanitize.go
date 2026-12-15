package glyphprotocol

import (
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// SanitizationFinding mirrors @glyphp/types.SanitizationFinding.
type SanitizationFinding struct {
	Path  string `json:"path"`
	Kind  string `json:"kind"`
	Count int    `json:"count"`
}

// SanitizationReport mirrors @glyphp/types.Sanitization.
type SanitizationReport struct {
	Modified bool                  `json:"modified"`
	Findings []SanitizationFinding `json:"findings"`
}

// SanitizeResult is the return value of Sanitize.
type SanitizeResult struct {
	Value  any                `json:"value"`
	Report SanitizationReport `json:"report"`
}

func escapePathToken(token string) string {
	token = strings.ReplaceAll(token, "~", "~0")
	return strings.ReplaceAll(token, "/", "~1")
}

// runeRange is an inclusive range of code points.
type runeRange struct{ lo, hi rune }

// The stripped set is every Unicode Default_Ignorable_Code_Point plus
// U+FFF9-FFFB, expressed as a fixed explicit list that must match
// packages/core/src/index.ts exactly.
var (
	tagRanges = []runeRange{{0xE0000, 0xE007F}}

	zeroWidthRanges = []runeRange{
		{0x00AD, 0x00AD}, {0x034F, 0x034F}, {0x115F, 0x1160}, {0x17B4, 0x17B5},
		{0x180B, 0x180F}, {0x200B, 0x200D}, {0x2060, 0x2065}, {0x206A, 0x206F},
		{0x3164, 0x3164}, {0xFE00, 0xFE0F}, {0xFEFF, 0xFEFF}, {0xFFA0, 0xFFA0},
		{0xFFF0, 0xFFFB}, {0x1BCA0, 0x1BCA3}, {0x1D173, 0x1D17A}, {0xE0080, 0xE0FFF},
	}

	bidiRanges = []runeRange{
		{0x061C, 0x061C}, {0x200E, 0x200F}, {0x202A, 0x202E}, {0x2066, 0x2069},
	}

	// C0 excluding tab/LF/CR, plus DEL and C1.
	controlRanges = []runeRange{
		{0x00, 0x08}, {0x0B, 0x0C}, {0x0E, 0x1F}, {0x7F, 0x9F},
	}
)

func inRanges(r rune, ranges []runeRange) bool {
	for _, rg := range ranges {
		if r >= rg.lo && r <= rg.hi {
			return true
		}
	}
	return false
}

func isTag(r rune) bool       { return inRanges(r, tagRanges) }
func isZeroWidth(r rune) bool { return inRanges(r, zeroWidthRanges) }
func isBidi(r rune) bool      { return inRanges(r, bidiRanges) }
func isControl(r rune) bool   { return inRanges(r, controlRanges) }

func stripRunes(s string, match func(rune) bool) (string, int) {
	out := make([]rune, 0, len(s))
	count := 0
	for _, r := range s {
		if match(r) {
			count++
			continue
		}
		out = append(out, r)
	}
	return string(out), count
}

// toValidUTF8 is step 0 of spec/protocol.md §8.3: every byte that does not
// start a valid UTF-8 sequence becomes U+FFFD (exactly what a range loop
// yields), so the strip passes see only Unicode scalar values and no removal
// can join leftover bytes into a new code point. A Go string cannot hold a
// surrogate code point; encoding/json already turns an unpaired `\uD800`-style
// escape into U+FFFD while decoding, which is the same result the TypeScript
// and Python SDKs reach in this step. Not reported as a finding, for that
// reason: by the time Sanitize sees a decoded value the repair is invisible.
// Unlike strings.ToValidUTF8, which collapses a run of bad bytes into one
// U+FFFD, this replaces each one, matching encoding/json.
func toValidUTF8(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s) + 8)
	for _, r := range s {
		b.WriteRune(r)
	}
	return b.String()
}

func sanitizeString(s, path string) (string, []SanitizationFinding) {
	var findings []SanitizationFinding
	add := func(kind string, count int) {
		if count > 0 {
			findings = append(findings, SanitizationFinding{Path: path, Kind: kind, Count: count})
		}
	}
	cur, n := stripRunes(toValidUTF8(s), isTag)
	add("unicode-tags", n)
	cur, n = stripRunes(cur, isZeroWidth)
	add("zero-width", n)
	cur, n = stripRunes(cur, isBidi)
	add("bidi-override", n)
	cur, n = stripRunes(cur, isControl)
	add("control-char", n)
	nfkc := nfkcString(cur)
	if nfkc != cur {
		// Mirror the reference: count code points that change under NFKC
		// individually (at least 1).
		count := 0
		for _, r := range cur {
			if norm.NFKC.String(string(r)) != string(r) {
				count++
			}
		}
		if count == 0 {
			count = 1
		}
		findings = append(findings, SanitizationFinding{Path: path, Kind: "nfkc-normalized", Count: count})
		cur = nfkc
	}
	return cur, findings
}

// nfkcString returns the full NFKC normalization of s (UAX #15), with no
// limit on the length of a run of combining marks, as TypeScript's
// String.prototype.normalize and Python's unicodedata.normalize compute it.
//
// golang.org/x/text/unicode/norm always applies the Stream-Safe Text Format
// (UAX #15 §13): after 30 consecutive non-starters it inserts U+034F COMBINING
// GRAPHEME JOINER, which then blocks reordering and composition across it. It
// has no option to turn that off. U+034F is in the strip table (§8.3), so it
// cannot be in s when this runs, and no NFKC mapping produces it: a U+034F in
// the x/text result means only that the limit was hit. Then, and only then,
// the result is recomputed by nfkcUnbounded.
func nfkcString(s string) string {
	out := norm.NFKC.String(s)
	if !strings.ContainsRune(out, cgj) {
		return out
	}
	return nfkcUnbounded(s)
}

// cgj is U+034F COMBINING GRAPHEME JOINER (norm.GraphemeJoiner).
const cgj = '͏'

// cccOf returns the Canonical_Combining_Class of r.
func cccOf(r rune) uint8 {
	var buf [utf8.UTFMax]byte
	n := utf8.EncodeRune(buf[:], r)
	return norm.NFD.Properties(buf[:n]).CCC()
}

// composePair returns the primary composite of starter followed by r, if one
// exists and is not excluded from composition. It asks x/text for the NFC of
// the two-rune string, which is never subject to the stream-safe limit: in
// the canonical composition loop below, r is either adjacent to starter or
// separated from it only by marks of a lower class, so r is unblocked and
// the NFC of the pair is one rune exactly when the composite exists.
func composePair(starter, r rune) (rune, bool) {
	c := norm.NFC.String(string([]rune{starter, r}))
	first, size := utf8.DecodeRuneInString(c)
	if size == len(c) && first != utf8.RuneError {
		return first, true
	}
	return 0, false
}

// nfkcUnbounded is the UAX #15 algorithm written out: full compatibility
// decomposition, canonical ordering of every run of non-starters (stable sort
// by combining class, however long the run), then canonical composition.
//   - Decomposition is done one rune at a time with x/text, so the
//     stream-safe limit cannot apply (no single rune's decomposition holds
//     30 non-starters).
//   - Composition follows the reference loop of UAX #15 / ICU: a mark joins
//     the last starter when no character between them has class 0 or a class
//     greater than or equal to its own.
func nfkcUnbounded(s string) string {
	// 1. Compatibility decomposition.
	var rs []rune
	for _, r := range s {
		rs = append(rs, []rune(norm.NFKD.String(string(r)))...)
	}
	ccc := make([]uint8, len(rs))
	for i, r := range rs {
		ccc[i] = cccOf(r)
	}
	// 2. Canonical ordering: stable sort each maximal run of non-starters.
	for i := 0; i < len(rs); {
		if ccc[i] == 0 {
			i++
			continue
		}
		j := i
		for j < len(rs) && ccc[j] != 0 {
			j++
		}
		run := make([]int, j-i)
		for k := range run {
			run[k] = i + k
		}
		sort.SliceStable(run, func(a, b int) bool { return ccc[run[a]] < ccc[run[b]] })
		seg := make([]rune, len(run))
		segCCC := make([]uint8, len(run))
		for k, idx := range run {
			seg[k], segCCC[k] = rs[idx], ccc[idx]
		}
		copy(rs[i:j], seg)
		copy(ccc[i:j], segCCC)
		i = j
	}
	// 3. Canonical composition.
	out := make([]rune, 0, len(rs))
	starter := -1      // index in out of the last starter, -1 if none
	var lastCCC uint16 // class of the last rune appended after the starter
	for i, r := range rs {
		c := uint16(ccc[i])
		if starter >= 0 && (lastCCC == 0 || lastCCC < c) {
			if comp, ok := composePair(out[starter], r); ok {
				out[starter] = comp
				continue
			}
		}
		if c == 0 {
			starter = len(out)
			lastCCC = 0
		} else {
			lastCCC = c
		}
		out = append(out, r)
	}
	return string(out)
}

func sanitizeValue(value any, path string) (any, []SanitizationFinding) {
	switch v := value.(type) {
	case string:
		return sanitizeString(v, path)
	case []any:
		out := make([]any, len(v))
		var all []SanitizationFinding
		for i, item := range v {
			nv, f := sanitizeValue(item, path+"/"+itoa(i))
			out[i] = nv
			all = append(all, f...)
		}
		return out, all
	case map[string]any:
		// Keys are not sanitized, only made valid UTF-8 (step 0). A decoded
		// JSON object never needs this; for a map built in code, keys are
		// visited in byte order so that, if two keys become equal, the result
		// is deterministic (the last one wins).
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		entries := make(map[string]any, len(v))
		for _, k := range keys {
			entries[toValidUTF8(k)] = v[k]
		}
		out := make(map[string]any, len(entries))
		var all []SanitizationFinding
		for k, item := range entries {
			nv, f := sanitizeValue(item, path+"/"+escapePathToken(k))
			out[k] = nv
			all = append(all, f...)
		}
		return out, all
	default:
		return v, nil
	}
}

// Sanitize strips Unicode tags, Default_Ignorable_Code_Points (zero-width,
// variation selectors, invisible format characters), directional marks and
// C0/C1 controls from every string in `value`, then applies NFKC
// normalisation. Invalid UTF-8 in strings and map keys is first replaced
// with U+FFFD, without a finding. Findings are sorted by path, then kind;
// Go's string comparison is byte order, which for valid UTF-8 is code point
// order as spec/protocol.md §8.3 requires. Mirrors @glyphp/core.sanitize.
func Sanitize(value any) SanitizeResult {
	out, findings := sanitizeValue(value, "")
	sort.SliceStable(findings, func(i, j int) bool {
		if findings[i].Path != findings[j].Path {
			return findings[i].Path < findings[j].Path
		}
		return findings[i].Kind < findings[j].Kind
	})
	if findings == nil {
		findings = []SanitizationFinding{}
	}
	return SanitizeResult{Value: out, Report: SanitizationReport{Modified: len(findings) > 0, Findings: findings}}
}

func itoa(i int) string {
	// Local minimal integer-to-decimal to avoid pulling strconv into the
	// public API surface in this file.
	if i == 0 {
		return "0"
	}
	neg := false
	if i < 0 {
		neg = true
		i = -i
	}
	var buf [20]byte
	pos := len(buf)
	for i > 0 {
		pos--
		buf[pos] = byte('0' + i%10)
		i /= 10
	}
	if neg {
		pos--
		buf[pos] = '-'
	}
	return string(buf[pos:])
}
