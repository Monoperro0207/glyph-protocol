---
'@glyphp/adapter-openapi': minor
---

Fix: an untrusted OpenAPI document could move the operator's credentials away from where `baseUrl` and `security` put them. A path key without a leading `/` (for example `.attacker.test/x`) was appended to `baseUrl` as text and changed the host that received the request and its `Authorization` header. A header parameter named `authorization` was merged with the operator's token, and cookie parameters could precede a cookie credential. `.` and `..` path parameter values were resolved by the URL parser into other paths. Cross-origin redirects were followed, and `fetch` keeps custom apiKey headers on them.

Now the operator's credential replaces any header, query, or cookie entry of the same name, ignoring case, and the final URL must be `http(s)`, on the `baseUrl` origin, and under its path. The handler also passes `ctx.signal` to `fetch`; it previously ignored it, so an aborted or timed-out call kept running.

Behavior changes:

- `glyphsFromOpenApi()` throws for a `paths` key that does not start with `/`. `x-` extension keys, which are not paths, are now ignored.
- A call is rejected before any request when a path parameter is `.` or `..` or the path otherwise contains a dot segment, when the URL would leave `baseUrl`, when a path query string or fragment interferes with a query credential, or when a cookie parameter name contains whitespace, `;`, `,`, or `=`.
- A request that carries an operator credential now uses `redirect: 'error'`: every redirect fails, same-origin ones included. Point `baseUrl` at the final URL. Requests without a credential follow redirects as before.
