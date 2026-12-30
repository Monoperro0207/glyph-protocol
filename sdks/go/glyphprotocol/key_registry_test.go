package glyphprotocol

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// KeyRegistry chain of trust and key resolution (RFC-0001).

const (
	regT0 = "2026-01-01T00:00:00.000Z"
	regT1 = "2026-06-01T00:00:00.000Z"
)

var march = time.Date(2026, time.March, 1, 0, 0, 0, 0, time.UTC)

type testKey struct {
	pub, fp string
	priv    ed25519.PrivateKey
}

func newTestKey(t *testing.T) testKey {
	t.Helper()
	pub, priv := newKeyPair(t)
	return testKey{pub: pub, fp: FingerprintKey(pub), priv: priv}
}

func (k testKey) sign(t *testing.T, value map[string]any) string {
	t.Helper()
	hash, err := CanonicalHash(value)
	if err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(ed25519.Sign(k.priv, []byte(hash)))
}

// with returns a copy of m with the fields of patch set on it.
func with(m, patch map[string]any) map[string]any {
	out := copyWithout(m, "")
	for k, v := range patch {
		out[k] = v
	}
	return out
}

// regEntry builds a key entry, signed by parent unless parent is nil.
func regEntry(t *testing.T, key testKey, validFrom string, parent *testKey) map[string]any {
	t.Helper()
	entry := map[string]any{"fingerprint": key.fp, "publicKey": key.pub, "validFrom": validFrom}
	if parent != nil {
		entry["signedBy"] = parent.fp
		entry["signature"] = parent.sign(t, entry)
	}
	return entry
}

// signRegistry (re)computes the outer signature of a registry.
func signRegistry(t *testing.T, active testKey, registry map[string]any) map[string]any {
	t.Helper()
	base := copyWithout(registry, "signature")
	return with(base, map[string]any{"signature": active.sign(t, base)})
}

func signedRegistry(t *testing.T, active testKey, entries ...map[string]any) map[string]any {
	t.Helper()
	keys := []any{}
	for _, e := range entries {
		keys = append(keys, e)
	}
	return signRegistry(t, active, map[string]any{
		"registryVersion": "1.0",
		"serverId":        "acme.test",
		"active":          active.fp,
		"keys":            keys,
		"issuedAt":        regT0,
		"ttlSeconds":      float64(3600),
	})
}

// rotated returns genesis A (retired) followed by B, authorised by A and active.
func rotated(t *testing.T) (a, b testKey, entryA, entryB map[string]any) {
	t.Helper()
	a, b = newTestKey(t), newTestKey(t)
	entryA = with(regEntry(t, a, regT0, nil), map[string]any{"validUntil": regT1})
	entryB = regEntry(t, b, regT1, &a)
	return a, b, entryA, entryB
}

func assertVerifies(t *testing.T, name string, registry map[string]any, want bool) {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Errorf("%s: panicked: %v", name, r)
		}
	}()
	ok, err := VerifyKeyRegistry(registry)
	if ok != want {
		t.Errorf("%s: VerifyKeyRegistry = %v, want %v (err: %v)", name, ok, want, err)
	}
	if want && err != nil {
		t.Errorf("%s: unexpected error: %v", name, err)
	}
}

func TestKeyRegistryAcceptsRotationChainInAnyOrder(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	assertVerifies(t, "oldest first", signedRegistry(t, b, entryA, entryB), true)
	assertVerifies(t, "newest first", signedRegistry(t, b, entryB, entryA), true)
}

func TestKeyRegistryAcceptsSuccessorOfKeyRevokedAfterRotation(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	revoked := with(entryA, map[string]any{"revokedAt": regT1, "revocationReason": "compromise"})
	assertVerifies(t, "revoked parent", signedRegistry(t, b, revoked, entryB), true)
}

func TestKeyRegistryRejectsBrokenChains(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	rogue, c, d := newTestKey(t), newTestKey(t), newTestKey(t)
	rogueEntry := regEntry(t, rogue, regT1, nil)

	cases := []struct {
		name     string
		registry map[string]any
	}{
		{"second entry without signedBy", signedRegistry(t, rogue, entryA, rogueEntry)},
		{"rogue entry with empty signedBy", signedRegistry(t, rogue, entryA,
			with(rogueEntry, map[string]any{"signedBy": ""}))},
		{"genesis with empty signedBy", signedRegistry(t, a,
			with(entryA, map[string]any{"signedBy": ""}))},
		{"rogue entry with non-string signedBy", signedRegistry(t, rogue, entryA,
			with(rogueEntry, map[string]any{"signedBy": float64(7)}))},
		{"duplicate entry", signedRegistry(t, b, entryA, entryB, entryB)},
		{"duplicate genesis", signedRegistry(t, b, entryA, with(entryA, nil), entryB)},
		{"self-signed entry", signedRegistry(t, b, entryA, regEntry(t, c, regT1, &c), entryB)},
		{"cycle", signedRegistry(t, d, entryA, regEntry(t, c, regT1, &d), regEntry(t, d, regT1, &c))},
		{"no genesis", signedRegistry(t, b, entryB)},
		{"no keys", signedRegistry(t, b)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assertVerifies(t, tc.name, tc.registry, false)
		})
	}
}

func TestKeyRegistryNilSignedByIsGenesis(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	genesis := with(entryA, map[string]any{"signedBy": nil})
	assertVerifies(t, "nil signedBy", signedRegistry(t, b, genesis, entryB), true)
}

func TestKeyRegistryRevokedAtOnActiveKey(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	null := with(entryB, map[string]any{"revokedAt": nil})
	assertVerifies(t, "JSON null", signedRegistry(t, b, entryA, null), true)

	for _, revokedAt := range []any{regT1, "", false, float64(0), map[string]any{}} {
		revoked := with(entryB, map[string]any{"revokedAt": revokedAt})
		assertVerifies(t, "revoked active key", signedRegistry(t, b, entryA, revoked), false)
	}
}

func TestKeyRegistryReturnsFalseOnMalformedInput(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	registry := signedRegistry(t, b, entryA, entryB)
	signature := registry["signature"].(string)
	set := func(key string, value any) map[string]any {
		return with(registry, map[string]any{key: value})
	}
	resigned := func(key string, value any) map[string]any {
		return signRegistry(t, b, set(key, value))
	}
	childSignature := func(value any) map[string]any {
		return signedRegistry(t, b, entryA, with(entryB, map[string]any{"signature": value}))
	}
	// An entry whose publicKey is not a string but carries the fingerprint of "".
	blank := map[string]any{"fingerprint": FingerprintKey(""), "publicKey": nil, "validFrom": regT0}

	cases := []struct {
		name     string
		registry map[string]any
	}{
		{"nil", nil},
		{"empty", map[string]any{}},
		{"keys nil", set("keys", nil)},
		{"keys not a list", set("keys", "nope")},
		{"null entry", set("keys", []any{nil})},
		{"string entry", set("keys", []any{"nope"})},
		{"signature nil", set("signature", nil)},
		{"signature not hex", set("signature", "zz")},
		{"signature too short", set("signature", "deadbeef")},
		{"signature with space", set("signature", signature+" ")},
		{"entry signature not hex", childSignature("not-hex")},
		{"entry signature not a string", childSignature(float64(7))},
		{"entry signature with space", childSignature(entryB["signature"].(string) + " ")},
		{"publicKey nil", set("keys", []any{with(entryA, map[string]any{"publicKey": nil}), entryB})},
		{"active publicKey nil", with(signedRegistry(t, b, blank), map[string]any{"active": FingerprintKey("")})},
		{"validFrom missing", signedRegistry(t, b, copyWithout(entryA, "validFrom"), entryB)},
		{"validFrom not a string", signedRegistry(t, b, with(entryA, map[string]any{"validFrom": float64(1)}), entryB)},
		{"serverId missing", copyWithout(registry, "serverId")},
		{"serverId missing, re-signed", signRegistry(t, b, copyWithout(registry, "serverId"))},
		{"serverId not a string", resigned("serverId", float64(1))},
		{"issuedAt not a string", resigned("issuedAt", float64(1))},
		{"ttlSeconds nil", resigned("ttlSeconds", nil)},
		{"ttlSeconds string", resigned("ttlSeconds", "3600")},
		{"ttlSeconds bool", resigned("ttlSeconds", true)},
		{"registryVersion unknown", resigned("registryVersion", "2.0")},
		{"active unknown", resigned("active", "nope")},
		{"unserializable value", set("ttlSeconds", json.Number("nope"))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assertVerifies(t, tc.name, tc.registry, false)
		})
	}
}

func TestKeyRegistryAcceptsAnyNumberType(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	registry := signedRegistry(t, b, entryA, entryB)
	for _, ttl := range []any{int(3600), int64(3600), uint32(3600), float32(3600), json.Number("3600")} {
		patched := signRegistry(t, b, with(registry, map[string]any{"ttlSeconds": ttl}))
		assertVerifies(t, "ttlSeconds", patched, true)
	}
}

func TestKeyRegistryVerifiesAfterJSONRoundTrip(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	raw, err := json.Marshal(signedRegistry(t, b, entryA, entryB))
	if err != nil {
		t.Fatal(err)
	}

	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	assertVerifies(t, "float64 numbers", decoded, true)
	if got := ResolveKeyAt(decoded, a.pub, march).Status; got != "retired" {
		t.Errorf("ResolveKeyAt = %s, want retired", got)
	}

	var numbered map[string]any
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.UseNumber()
	if err := decoder.Decode(&numbered); err != nil {
		t.Fatal(err)
	}
	assertVerifies(t, "json.Number numbers", numbered, true)
}

func TestKeyRegistryCanPinGenesisFingerprint(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	registry := signedRegistry(t, b, entryB, entryA)

	cases := []struct {
		name, pin string
		want      bool
	}{
		{"genesis", a.fp, true},
		{"not the genesis", b.fp, false},
		{"empty", "", false},
	}
	for _, tc := range cases {
		ok, err := VerifyKeyRegistryWithGenesis(registry, tc.pin)
		if ok != tc.want || err != nil {
			t.Errorf("%s: got (%v, %v), want (%v, nil)", tc.name, ok, err, tc.want)
		}
	}

	forged := with(registry, map[string]any{"serverId": "evil.test"})
	if ok, _ := VerifyKeyRegistryWithGenesis(forged, a.fp); ok {
		t.Error("tampered registry verified with the right pin")
	}
	if ok, _ := VerifyKeyRegistryWithGenesis(nil, a.fp); ok {
		t.Error("nil registry verified")
	}
}

func TestResolveKeyRevokedWhateverTheEvaluationTime(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	for _, revokedAt := range []any{regT1, "2999-01-01T00:00:00Z", "not-a-date", "", false, float64(0)} {
		revoked := with(entryA, map[string]any{"revokedAt": revokedAt, "revocationReason": "compromise"})
		got := ResolveKeyAt(signedRegistry(t, b, revoked, entryB), a.pub, march)
		if got.Status != "revoked" || got.Reason != "compromise" || got.Entry == nil {
			t.Errorf("revokedAt %#v: got (%s, %q), want revoked", revokedAt, got.Status, got.Reason)
		}
	}
}

func TestResolveKeyStatusesFollowTheEvaluationTime(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	registry := signedRegistry(t, b, entryA, entryB)
	now := time.Now()
	moment := func(value string) time.Time {
		parsed, err := time.Parse(time.RFC3339, value)
		if err != nil {
			t.Fatal(err)
		}
		return parsed
	}

	cases := []struct {
		name string
		key  testKey
		at   time.Time
		want string
	}{
		{"retired key inside its window", a, march, "retired"},
		{"retired key now", a, now, "expired"},
		{"active key now", b, now, "active"},
		{"active key before its time", b, march, "not-yet-valid"},
		{"retired key before its time", a, time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC), "not-yet-valid"},
		{"exactly validFrom", a, moment(regT0), "retired"},
		{"exactly validUntil", a, moment(regT1), "expired"},
		{"another time zone", a, march.In(time.FixedZone("UTC-5", -5*3600)), "retired"},
		{"unknown key", newTestKey(t), now, "unknown"},
	}
	for _, tc := range cases {
		if got := ResolveKeyAt(registry, tc.key.pub, tc.at).Status; got != tc.want {
			t.Errorf("%s: got %s, want %s", tc.name, got, tc.want)
		}
	}
	if got := ResolveKey(registry, a.pub).Status; got != "expired" {
		t.Errorf("ResolveKey evaluates now: got %s, want expired", got)
	}
}

func TestResolveKeyUnparsableValidityTimestampsFailClosed(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	status := func(field string, value any) string {
		patched := with(entryA, map[string]any{field: value})
		return ResolveKeyAt(signedRegistry(t, b, patched, entryB), a.pub, march).Status
	}
	bad := []any{
		"never", "foo 2014", "2025-01-01", "2025-13-01T00:00:00Z", "",
		"2025-01-01T0:00:00Z", "2025-01-01T00:00:00,5Z", "2025-01-01T00:00:00Z\n", float64(0),
	}
	for _, value := range bad {
		if got := status("validFrom", value); got != "not-yet-valid" {
			t.Errorf("validFrom %#v: got %s, want not-yet-valid", value, got)
		}
		if got := status("validUntil", value); got != "expired" {
			t.Errorf("validUntil %#v: got %s, want expired", value, got)
		}
	}
	if got := status("validUntil", nil); got != "active" {
		t.Errorf("validUntil nil: got %s, want active", got)
	}
}

func TestResolveKeyParsesRFC3339Timestamps(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	for _, validFrom := range []string{
		"2026-01-01T00:00:00Z",
		"2026-01-01T00:00:00.1Z",
		"2026-01-01T00:00:00.123456789Z",
		"2026-01-01T02:00:00.123+02:00",
	} {
		patched := with(entryA, map[string]any{"validFrom": validFrom})
		got := ResolveKeyAt(signedRegistry(t, b, patched, entryB), a.pub, march).Status
		if got != "retired" {
			t.Errorf("%s: got %s, want retired", validFrom, got)
		}
	}
}

func TestResolveKeyUpperCaseHexDoesNotHideARevocation(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	revoked := with(entryA, map[string]any{"revokedAt": regT1})
	registry := signedRegistry(t, b, revoked, entryB)
	if got := ResolveKey(registry, strings.ToUpper(a.pub)).Status; got != "revoked" {
		t.Errorf("got %s, want revoked", got)
	}
}

func TestKeyRegistryPublicKeyMustBeLowerCaseHex(t *testing.T) {
	key := newTestKey(t)
	key.pub = strings.ToUpper(key.pub)
	key.fp = FingerprintKey(key.pub)
	assertVerifies(t, "upper-case publicKey", signedRegistry(t, key, regEntry(t, key, regT0, nil)), false)
}

func assertExtends(t *testing.T, name string, previous, next map[string]any, want bool) {
	t.Helper()
	defer func() {
		if r := recover(); r != nil {
			t.Errorf("%s: panicked: %v", name, r)
		}
	}()
	ok, err := VerifyKeyRegistryUpdate(previous, next)
	if ok != want {
		t.Errorf("%s: VerifyKeyRegistryUpdate = %v, want %v (err: %v)", name, ok, want, err)
	}
	if want && err != nil {
		t.Errorf("%s: unexpected error: %v", name, err)
	}
}

func TestKeyRegistryUpdateAcceptsNewEntriesAndRevocations(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	c := newTestKey(t)
	first := signedRegistry(t, a, regEntry(t, a, regT0, nil))
	second := signedRegistry(t, b, entryA, entryB)
	revoked := map[string]any{"revokedAt": regT1, "revocationReason": "compromise"}
	third := signedRegistry(t, c, regEntry(t, c, regT1, &b), with(entryB, revoked), with(entryA, revoked))
	assertExtends(t, "itself", first, first, true)
	assertExtends(t, "rotation", first, second, true)
	assertExtends(t, "revocations", second, third, true)
	assertExtends(t, "both steps", first, third, true)

	nilSignedBy := signedRegistry(t, b, with(entryA, map[string]any{"signedBy": nil}), entryB)
	assertExtends(t, "genesis signedBy nil", second, nilSignedBy, true)
}

func TestKeyRegistryUpdateRejectsLostRevocation(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	before := signedRegistry(t, b, entryA, entryB)
	null := signedRegistry(t, b, with(entryA, map[string]any{"revokedAt": nil}), entryB)
	for _, revokedAt := range []any{regT1, "", false, float64(0)} {
		after := signedRegistry(t, b, with(entryA, map[string]any{"revokedAt": revokedAt}), entryB)
		assertExtends(t, "new revocation", before, after, true)
		assertExtends(t, "older registry", after, before, false)
		assertExtends(t, "revokedAt nil", after, null, false)
	}
	assertExtends(t, "nil is not a revocation", null, before, true)
}

func TestKeyRegistryUpdateRejectsForks(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	c := newTestKey(t)
	entryC := regEntry(t, c, regT1, &b)
	revokedA := with(entryA, map[string]any{"revokedAt": regT1})
	seen := signedRegistry(t, c, entryA, entryB, entryC)

	cases := []struct {
		name           string
		previous, next map[string]any
	}{
		{"entry left out", signedRegistry(t, b, revokedA, entryB),
			signedRegistry(t, c, regEntry(t, a, regT0, nil), regEntry(t, c, regT1, &a))},
		{"another genesis", signedRegistry(t, b, entryA, entryB),
			signedRegistry(t, c, regEntry(t, c, regT0, nil))},
		{"same keys under a new root", signedRegistry(t, b, regEntry(t, b, regT1, nil)),
			signedRegistry(t, c, regEntry(t, c, regT0, nil), regEntry(t, b, regT1, &c))},
		{"validFrom changed", seen, signedRegistry(t, c, entryA, regEntry(t, b, regT0, &a), entryC)},
		{"signedBy changed", seen, signedRegistry(t, c, entryA, entryB, regEntry(t, c, regT1, &a))},
		{"new key signed by a revoked one", signedRegistry(t, b, revokedA, entryB),
			signedRegistry(t, c, revokedA, entryB, regEntry(t, c, regT1, &a))},
		{"known key revoked by the fork", signedRegistry(t, b, revokedA, entryB),
			signedRegistry(t, c, revokedA, with(entryB, map[string]any{"revokedAt": regT1}), regEntry(t, c, regT1, &a))},
	}
	for _, tc := range cases {
		assertVerifies(t, tc.name, tc.next, true)
		assertExtends(t, tc.name, tc.previous, tc.next, false)
	}
}

func TestKeyRegistryUpdateAcceptsGenesisRebuiltWithAnotherValidFrom(t *testing.T) {
	a, b, entryA, entryB := rotated(t)
	restarted := with(entryA, map[string]any{"validFrom": regT1})
	revoked := map[string]any{"revokedAt": regT1}
	before := signedRegistry(t, b, entryA, entryB)
	seenRevoked := signedRegistry(t, b, with(entryA, revoked), entryB)

	// One key, as a server that rebuilds its registry on every start.
	assertExtends(t, "single key restart", signedRegistry(t, a, regEntry(t, a, regT0, nil)),
		signedRegistry(t, a, regEntry(t, a, regT1, nil)), true)
	assertExtends(t, "restart", before, signedRegistry(t, b, restarted, entryB), true)
	assertExtends(t, "restart keeps the revocation", seenRevoked,
		signedRegistry(t, b, with(restarted, revoked), entryB), true)
	// The restart must not drop a revocation, nor touch what a parent signed.
	assertExtends(t, "restart drops the revocation", seenRevoked,
		signedRegistry(t, b, restarted, entryB), false)
	assertExtends(t, "other validFrom changed", before,
		signedRegistry(t, b, restarted, regEntry(t, b, regT0, &a)), false)
}

func TestKeyRegistryUpdateNeedsBothRegistriesToVerify(t *testing.T) {
	_, b, entryA, entryB := rotated(t)
	good := signedRegistry(t, b, entryA, entryB)
	for _, bad := range []map[string]any{
		nil,
		{},
		with(good, map[string]any{"keys": nil}),
		with(good, map[string]any{"serverId": "evil.test"}),
	} {
		assertExtends(t, "bad next", good, bad, false)
		assertExtends(t, "bad previous", bad, good, false)
		assertExtends(t, "both bad", bad, bad, false)
	}
}
