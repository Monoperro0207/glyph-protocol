package glyphprotocol

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"reflect"
	"regexp"
	"strings"
	"time"
)

// Verify a card's content hash and ed25519 signature. Returns (ok, error)
// — error is non-nil only for malformed inputs (hex decode failures);
// returning (false, nil) means the signature simply did not verify.
func VerifyGlyph(card map[string]any) (bool, error) {
	pub, _ := card["publicKey"].(string)
	sig, _ := card["signature"].(string)
	id, _ := card["id"].(string)
	if pub == "" || sig == "" || id == "" {
		return false, nil
	}
	expected, err := computeGlyphID(card)
	if err != nil {
		return false, err
	}
	if expected != id {
		return false, nil
	}
	return verifyEd25519(pub, []byte(expected), sig)
}

// VerifyReceipt verifies a CallReceipt against its embedded serverPublicKey.
func VerifyReceipt(receipt map[string]any) (bool, error) {
	pub, _ := receipt["serverPublicKey"].(string)
	sig, _ := receipt["signature"].(string)
	if pub == "" || sig == "" {
		return false, nil
	}
	base := copyWithout(receipt, "signature")
	hash, err := CanonicalHash(base)
	if err != nil {
		return false, err
	}
	return verifyEd25519(pub, []byte(hash), sig)
}

// VerifyManifest verifies an UpdateManifest against its embedded serverPublicKey.
func VerifyManifest(manifest map[string]any) (bool, error) {
	pub, _ := manifest["serverPublicKey"].(string)
	sig, _ := manifest["signature"].(string)
	if pub == "" || sig == "" {
		return false, nil
	}
	base := copyWithout(manifest, "signature")
	hash, err := CanonicalHash(base)
	if err != nil {
		return false, err
	}
	return verifyEd25519(pub, []byte(hash), sig)
}

// VerifyKeyRegistry verifies a registry's chain-of-trust and outer signature.
//
// Every fingerprint must match its lower-case publicKey and be unique. Exactly
// one entry, the genesis, has no signedBy; every other entry must be signed by
// its signedBy entry and chain back to the genesis. The active key must not be
// revoked and must have signed the registry.
//
// Returns (ok, error) as VerifyGlyph does: malformed input is never ok, and the
// error is non-nil only for malformed input.
//
// Without a pinned genesis (see VerifyKeyRegistryWithGenesis), whoever serves
// the registry chooses the key the chain starts from.
func VerifyKeyRegistry(registry map[string]any) (bool, error) {
	if v, _ := registry["registryVersion"].(string); v != "1.0" {
		return false, nil
	}
	if _, ok := registry["serverId"].(string); !ok {
		return false, nil
	}
	if _, ok := registry["issuedAt"].(string); !ok {
		return false, nil
	}
	if _, ok := registry["ttlSeconds"].(json.Number); !ok {
		kind := reflect.ValueOf(registry["ttlSeconds"]).Kind()
		if kind < reflect.Int || kind > reflect.Float64 {
			return false, nil
		}
	}
	rawKeys, _ := registry["keys"].([]any)
	entries := make([]map[string]any, 0, len(rawKeys))
	byFp := map[string]map[string]any{}
	var roots []string
	for _, raw := range rawKeys {
		entry, _ := raw.(map[string]any)
		pub, isString := entry["publicKey"].(string)
		// One spelling per key: another case would be a second fingerprint for it.
		if !isString || pub != strings.ToLower(pub) {
			return false, nil
		}
		if _, ok := entry["validFrom"].(string); !ok {
			return false, nil
		}
		fp, _ := entry["fingerprint"].(string)
		if FingerprintKey(pub) != fp || byFp[fp] != nil {
			return false, nil
		}
		byFp[fp] = entry
		entries = append(entries, entry)
		if entry["signedBy"] == nil {
			roots = append(roots, fp)
		}
	}
	if len(roots) != 1 {
		return false, nil
	}
	for _, entry := range entries {
		if entry["signedBy"] == nil {
			continue
		}
		signedBy, _ := entry["signedBy"].(string)
		parent, ok := byFp[signedBy]
		if !ok {
			return false, nil
		}
		sig, _ := entry["signature"].(string)
		if sig == "" {
			return false, nil
		}
		payload, err := CanonicalHash(map[string]any{
			"fingerprint": entry["fingerprint"],
			"publicKey":   entry["publicKey"],
			"validFrom":   entry["validFrom"],
			"signedBy":    entry["signedBy"],
		})
		if err != nil {
			return false, err
		}
		ok2, err := verifyEd25519(parent["publicKey"].(string), []byte(payload), sig)
		if err != nil {
			return false, err
		}
		if !ok2 {
			return false, nil
		}
	}
	// Walk the chain down from the genesis. Self-signed entries and cycles are
	// never reached.
	reached := roots
	for i := 0; i < len(reached); i++ {
		for _, entry := range entries {
			if entry["signedBy"] == reached[i] {
				reached = append(reached, entry["fingerprint"].(string))
			}
		}
	}
	if len(reached) != len(entries) {
		return false, nil
	}
	activeFp, _ := registry["active"].(string)
	active, ok := byFp[activeFp]
	if !ok || active["revokedAt"] != nil {
		return false, nil
	}
	payload, err := CanonicalHash(map[string]any{
		"registryVersion": registry["registryVersion"],
		"serverId":        registry["serverId"],
		"active":          registry["active"],
		"keys":            registry["keys"],
		"issuedAt":        registry["issuedAt"],
		"ttlSeconds":      registry["ttlSeconds"],
	})
	if err != nil {
		return false, err
	}
	outerSig, _ := registry["signature"].(string)
	return verifyEd25519(active["publicKey"].(string), []byte(payload), outerSig)
}

// VerifyKeyRegistryWithGenesis is VerifyKeyRegistry that also requires the
// genesis entry to have the given fingerprint, obtained out of band. An empty
// fingerprint never matches.
func VerifyKeyRegistryWithGenesis(registry map[string]any, genesisFingerprint string) (bool, error) {
	if ok, err := VerifyKeyRegistry(registry); !ok {
		return false, err
	}
	for _, raw := range registry["keys"].([]any) {
		entry := raw.(map[string]any)
		if entry["signedBy"] == nil {
			return entry["fingerprint"] == genesisFingerprint, nil
		}
	}
	return false, nil
}

// VerifyKeyRegistryUpdate verifies that next extends previous, a registry
// accepted earlier.
//
// Both must verify and start from the same genesis. Every entry of previous
// must be in next with the same signed fields, and still revoked if it was.
// Only the genesis may change its validFrom: no parent key signs it, and a
// server may rebuild that entry on every start. New entries and new revocations
// are allowed, but not a new entry signed by a key that previous already lists
// as revoked. A client that keeps the last registry it accepted can so refuse
// an older one, or a fork, that hides a revocation it has already seen.
//
// Returns (ok, error) as VerifyKeyRegistry does.
func VerifyKeyRegistryUpdate(previous, next map[string]any) (bool, error) {
	for _, registry := range []map[string]any{previous, next} {
		if ok, err := VerifyKeyRegistry(registry); !ok {
			return false, err
		}
	}
	// For each known fingerprint, whether previous lists it as revoked.
	revoked := map[any]bool{}
	for _, raw := range previous["keys"].([]any) {
		entry := raw.(map[string]any)
		revoked[entry["fingerprint"]] = entry["revokedAt"] != nil
	}
	byKey := map[string]map[string]any{}
	for _, raw := range next["keys"].([]any) {
		entry := raw.(map[string]any)
		// Only whoever took a revoked key would still sign with it.
		if _, known := revoked[entry["fingerprint"]]; !known && revoked[entry["signedBy"]] {
			return false, nil
		}
		byKey[strings.ToLower(entry["publicKey"].(string))] = entry
	}
	for _, raw := range previous["keys"].([]any) {
		entry := raw.(map[string]any)
		// A nil map, when the entry is gone, differs in every field.
		kept := byKey[strings.ToLower(entry["publicKey"].(string))]
		// The fields the parent key signs. Only the genesis has no signedBy, so
		// comparing it also keeps the genesis the same.
		for _, field := range []string{"fingerprint", "publicKey", "signedBy"} {
			if kept[field] != entry[field] {
				return false, nil
			}
		}
		if entry["signedBy"] != nil && kept["validFrom"] != entry["validFrom"] {
			return false, nil
		}
		if entry["revokedAt"] != nil && kept["revokedAt"] == nil {
			return false, nil
		}
	}
	return true, nil
}

// ResolveResult mirrors @glyphp/core.ResolveResult.
type ResolveResult struct {
	// "active" | "retired" | "revoked" | "expired" | "not-yet-valid" | "unknown"
	Status string
	Entry  map[string]any // nil when Status == "unknown"
	Reason string         // revocationReason, when Status == "revoked"
}

// ResolveKey returns the registry's status for a given hex public key now.
// See ResolveKeyAt.
func ResolveKey(registry map[string]any, publicKeyHex string) ResolveResult {
	return ResolveKeyAt(registry, publicKeyHex, time.Now())
}

// ResolveKeyAt returns the registry's status for a given hex public key at the
// given time. It fails closed: any revokedAt means "revoked" whatever the time
// is, and an unreadable timestamp never yields "active" or "retired". It does
// not verify the registry; call VerifyKeyRegistry first.
func ResolveKeyAt(registry map[string]any, publicKeyHex string, at time.Time) ResolveResult {
	target := FingerprintKey(strings.ToLower(publicKeyHex))
	rawKeys, _ := registry["keys"].([]any)
	for _, raw := range rawKeys {
		entry, _ := raw.(map[string]any)
		fp, _ := entry["fingerprint"].(string)
		if fp != target {
			continue
		}
		if entry["revokedAt"] != nil {
			reason, _ := entry["revocationReason"].(string)
			return ResolveResult{Status: "revoked", Entry: entry, Reason: reason}
		}
		if validFrom, ok := parseTimestamp(entry["validFrom"]); !ok || at.Before(validFrom) {
			return ResolveResult{Status: "not-yet-valid", Entry: entry}
		}
		if entry["validUntil"] == nil {
			return ResolveResult{Status: "active", Entry: entry}
		}
		if validUntil, ok := parseTimestamp(entry["validUntil"]); !ok || !at.Before(validUntil) {
			return ResolveResult{Status: "expired", Entry: entry}
		}
		return ResolveResult{Status: "retired", Entry: entry}
	}
	return ResolveResult{Status: "unknown"}
}

// ---- internals -----------------------------------------------------------

var cardCanonicalFields = []string{
	"version", "name", "intent", "tags", "cost", "idempotent",
	"input", "output", "examples", "failureModes", "provider", "requiredScopes", "attestation",
}

func computeGlyphID(card map[string]any) (string, error) {
	picked := map[string]any{}
	for _, f := range cardCanonicalFields {
		if v, ok := card[f]; ok {
			picked[f] = v
		}
	}
	return CanonicalHash(picked)
}

// time.Parse alone is too lenient, for example about one-digit hours.
var rfc3339 = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$`)

// parseTimestamp reads an RFC 3339 timestamp; ok is false if unreadable.
func parseTimestamp(value any) (time.Time, bool) {
	text, _ := value.(string)
	if !rfc3339.MatchString(text) {
		return time.Time{}, false
	}
	parsed, err := time.Parse(time.RFC3339, text)
	return parsed, err == nil
}

func copyWithout(m map[string]any, key string) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		if k == key {
			continue
		}
		out[k] = v
	}
	return out
}

func verifyEd25519(publicKeyHex string, message []byte, signatureHex string) (bool, error) {
	pubBytes, err := hex.DecodeString(publicKeyHex)
	if err != nil {
		return false, err
	}
	if len(pubBytes) != ed25519.PublicKeySize {
		return false, errors.New("ed25519: invalid public key length")
	}
	sigBytes, err := hex.DecodeString(signatureHex)
	if err != nil {
		return false, err
	}
	if len(sigBytes) != ed25519.SignatureSize {
		return false, nil
	}
	return ed25519.Verify(ed25519.PublicKey(pubBytes), message, sigBytes), nil
}
