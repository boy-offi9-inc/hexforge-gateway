# CodeQL dismissal rationale

Dismissed alerts keep their reasoning here, next to the code they refer to.

## #27 - js/clear-text-logging (src/index.ts)
Not a secret and not a log sink: a startup-refusal message whose only interpolated value is the HOST
address the operator typed on the command line themselves, deliberately echoed back so they can see
what was rejected. No credentials, tokens or key material in scope - the value is printed TO the person
who supplied it, before the process exits.

## #26 - js/clear-text-logging (src/api/v1/traffic.routes.ts)
The logged value is the local artifact file path under WORKSPACES_ROOT (an operator-configured local
directory), written to the server's own local log when a local file write fails. No secrets involved -
traffic capture bodies are never logged (redaction happens downstream in the indexer, never on the
request path).

## #22 - js/insufficient-password-hash (src/mcp-server/auth-hardening.ts)
Not password storage. `fingerprintKey()` derives a non-reversible, per-boot HMAC-SHA256 label of an API
key for the AUDIT LOG, so logs can show "a known key called X" without persisting the key. Auth
comparison happens elsewhere with `timingSafeEqual`. CodeQL's password-hash ruleset targets credential
verification; an audit fingerprint deliberately must NOT be verifiable, so a password KDF would be
wrong here by design (see docs/SAFETY.md and the comment above the function).
