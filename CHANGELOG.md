# Changelog

Notable changes per release. Everything core (Event Bus, Job/Workflow Engines,
Knowledge Engine, the MCP agents, Auth, AI providers, Terminal chat, MCP Server
Frontend, Plugin System) predates v1.3.27 — see `docs/ARCHITECTURE.md` for the
full picture.

## 1.21.0 — 2026-12-18

- **feat(graph)**: diff v2 — signature-normalized matching and the
  class→method edge gap. `diff_graph` now matches methods on a normalized
  signature (param types reduced to their last segment, whitespace
  dropped): a jadx spelling change like `check(String)` vs
  `check(java.lang.String)` surfaces as `modified: [{ from, to }]` instead
  of remove+add, while a different param count stays an overload change.
  Summary grows a `modified` count; `byType` grows a `modified` column.
  The jadx indexer now emits `contains` edges from every class to its
  declared methods (structural, outside the call-edge budget), so
  `query_graph` on a class finally answers "which methods does it
  contain". Live E2E on crackme01 vs patched: modified pair + string add;
  class query lists all 5 methods. 936 tests green (+3).

## 1.20.0 — 2026-12-18

- **feat(traffic)**: the capture producer (4A remainder) — the gateway can
  now record traffic, not just import it. `POST
  /workspaces/:id/capture-sessions` or the `start_capture_session` MCP tool
  binds an HTTP recording proxy (ephemeral port unless asked); every request
  driven through it lands as a JSONL traffic event. `stop_capture_session`
  flushes the recording into the workspace as a `traffic-capture` artifact
  and the event-driven indexer graphifies it — the identical shape a manual
  import produces, so query/diff/report can't tell them apart. Plain HTTP is
  recorded in full; TLS is never intercepted — CONNECT tunnels are recorded
  as host:port events and piped blind. Ceilings mirror the import route
  (5000 events / 5 MB, `truncated` reports the cut); empty sessions stop
  cleanly and record nothing. Safety mirrors safe-by-default: loopback bind
  only unless auth is on, session count capped at 8. 15 new tests (real
  sockets incl. CONNECT tunnel + non-loopback refusal); 931 total green.

## 1.19.0 — 2026-12-18

- **feat(graph)**: knowledge-graph diffing — the first cut of APK version
  diffing. Decompile version A into one workspace, version B into another,
  then `GET /graph/diff?from=A&to=B` (names or ids, `maxEntities` cap
  1–1000) or the new MCP tool `diff_graph` (35 tools now) reports every
  entity that appeared, disappeared, and how many carried over unchanged,
  with a per-type summary. Entities match by type + name across workspaces
  (ids are workspace-scoped hashes, so they never collide); added/removed
  lists are sorted and capped with `truncated: true`. Read-only: the route
  never creates workspaces, unknown names answer 404, `from == to` is
  refused. MCP errors are friendly ("workspace not found: nope") instead of
  raw fetch noise. 9 new tests (service + routes); 916 total green.

## 1.18.3 — 2026-12-04

- **fix(docker)**: stop the Trivy whack-a-mole at the root — the runtime
  image no longer ships npm/corepack at all (installs happen during build;
  the CMD is plain `node`), which removes npm's whole vendored-CVE surface
  (cross-spawn CRITICAL, brace-expansion, picomatch, the earlier tar batch)
  in one move, and Debian base packages are upgraded in-image (libzstd/zlib
  bookworm point releases). Trade-off: no npm/npx inside the image for
  debugging. No code changes.

## 1.18.2 — 2026-12-04

- **fix(docker)**: the 1.18.1 image still failed Trivy — the secret detector's
  own placeholder sample (`ghp_` + 36 chars) is shaped exactly like a real
  GitHub PAT and Trivy's scanner flagged it. The placeholder is now free-form
  text; the patched bundled tar fix carries over. No functional changes.

## 1.18.1 — 2026-12-04

- **fix(docker)**: the ghcr image failed its Trivy gate — node's bundled npm
  ships `tar@7.5.22`, caught by the 2026-12-03 node-tar CVE batch (symlink
  containment bypass family, fixed in tar >= 8.0.0, no 7.x backport). The
  image now swaps npm's bundled copy for `tar@8.1.2` after `npm ci`/build
  (tar 8's API breaks npm 10's reifier, so installs must run on the stock
  tar first). `server.json`/`package.json` bump re-publishes the image;
  v1.18.0's GitHub release and MCP Registry entry are unchanged.

## 1.18.0 — 2026-12-04

### Security

- **Exec timeouts everywhere**: adb, jadx and apktool (decode + build) now
  bound every child process (10–15 min); the apkmcp JSON-mode request gets
  the same 30 s abort deadline the SSE path already had — a quiet server can
  no longer hold a job open forever.
- **Bounded task/job retention**: the orchestrator and job engine keep only
  the N most recent terminal entries (`MCP_TASK_RETENTION_LIMIT` /
  `JOB_RETENTION_LIMIT`, default 200); boot-time hydration respects the same
  window. A loop of cheap jobs can no longer grow RSS without bound.
- **Token redaction on job reads**: `payload.authToken` (MT bearer token) is
  stripped from every job API response (submit 202, list, get, resume); the
  engine keeps it internally so the handler and resume still work.
- **SSRF guard for apkmcp `baseUrl`**: new `url-guard.ts` — http/https only,
  refuses loopback/private/link-local/CGNAT (incl. Tailscale 100.64/10) and
  IPv4-mapped IPv6, checks every DNS answer. Exempt hosts: the built-in
  loopback default and `URL_GUARD_ALLOWED_HOSTS` (documented in
  `docs/MT_TOOLS.md` for phone-over-Tailscale setups).
- **Symlink-safe filesystem writes/deletes**: containment is now
  realpath-aware (`resolveWithinReal`), so a symlinked directory inside a
  workspace can't steer a write outside it.
- **Verifier roots anchored to the workspace**: agent-reported artifact
  output paths outside `WORKSPACES_ROOT/<workspaceId>/` are dropped with a
  warning instead of becoming trusted evidence roots.
- **Workspace-scoped artifact/finding reads**: `GET /artifacts/:id` and
  finding routes require a matching `?workspaceId=` — no more
  cross-workspace path leakage by id.

### Performance

- **Graph traversal rewritten**: one adjacency pass + Set-based dedupe
  instead of a full-collection scan per frontier node (O(nodes × edges) →
  O(edges) per traversal); graph merges are serialized to close a
  read-merge-write lost-update window between concurrent indexers.

## 1.17.0 — 2026-12-02
- feat(mcp): the `apkmcp` agent now authenticates against MT Manager 2.26+'s
  optional Bearer token auth — `HEXFORGE_MT_MCP_TOKEN` env or a per-task
  `authToken` payload field (payload wins); every request (`initialize`,
  `tools/list`, `tools/call`) carries the header when configured, none when not
  (issue #34).
- docs: MT_TOOLS.md gains a Connecting section (bearer auth wiring, MT
  2.26.10+ tool-category toggles and how the agent degrades when a category is
  switched off mid-session).

## 1.16.1 — 2026-11-29
- fix(security): XML well-formedness check detects unterminated comments/CDATA before stripping
  instead of after (CodeQL #20); `stripGenerics` is a single-pass depth counter (CodeQL #23).
- ci: trivy-action pinned by commit SHA to v0.35.0, out of the March 2026 trivy-action
  credential-compromise range (Dependabot alert #19).
- docs: README intro frames HexForge as a reverse-engineering workspace whose capability contract
  extends beyond the current Android toolchain; `server.json` added for the official MCP Registry;
  CodeQL false-positive dismissal rationale documented (docs/CODEQL_DISMISSALS.md).
- Glama listing badge removed from the README header (listing itself is claimed and verified).
## 1.16.0 — 2026-11-28
- Safe-by-default binding: `HOST` now defaults to `127.0.0.1`; a non-loopback
  `HOST` with auth off **refuses to start** on bare metal (exit, not a
  warning) — inside a container it warns instead, since the real exposure is
  the host-side port mapping the process can't see (the published compose
  file binds `127.0.0.1`).
- `GET /health` gains `hostExposure` (`localhost-only` / `remote`) and
  `degraded` — true once the configured remote storage backend failed a
  write and local storage answered instead (fallback writes are never
  replayed on recovery, so the flag stays until restart).
- `tests/safe-default.test.ts`: guard predicate, degraded flag, and the
  no-`/.dockerenv` bare-metal sanity check.

## 1.15.3 — 2026-11-28
- fix(graph): traverse route + MCP `query_graph` resolved the workspace by
  name where `traverseGraph` expects its ID — every REST traverse 404'd on
  real workspaces. Both now accept name or id.
- fix(graph): one edge to an external superclass (e.g. `android.*` outside
  the decompile batch) made the batch indexer drop the whole class graph;
  edges are now filtered to both-ends-in-batch and the class graph survives.
  Regression tests for both; found by the real-APK end-to-end pass, not by
  the mocked-service suites.

## 1.15.2 — 2026-11-28
- fix(docker): the `analyzeHeadless` wrapper shipped a literal
  `${GHIDRA_VERSION}` (single-quoted printf) — Ghidra was broken in the
  runtime image since the ghidra agent landed. Expanded at build time.
- fix(docker): compose healthcheck uses `CMD-SHELL` + `curl` (the list form
  with an inline node script failed spec validation).

## 1.15.1 — 2026-11-28
- fix(docker): the runtime image's Ghidra JDK now comes from the Adoptium
  tarball (`openjdk-25-jdk-headless` doesn't exist in Debian bookworm).

## 1.15.0 — 2026-11-28
- One-command install: `docker-compose.yml` (binds `127.0.0.1:8080` only,
  named volumes, `/health` check) and a Release-workflow `docker` job
  publishing `ghcr.io/boy-offi9-inc/hexforge-gateway` images
  (`latest`/`vX.Y.Z` + `-runtime` variants, linux/amd64).
- SETUP.md + README: Docker quick start.

## 1.14.1 — 2026-11-28
- fix(api): traffic-capture route built paths with bare `path.resolve`,
  skipping containment — guards extracted to `src/utils/path-guard.ts`
  (`sanitizeWorkspaceId` + `resolveWithin`) and wired into the route and
  inbox-watcher; malformed ids are rejected with 400 before any path build
  (regression: `..%2F..%2Fetc` writes nothing).
- refactor: the duplicated HAR sniff in the route and `parseCapture` unified
  into one exported `looksLikeHar`.

## 1.14.0 — 2026-11-28
- Traffic-capture producer: `POST /workspaces/:id/traffic-captures` imports
  JSONL events or HAR (mitmproxy `--set hardump=file.har` export, device
  collector, pasted) — parse-validated before write, 5 MB cap, each import a
  separate `traffic-capture` artifact; MCP tool `record_traffic_capture`.
  Query values/headers/bodies never reach the graph (redaction downstream in
  the indexer); method, host, path and query-key names do.

## 1.13.1 — 2026-11-28
- docs(safety): `docs/SAFETY.md` - the explicit safety model: network exposure
  and opt-in auth, what analysis touches (copies, never the original APK),
  redaction-by-design guarantees, the tool annotation set clients can gate on
  with the confirm-list, direct-argv process spawning, plugin trust, and the
  client-side enforcement checklist for unattended runs. Linked from the
  README's new Safety section.

## 1.13.0 — 2026-11-28
- feat(graph): graph-native queries - `traverseGraph` in the graph service
  (BFS up to 3 hops, relation/direction filters, edge cap with truncation
  flag, both ends resolved to full entities), exposed as
  `GET /graph/entities/:entityId/traverse` and the read-only `query_graph`
  MCP tool. Answers who-calls / who-accesses / what-hooked-this questions
  in one call instead of entity-by-entity listing - the typed knowledge
  graph becomes queryable, not just listable.

## 1.12.1 — 2026-11-28
- fix(graph): the accesses indexer no longer attaches an abstract/native
  method's signature to the next method's body (a `;`-terminated declaration
  has no body - the previous lookup searched forward for the next `{`), and
  method-body offsets are now taken from the brace scan itself instead of
  `indexOf`, so identical bodies (two same-shaped getters) resolve to their
  own ranges when classifying locals vs fields.
- fix(graph): the runtime indexer unions every url and target a hook was
  seen with instead of keeping only the first sighting - a network hook that
  fires against several hosts now maps to all of them.

## 1.12.0 — 2026-11-28
- feat(graph): runtime events feeding the graph. A `runtime-events` artifact
  (JSONL hook observations from a Frida-style instrumentation run) becomes
  `runtime-event` entities, aggregated per unique hook with a `count`
  attribute, and `maps-to` edges to the `method` entity it hooked and the
  `url` entity it reached - so runtime observations and the static graph
  converge on the same entities. Edges only land when both ends already
  exist (same no-fabrication rule as the traffic indexer). Redaction by
  design: hook arguments, return values and stack traces are never stored;
  URL query values are dropped, only the path shape kept.

## 1.11.0 — 2026-11-28
- feat(graph): `accesses` edges from `method` entities to new `field` entities.
  A method body's field references (bare, `this.`-qualified, or resolved
  through the receiver's declared type or a static class) become
  `com.acme.Foo.fieldName` entities with `accesses` edges from the exact
  method signature the calls indexer emits. Locals are never promoted to
  fields (declarations inside method bodies are excluded by brace-matched
  body ranges), and fields of classes the artifact does not contain are not
  fabricated. `field` added to the graph entity type list and the
  `list_graph_entities` tool schema.

## 1.10.1 — 2026-11-26
- chore(deps): @supabase/supabase-js 2.119.2, @fastify/rate-limit 11.3.0,
  vitest 5.1.1 — landed via merged Dependabot PRs #26–#28; release cut

## 1.10.0 — 2026-11-25
- feat(agents): the `resilience` agent (`resilience.assess`) - instrumentation
  resilience assessment. Composes APKiD fingerprints (for an APK) with a scan
  of a decoded project's smali, Java and native libraries for detection
  idioms across seven categories (frida, xposed, substrate, root, debugger,
  emulator, integrity), each signal citing the file it was seen in. Output is
  a `hardening-assessment` artifact - assessment language ("detected"/"not
  observed"), never a guarantee, so it can back findings without overclaiming.

## 1.9.1 — 2026-11-25
- fix(config): `AUTH_ENABLED=false` in .env no longer silently enables auth
  (strict `true`/`false` parsing instead of `Boolean("false")` coercion).
- fix(graph): one traffic-capture event with malformed percent-encoding no
  longer aborts the whole HAR or JSONL capture; junk events rejected
  (whitespace methods, out-of-range status, negative durations); the
  exactly-max capture no longer logs a spurious truncation warning; traffic
  event names carry the scheme so http/https stay distinct.
- fix(security): the /mcp rate limiter no longer trusts client-controlled
  `X-Forwarded-For` by default (`MCP_HTTP_TRUST_PROXY=true` opts back in
  behind a trusted reverse proxy); the identity map is capped; a NaN
  `MCP_HTTP_RATE_LIMIT_WINDOW_MS` falls back to the default instead of
  bricking every identity at max requests.
- fix(validate): an unterminated comment or CDATA section in a patched XML
  is reported as such instead of misdiagnosing tag nesting.
- fix(graph): method parameters are split on commas at angle-bracket depth
  zero, so `Map<String, String> m` no longer vanishes from call edges.

## 1.9.0 — 2026-11-25
- feat(graph): traffic-capture indexing. A `traffic-capture` artifact (JSONL
  events or a HAR document) becomes `traffic-event` entities in the knowledge
  graph, each mapped with a `maps-to` edge to the `url` entity it hit, so
  runtime requests converge with statically discovered URLs. Redaction by
  design: query parameter names are kept, their values never are; no header
  values or request/response bodies are stored.
- fix(security): the XML well-formedness check's tag scan is now a linear
  character walk (the previous regex was catastrophically backtracking on
  hostile input); audit-log key fingerprints are HMAC-SHA256 with a per-boot
  key; nested generics fully reduce in the calls indexer; the invalid
  AI_PROVIDER error no longer echoes the configured value.

## 1.8.2 — 2026-11-24
- fix(graph): a reflective `invokes` self-edge no longer aborts the whole
  `indexBatch`; filesystem reads are capped for memory.

## 1.8.1 — 2026-11-23
- fix(apktool): gadget injection register bug and relative manifest names.

## 1.8.0 — 2026-11-21
- feat(apktool): `inject-gadget` — embed frida-gadget into a decoded project
  (lib/<abi> + loadLibrary call in the application class, optional
  script-loading config, recorded in patch lineage). Non-root devices get full
  Frida through the normal build/sign/install chain.

## 1.7.1 — 2026-11-20
- docs: roadmap housekeeping.

## 1.7.0 — 2026-11-19
- feat(android): patch -> build -> sign traceability. Patch lineage is recorded
  in `.hexforge-patches.json`; build reports `sha256` + patches; sign reports
  `sourceSha256` and optional `.idsig` (v4 signing).

## 1.6.0 — 2026-11-17
- feat(ai): custom AI providers via `AI_PROVIDERS_PATH` (file-defined providers
  with per-call override, alongside the built-ins) — see `docs/AI.md`.
- feat(storage): Postgres backend (`DATABASE_URL`; Neon free tier documented end
  to end in `docs/SETUP.md`). The storage layer became a `getStorage()` factory,
  so services no longer import specific providers directly.

## 1.5.4 — 2026-11-15
- fix(inbox): containment-checked path resolution for every workspace-derived
  path; fixed error strings in MCP HTTP responses (details go to the server log).

## 1.5.3 / 1.5.2 — 2026-11-14
- fix(security): sanitize inbox paths at the source and stop stream errors from
  reaching clients; CI lockfile points at the public npm registry.

## 1.5.0 — 2026-11-12
- feat(graph): inheritance indexing — `extends`/`implements` clauses become
  `inherits` edges between class entities.

## 1.4.0 / 1.4.1 — 2026-11-10
- feat(runtime): pinned RE toolchain Docker image (jadx 1.5.1, apktool 2.7.0,
  build-tools 34, APKiD 3.2.0, frida-tools 14.13.1, Ghidra 12.2) with a
  one-command health check for every declared backend.

## 1.3.27 – 1.3.29 — 2026-11-08
- feat(secrets): multi-detector secret intelligence with confidence scoring —
  redaction by design (fingerprints and previews, never the value).
- feat(triage): fingerprint-first triage agent (APKiD, manifest, native libs,
  Kotlin metadata name recovery).
- fix(ai): retry and timeout AI provider calls; fixed an MCP SSE reader hang.

## Earlier
Feature history before this point is summarized in `docs/ROADMAP.md` (Done
section) and the docs themselves.
