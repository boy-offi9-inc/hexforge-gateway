# README demo — recording script

A scripted terminal session recorded for the README demo GIF. Every command
and output shape below matches the real `hf` CLI behavior documented in
`docs/CLI.md` — record the real run; this file is the shot list, not fake
output.

Prep (off-camera):
- Gateway running locally (`npm run dev`), demo APKs: one original, one
  patched build (the diff shot needs two versions of the same app)
- `alias hf=./scripts/hf.sh`, terminal ~80x30
- `TERM=xterm-256color` and `COLORTERM=truecolor` exported, so the CLI
  renders its truecolor brand palette — piping through `head` or missing
  COLORTERM silently strips color (`detectCaps` sees a non-TTY / depth<24)
- A plain HTTP server on `127.0.0.1:18099` for the capture-session shot

Shot list:
1. `hf` — the full orientation card: boxed ⬢ HexForge header with gateway
   status, then Workspaces / Run things / Knowledge & AI sections. (2-3s hold)
2. `hf ws demo-v1` — get-or-create workspace, becomes current.
3. `hf job triage assess target=<apk>` — live dot-poll, then triage result
   (compiler, obfuscation hints).
4. `hf job jadx decompile apkPath=<apk>` — follow to completion.
5. `hf job filesystem scan-secrets dirPath=<decoded>` — redacted secret
   candidates (values never displayed on screen).
6. `curl /workspaces/<id>/graph/entities` — the typed knowledge graph
   (classes, methods, strings, secret candidates).
7. `hf ws demo-v2` + decompile the **patched** build.
8. `curl /graph/diff?from=demo-v1&to=demo-v2` — the money shot: `~ modified
   check(String) -> check(java.lang.String)`, `+ added` string entities.
9. Capture session: POST a session, drive two requests through the proxy,
   stop → events → artifact; then graph entities `?type=traffic-event`
   showing live traffic landing in the graph.
10. Report summary (findings + verification counts), end card.

Rendering: asciinema → idle-compress (cap 1.0s) → `agg --theme
<neutral-dark> --speed 0.7` → GIF. Keep it under ~60 seconds total; cut
waits, keep the live progress moments. The current GIF lives at
`docs/images/hexforge-demo.gif` (README header).
