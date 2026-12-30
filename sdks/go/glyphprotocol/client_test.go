package glyphprotocol

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

// callAll sends one request per client method that puts name in the path.
func callAll(c *Client, name string) []error {
	ctx := context.Background()
	_, card := c.GetCard(ctx, name, "")
	_, prepare := c.Prepare(ctx, name, map[string]any{})
	_, call := c.Call(ctx, name, map[string]any{}, CallOptions{})
	return []error{card, prepare, call}
}

func recordingServer(t *testing.T) (*Client, *[]string) {
	t.Helper()
	var paths []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.EscapedPath())
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(server.Close)
	return NewClient(server.URL), &paths
}

func TestClientKeepsANameInOnePathSegment(t *testing.T) {
	for name, segment := range map[string]string{
		"echo":    "echo",
		"../keys": "..%2Fkeys",
		"a?x=1":   "a%3Fx=1",
		"a#b":     "a%23b",
		"%2e%2e":  "%252e%252e",
		"...":     "...",
	} {
		client, paths := recordingServer(t)
		for _, err := range callAll(client, name) {
			if err != nil {
				t.Errorf("%q: %v", name, err)
			}
		}
		base := "/glyphs/" + segment
		if want := []string{base, base + "/prepare", base + "/call"}; !slices.Equal(*paths, want) {
			t.Errorf("%q: requested %q, want %q", name, *paths, want)
		}
	}
}

// A server or proxy that resolves dot segments and empty ones would route these
// names to another endpoint: "/glyphs/../call" becomes "/call".
func TestClientRejectsNamesThatChangeThePath(t *testing.T) {
	for _, name := range []string{"", ".", ".."} {
		client, paths := recordingServer(t)
		for i, err := range callAll(client, name) {
			if err == nil {
				t.Errorf("%q: request %d returned no error", name, i)
			}
		}
		if len(*paths) != 0 {
			t.Errorf("%q: requested %q, want nothing", name, *paths)
		}
	}
}
