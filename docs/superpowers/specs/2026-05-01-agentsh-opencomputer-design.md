# agentsh + OpenComputer demo — design

**Date:** 2026-05-01
**Repo:** `agentsh-opencomputer`
**Sibling references:** `e2b-agentsh` (TS, E2B), `daytona-test` (Python, Daytona)

## Goal

Ship a demo that packages [agentsh](https://github.com/canyonroad/agentsh) v0.19.0 inside [OpenComputer](https://opencomputer.dev) sandboxes, mirroring the security-test coverage of `e2b-agentsh` (76+ tests) and adding four OC-specific demos that exercise capabilities E2B and Daytona don't have (checkpoints/forks, hibernation, preview URLs, agent SDK integration).

The demo is **dual-language**: TypeScript (canonical, mirrors `e2b-agentsh` exactly) and Python (parity, mirrors `daytona-test`). Both consume a single shared image and a single named checkpoint alias `oc-agentsh`.

## Why this exists

OpenComputer offers a strictly more capable substrate than E2B/Daytona: real Linux VM, root, full kernel feature surface, persistent state. The demo's headline finding should be that agentsh v0.19.0 on OC achieves a **higher protection score** than v0.18.0 scored on Daytona/E2B (85/100 baseline from `daytona-test`'s README), because OC's runtime unblocks features (cgroups v2 writable, CAP_BPF, full seccomp) the other sandboxes had to disable.

The demo also proves that agentsh's runtime governance survives OC's unique lifecycle events — hibernate/wake transitions, checkpoint forks, preview-URL-driven inbound traffic — which the other platforms simply don't have.

## Architecture

### Build phase (one-time, scripted)

```
build.{ts,py}
  1. Image()
       .aptInstall(ca-certs, curl, jq, libseccomp2, sudo, fuse3)
       .runCommands(curl agentsh .deb from GitHub releases, dpkg -i)
       .runCommands(mkdir /etc/agentsh/policies, chmod, mkdir audit/log dirs)
       .addLocalFile('default.yaml', '/etc/agentsh/policies/default.yaml')
       .addLocalFile('config.yaml', '/etc/agentsh/config.yaml')
       .addLocalFile('agentsh-startup.sh', '/usr/local/bin/agentsh-startup.sh')
       .runCommands(chmod +x /usr/local/bin/agentsh-startup.sh)
       .env(AGENTSH_SERVER='http://127.0.0.1:18080')
  2. Sandbox.create({ image })
  3. sandbox.commands.run('/usr/local/bin/agentsh-startup.sh')
  4. sandbox.createCheckpoint({ alias: 'oc-agentsh' })
  5. Sandbox.attachPatch(checkpoint, 'agentsh-startup.sh',
                         strategy: 'on_wake')
  6. sandbox.kill()
```

### Runtime phase (any demo)

```
Sandbox.createFromCheckpoint('oc-agentsh')
  -> patch runs: agentsh server up, shim installed, FUSE mounted
  -> ready for sbx.commands.run() / sbx.files.write()
```

### Why this shape

- **OC's `Image` builder has no startup-command equivalent** (no `setStartCmd`, no `CMD`, no systemd hooks). The natural OC primitive for "run something on every fresh sandbox" is a **patch attached to a checkpoint** — runs automatically on every `createFromCheckpoint` (strategy `on_wake`).
- **Hibernation preserves full VM memory state**, so once agentsh is running, hibernate→wake is transparent. No retry/healthcheck wrapping needed in demo code.
- **Single checkpoint alias** = the public surface, mirrors e2b's `Sandbox.create('e2b-agentsh')` UX.
- **No Dockerfile**: the Image is fully declarative in TS/Python.

## Project structure

```
agentsh-opencomputer/
├── README.md                     # parity with sibling READMEs; OC-specific section on capability uplift
├── LICENSE                       # MIT
├── default.yaml                  # policy rules (shared)
├── config.yaml                   # server config (shared, OC-tuned — see below)
├── agentsh-startup.sh            # shell shim install + server boot; used in build AND as patch body
│
├── ts/                           # TypeScript SDK demo
│   ├── package.json              # @opencomputer/sdk, dotenv, tsx, typescript
│   ├── tsconfig.json
│   ├── image.ts                  # exports the Image builder (parallels e2b's template.ts)
│   ├── build.prod.ts             # runs build phase: image → sandbox → checkpoint → patch
│   ├── test-checkpoint.ts        # 76+ test parity suite + OC categories (parallels test-template.ts)
│   ├── demo-blocking.ts
│   ├── demo-network.ts
│   ├── demo-quarantine.ts
│   ├── demo-env-filtering.ts
│   ├── demo-package-approval.ts
│   ├── demo-detect.ts
│   ├── demo-audit.ts
│   ├── demo-attack-sim.ts        # 44-attack red team
│   ├── demo-resource-limits.ts
│   ├── demo-multi-context.ts
│   ├── demo-fuse-protection.ts
│   ├── demo-oc-checkpoint-fork.ts
│   ├── demo-oc-hibernate-wake.ts
│   ├── demo-oc-preview-url.ts
│   └── demo-oc-agent-sdk.ts
│
└── py/                           # Python SDK demo (mirrors ts/, same coverage)
    ├── pyproject.toml            # opencomputer-sdk, python-dotenv
    ├── image.py
    ├── build.py
    ├── test_checkpoint.py
    ├── demo_blocking.py
    ├── demo_network.py
    ├── demo_quarantine.py
    ├── demo_env_filtering.py
    ├── demo_package_approval.py
    ├── demo_detect.py
    ├── demo_audit.py
    ├── demo_attack_sim.py
    ├── demo_resource_limits.py
    ├── demo_multi_context.py
    ├── demo_fuse_protection.py
    ├── demo_oc_checkpoint_fork.py
    ├── demo_oc_hibernate_wake.py
    ├── demo_oc_preview_url.py
    └── demo_oc_agent_sdk.py
```

### Sharing rules

- `default.yaml`, `config.yaml`, `agentsh-startup.sh` live at repo root and are referenced by both `ts/image.ts` and `py/image.py` via relative path. **Single source of truth — no duplication.**
- `ts/build.prod.ts` is canonical: it builds the image, creates the checkpoint, attaches the patch. `py/build.py` is provided for parity but produces the same `oc-agentsh` checkpoint alias. Running either is sufficient; running both is a no-op (idempotent on the checkpoint name).
- Demo files in `ts/` and `py/` are independent — they share no code beyond the YAML/shell at the repo root.

## Config & policy adaptations from e2b-agentsh

### `config.yaml` — turn ON what E2B forced OFF

OpenComputer is a real VM with root + full kernel surface, so we flip on capabilities the e2b config had to disable. The build-phase `agentsh detect` run records the actual results; if any flag fails, we fall back to the e2b setting and document it in the README.

| Field | e2b value | OC target | Reason |
|---|---|---|---|
| `sandbox.fuse.enabled` | `true` (deferred) | `true` (eager — verify) | OC has `/dev/fuse` available unprivileged in a real VM |
| `sandbox.fuse.deferred` | `true` | `false` (verify) | No marker-file dance needed if `/dev/fuse` works on first mount |
| `sandbox.cgroups.enabled` | `false` | `true` (verify) | OC VMs likely expose writable cgroup v2 — would unlock +15 pts |
| `sandbox.seccomp.file_monitor.enabled` | `false` (no Yama) | `true` (verify) | OC's full VM should support PR_SET_PTRACER |
| `sandbox.ptrace.enabled` | `true` (eBPF gap fallback) | `false` (verify) | If OC has CAP_BPF, eBPF network enforcement replaces ptrace |
| `sandbox.unix_sockets.enabled` | `false` (ptrace conflict) | `true` | Re-enabled when ptrace is off |
| `sandbox.limits.max_memory_mb` | 4096 | match OC sandbox VM size | Set per actual VM spec |

The intent is the demo's headline: **higher protection score on OC than E2B/Daytona** (target 100/100 vs. 85/100), driven by capability uplift the substrate enables.

### `default.yaml` — minimal edits

- Remove `block-e2b-internals` (file rule) and `block-e2b-interference` (command rule). Replace with `block-oc-internals` only if OC has analogous infrastructure binaries — verify during build; likely none, since OC is a real VM, not a shared host with control-plane binaries inside the guest.
- Remove `block-e2b-internal` (network rule blocking 192.0.2.0/24 TEST-NET-1). OC has no equivalent shared backplane.
- Everything else (workspace rules, credential approval, command rules, env policy, resource limits) is platform-agnostic — **copy verbatim**.

### `agentsh-startup.sh` — one script, two roles

```bash
#!/bin/bash
set -e

# OC has root in a real VM; FUSE should not need /dev/fuse perm dance,
# but keep a defensive chmod in case.
[ -e /dev/fuse ] && chmod 666 /dev/fuse 2>/dev/null || true

# Start agentsh server (backgrounded — process state survives hibernate)
agentsh server >> /var/log/agentsh/server.log 2>&1 &

# Health check
for i in $(seq 1 15); do
  curl -sf http://127.0.0.1:18080/health >/dev/null 2>&1 && break
  sleep 1
done

# Install shell shim (idempotent — safe to re-run)
agentsh shim install-shell --root / --shim /usr/bin/agentsh-shell-shim --bash --i-understand-this-modifies-the-host

# Warm up
/bin/bash -c "echo shim warmup ok" 2>/dev/null || true

echo "agentsh ready"
```

Differences from `e2b-agentsh/agentsh-startup.sh`:
- No `sudo` prefix — OC sandboxes run as root by default.
- No deferred-FUSE marker file logic.
- **Idempotent**: this same script runs both during the build phase (initial setup, after image creation) and as the patch body on every fork. Re-running must be a safe no-op — `agentsh shim install-shell` is idempotent in agentsh; the server backgrounding is safe because each fork is a fresh process namespace where no prior server is running. Shim install happens at runtime only (not at image build) to mirror the e2b pattern and avoid a redundant fork-time install.

## Demo coverage

### Parity demos (12 files × 2 languages)

Port verbatim from `e2b-agentsh`. Mechanical conversion:
- `import { Sandbox } from 'e2b'` → `import { Sandbox } from '@opencomputer/sdk'`
- `Sandbox.create('e2b-agentsh', { timeoutMs: ... })` → `Sandbox.createFromCheckpoint('oc-agentsh')`
- `sbx.commands.run(...)` API surface is identical between SDKs (verify in the writing-plans phase).

Test bodies, assertions, and category structure stay identical so OC vs. E2B comparisons are mechanical.

### `test-checkpoint.{ts,py}` — 76+ tests + 2 OC categories

Mirrors `e2b-agentsh/test-template.ts` (12 categories, 76 tests). Adds:

- **Capability uplift**: confirms eBPF / cgroups v2 / seccomp file_monitor came online; reports the protection score and the deltas vs. E2B.
- **Checkpoint integrity**: `agentsh detect` re-run after a fork; protection score must match the source checkpoint's score.

### OC-specific demos (4 files × 2 languages)

| Demo | Proves | Concrete checks |
|---|---|---|
| `demo-oc-checkpoint-fork` | agentsh policy + audit state are deterministic across forks | (1) Checkpoint A → fork B and C → run identical attack in both. Assert: same denial decision, same exit code, separate audit-log entries. (2) Modify policy in B at runtime. Assert C is unaffected (forks are isolated). |
| `demo-oc-hibernate-wake` | agentsh server, FUSE mount, shim survive hibernation | (1) Run an attack that's denied. (2) Force hibernate via SDK. (3) Wake and run the same attack. Assert: still denied, server health = ok, FUSE mount present, audit DB has both events. (4) Verify wake latency is sub-second per OC docs. |
| `demo-oc-preview-url` | Network policy applies to traffic driven by external HTTP requests, not just outbound `curl` | (1) Start a small Python HTTP server in the sandbox that, on hit, makes an outbound call to `evil.com`. (2) Expose via preview URL. (3) Hit the preview URL from the host. Assert: the outbound call is denied by agentsh, response surfaces the block. (4) Confirm preview-URL auth is independent of agentsh. |
| `demo-oc-agent-sdk` | agentsh governs a real agent loop, not just shell commands | (1) Configure OpenClaw or Hermes inside the sandbox with a small task graph. (2) Have the agent attempt a denied action (read `~/.aws/credentials`, hit `evil.com`). Assert: agentsh denial surfaces as a tool error, agent does not bypass via subprocess/python, audit log shows the agent's identity. |

The agent-SDK demo accepts an `ANTHROPIC_API_KEY` env var; if missing, runs against a local mock that exercises the same code paths (so `npm test` works without external creds).

### Failure-mode policy

The four OC-specific demos depend on OC features that may not all be GA / behave exactly per docs. **If any single demo (most likely `demo-oc-agent-sdk` given Hermes/OpenClaw maturity) hits an unrecoverable SDK gap, ship the others and document the gap in the README** rather than block the entire repo.

## Build & run UX

```bash
# One-time build (takes ~3-5 min)
cd ts && npx tsx build.prod.ts
# (or)  cd py && python build.py

# Run the full test suite
npx tsx test-checkpoint.ts
# or  python test_checkpoint.py

# Run an individual demo
npx tsx demo-oc-checkpoint-fork.ts
```

Prerequisites (README):
- Node 18+ or Python 3.10+
- `OPENCOMPUTER_API_KEY` in env
- (Optional) `ANTHROPIC_API_KEY` for `demo-oc-agent-sdk`

## Open questions deferred to writing-plans phase

These are decisions that need actual code experiments and are too detail-level for the design doc:

1. **Image builder method names** — verify the exact OC SDK API (`addLocalFile` vs `addFile`, `runCommands` vs `runCommand`) for both Python and TS during plan writing.
2. **Patch attach API** — confirm `Sandbox.attachPatch` signature and whether the strategy field is `on_wake` for the on-fork case (docs use this term but indicate patches always run on fork).
3. **Hibernation API** — confirm whether the SDK exposes an explicit `sandbox.hibernate()` call or if hibernation is purely idle-driven (affects how `demo-oc-hibernate-wake` triggers the transition).
4. **`agentsh detect` JSON output** — the test suite parses detect output; verify v0.19.0 emits the same JSON shape on OC as v0.18.0 did on E2B/Daytona. Any schema change since v0.18.0 needs reflected updates in the parity test bodies before they're ported.
5. **Preview URL inbound auth** — the demo asserts auth is independent of agentsh; verify the preview URL API exposes auth toggles.

## Out of scope

- Migrating the e2b/daytona repos to share code with this one. The three are intentionally independent so each demonstrates one platform end-to-end.
- Wrapping the demo in a CLI (e.g. `agentsh-oc demo run blocking`). Each demo is a single tsx/py file you run directly.
- A CI workflow. Sibling repos don't have one; out of scope here.
- Cost analysis / performance benchmarking beyond the protection-score number.
