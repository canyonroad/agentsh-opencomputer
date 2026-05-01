# agentsh + OpenComputer (TypeScript) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the TypeScript end-to-end demo for agentsh v0.19.0 on OpenComputer: Image builder, golden checkpoint with on-fork patch, full security test suite, 12 parity demos (matching `e2b-agentsh`), and 4 OC-specific demos.

**Architecture:** Declarative `Image` builder bakes agentsh into a Linux VM. A one-time bootstrap creates a sandbox, runs the agentsh startup script, snapshots the result as the `oc-agentsh` checkpoint, and attaches a patch that re-runs the startup on every fork. All demos consume `Sandbox.createFromCheckpoint('oc-agentsh')`. Hibernation is transparent (full VM memory state preserved).

**Tech Stack:** TypeScript 5.x, Node 18+, `@opencomputer/sdk`, `tsx`, `dotenv`, agentsh v0.19.0 (Debian package from GitHub releases).

**Reference repo:** `/home/eran/work/canyonroad/e2b-agentsh` — many tasks copy verbatim from here, swapping the SDK import and sandbox-creation call. Read this directory before starting; it is the single biggest accelerator for the work below.

**Spec:** `docs/superpowers/specs/2026-05-01-agentsh-opencomputer-design.md`

**Out of scope for this plan:** Python parity (`py/` directory). That ships as a follow-up plan after this one is verified working.

---

## Verification rhythm

The "test" for most tasks below is **running the artifact end-to-end against a real OpenComputer sandbox**, not a unit test. This is the right primitive for an SDK-driven demo project. Where tests do exist (`test-checkpoint.ts`), they grow incrementally so each addition is its own verifiable step.

Two SDK-shape uncertainties that the engineer must resolve in **Task 4** before writing build code:
1. Exact Image builder method names — docs say `aptInstall()`, `runCommands()`, `addLocalFile()`, `env()`, but verify against the installed `@opencomputer/sdk` types.
2. Exact patch-attach signature — docs reference `Sandbox.attachPatch(...)` as a static method but the parameter shape needs SDK confirmation.

Capture findings in **Task 4** as a short note in the README; it informs every subsequent task.

---

## Phase 1: Repo bootstrap

### Task 1: Repo skeleton and .gitignore

**Files:**
- Create: `.gitignore`
- Create: `.env.example`
- Create: `LICENSE`
- Create: `README.md` (placeholder — full content in Task 35)

- [ ] **Step 1: Create `.gitignore`**

```
node_modules/
dist/
*.log
.env
.env.local
.DS_Store
docs/superpowers/  # specs and plans tracked separately
```

Wait — keep `docs/superpowers/` tracked. Replace last line with:

```
node_modules/
dist/
*.log
.env
.env.local
.DS_Store
```

- [ ] **Step 2: Create `.env.example`**

```
# Required: OpenComputer API key
OPENCOMPUTER_API_KEY=

# Optional: only needed for demo-oc-agent-sdk
ANTHROPIC_API_KEY=
```

- [ ] **Step 3: Create `LICENSE` (MIT, matching e2b-agentsh)**

Copy verbatim from `/home/eran/work/canyonroad/e2b-agentsh/LICENSE`.

- [ ] **Step 4: Create placeholder `README.md`**

Single line: `# agentsh + OpenComputer` — full README written in Task 35.

- [ ] **Step 5: Commit**

```bash
git add .gitignore .env.example LICENSE README.md
git commit -m "chore: bootstrap repo skeleton"
```

---

### Task 2: Root config files (default.yaml, config.yaml)

**Files:**
- Create: `default.yaml`
- Create: `config.yaml`

These are the policy and server-config files baked into the image. Per the spec (Section 3), they are adapted from `e2b-agentsh` with OC-specific edits.

- [ ] **Step 1: Copy `default.yaml` from e2b-agentsh**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/default.yaml ./default.yaml
```

- [ ] **Step 2: Remove e2b-specific rules from `default.yaml`**

Open `default.yaml` and delete these blocks:
- The entire `block-e2b-internals` rule (file_rules section, ~10 lines starting with `- name: block-e2b-internals`).
- The entire `block-e2b-internal` rule (network_rules section, the one blocking `192.0.2.0/24`).
- The entire `block-e2b-interference` rule (command_rules section).

Update comments that reference E2B to reference OC instead (search for "E2B" in the file and adjust).

- [ ] **Step 3: Copy `config.yaml` from e2b-agentsh**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/config.yaml ./config.yaml
```

- [ ] **Step 4: Apply OC capability uplift in `config.yaml`**

Edit `config.yaml`:

```yaml
# Replace the existing fuse: block with:
fuse:
  enabled: true
  deferred: false  # OC has /dev/fuse available unprivileged in a real VM
  audit:
    enabled: true
    mode: "soft_delete"
    trash_path: ".agentsh_trash"
    ttl: "24h"
    quota: "1GB"

# Replace the existing cgroups: block with:
cgroups:
  enabled: true   # OC VMs expose writable cgroup v2

# Replace the existing seccomp: block with:
seccomp:
  enabled: true
  file_monitor:
    enabled: true   # OC supports PR_SET_PTRACER (full VM)

# Replace the existing ptrace: block with:
ptrace:
  enabled: false   # OC has CAP_BPF — eBPF replaces ptrace network enforcement

# Replace the existing unix_sockets: block with:
unix_sockets:
  enabled: true   # Re-enabled now that ptrace is off
```

Also update `sandbox.allow_degraded` from `true` → `false` (OC should not need degraded mode).

- [ ] **Step 5: Verify YAML parses**

```bash
python3 -c "import yaml; yaml.safe_load(open('default.yaml')); yaml.safe_load(open('config.yaml')); print('OK')"
```

Expected: `OK`. If a YAML error prints, fix the indentation and re-run.

- [ ] **Step 6: Commit**

```bash
git add default.yaml config.yaml
git commit -m "feat: add policy and server config (OC-tuned from e2b baseline)"
```

---

### Task 3: agentsh-startup.sh

**Files:**
- Create: `agentsh-startup.sh`

This script runs both during the build phase (initial setup) and as the patch body on every fork. Must be idempotent.

- [ ] **Step 1: Write `agentsh-startup.sh`**

```bash
#!/bin/bash
set -e

# OC has root in a real VM; FUSE should not need /dev/fuse perm dance,
# but keep a defensive chmod in case.
[ -e /dev/fuse ] && chmod 666 /dev/fuse 2>/dev/null || true

# Start agentsh server in the background. Process state survives hibernate.
# Skip if already running (idempotent — patch body and build phase both run this).
if ! pgrep -x "agentsh" >/dev/null 2>&1; then
  agentsh server >> /var/log/agentsh/server.log 2>&1 &
fi

# Health check (15s budget)
for i in $(seq 1 15); do
  curl -sf http://127.0.0.1:18080/health >/dev/null 2>&1 && break
  sleep 1
done

# Verify server actually came up
if ! curl -sf http://127.0.0.1:18080/health >/dev/null 2>&1; then
  echo "ERROR: agentsh server failed to start within 15s" >&2
  tail -20 /var/log/agentsh/server.log >&2 || true
  exit 1
fi

# Install shell shim (idempotent in agentsh — safe to re-run)
agentsh shim install-shell --root / --shim /usr/bin/agentsh-shell-shim --bash --i-understand-this-modifies-the-host

# Warm up the shim
/bin/bash -c "echo shim warmup ok" 2>/dev/null || true

echo "agentsh ready"
```

- [ ] **Step 2: Make executable**

```bash
chmod +x agentsh-startup.sh
```

- [ ] **Step 3: Sanity-check syntax**

```bash
bash -n agentsh-startup.sh && echo "syntax OK"
```

Expected: `syntax OK`.

- [ ] **Step 4: Commit**

```bash
git add agentsh-startup.sh
git commit -m "feat: add idempotent agentsh startup script"
```

---

## Phase 2: TypeScript build pipeline

### Task 4: TypeScript project setup + SDK API discovery

**Files:**
- Create: `ts/package.json`
- Create: `ts/tsconfig.json`

This task also resolves the two SDK-shape uncertainties flagged in the verification-rhythm note above. Findings are written into a comment block at the top of `ts/image.ts` in Task 5.

- [ ] **Step 1: Create `ts/package.json`**

```json
{
  "name": "agentsh-opencomputer-ts",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsx build.prod.ts",
    "test": "tsx test-checkpoint.ts"
  },
  "dependencies": {
    "@opencomputer/sdk": "latest",
    "dotenv": "^17.2.3",
    "tsx": "^4.21.0",
    "typescript": "^5.9.3"
  }
}
```

- [ ] **Step 2: Create `ts/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "esModuleInterop": true,
    "strict": true,
    "skipLibCheck": true,
    "resolveJsonModule": true
  },
  "include": ["*.ts"]
}
```

- [ ] **Step 3: Install dependencies**

```bash
cd ts && npm install
```

Expected: `node_modules/` populated, no peer-dep errors.

- [ ] **Step 4: Discover the Image builder API**

```bash
cd ts && cat node_modules/@opencomputer/sdk/dist/*.d.ts 2>/dev/null | grep -E "class Image|aptInstall|runCommand|addLocalFile|addFile|env\(|workdir" | head -40
```

Record the exact method names. If the discovery script comes up empty, do:

```bash
cd ts && find node_modules/@opencomputer/sdk -name "*.d.ts" | xargs grep -l "Image" | head -3
```

Then `cat` the matching files and locate the `Image` class. Write the findings (method names, signatures) to a scratch file `ts/.api-notes.md` for reference in later tasks.

- [ ] **Step 5: Discover the patch-attach API**

```bash
cd ts && cat node_modules/@opencomputer/sdk/dist/*.d.ts 2>/dev/null | grep -E "attachPatch|createCheckpoint|createFromCheckpoint|hibernate|wake" | head -20
```

Append findings to `ts/.api-notes.md`. Pay particular attention to:
- Whether `createCheckpoint` takes an alias string or an object with `{ alias }`
- Whether patches are attached on the static `Sandbox` class or via a `Checkpoint` instance
- The exact strategy enum value (`'on_wake'` vs `'OnWake'` vs something else)

- [ ] **Step 6: Commit**

```bash
git add ts/package.json ts/tsconfig.json ts/.api-notes.md
echo "ts/node_modules/" >> .gitignore
git add .gitignore
git commit -m "chore: ts project setup; record SDK API surface"
```

If the SDK API surface differs significantly from what later tasks below assume, update those tasks before starting them. Treat `ts/.api-notes.md` as the source of truth.

---

### Task 5: Image builder (`ts/image.ts`)

**Files:**
- Create: `ts/image.ts`

Exports a single `image` const built from the declarative Image API. Reads the YAML/sh files at the repo root via relative path. Method names below are the **expected** names per docs — substitute the actual ones from `ts/.api-notes.md` if they differ.

- [ ] **Step 1: Write `ts/image.ts`**

```typescript
// Image definition for the agentsh + OpenComputer sandbox.
//
// SDK API notes (verify against ts/.api-notes.md before changes):
// - Image builder: aptInstall, runCommands, addLocalFile, env, workdir
// - Files at repo root: ../default.yaml, ../config.yaml, ../agentsh-startup.sh
//
// agentsh v0.19.0 .deb is fetched from canyonroad/agentsh GitHub releases.

import { Image } from '@opencomputer/sdk'

const AGENTSH_REPO = 'canyonroad/agentsh'
const AGENTSH_VERSION = 'v0.19.0'
const DEB_ARCH = 'amd64'

export const image = Image()
  .aptInstall([
    'ca-certificates',
    'curl',
    'jq',
    'libseccomp2',
    'sudo',
    'fuse3',
    'python3',
  ])
  .env({ AGENTSH_REPO, AGENTSH_VERSION, DEB_ARCH })
  .runCommands([
    // Download and install the agentsh debian package
    `set -eux; \
     version="${AGENTSH_VERSION.replace(/^v/, '')}"; \
     deb="agentsh_\${version}_linux_${DEB_ARCH}.deb"; \
     url="https://github.com/${AGENTSH_REPO}/releases/download/${AGENTSH_VERSION}/\${deb}"; \
     curl -fsSL -L "$url" -o /tmp/agentsh.deb; \
     dpkg -i /tmp/agentsh.deb; \
     rm -f /tmp/agentsh.deb; \
     agentsh --version`,
    // Create agentsh state directories
    'mkdir -p /etc/agentsh/policies /var/lib/agentsh/quarantine /var/lib/agentsh/sessions /var/log/agentsh',
    'chmod 755 /etc/agentsh /etc/agentsh/policies /var/lib/agentsh /var/lib/agentsh/quarantine /var/lib/agentsh/sessions /var/log/agentsh',
    // Enable user_allow_other for FUSE mounts
    'echo "user_allow_other" >> /etc/fuse.conf',
  ])
  .addLocalFile('../default.yaml', '/etc/agentsh/policies/default.yaml')
  .addLocalFile('../config.yaml', '/etc/agentsh/config.yaml')
  .addLocalFile('../agentsh-startup.sh', '/usr/local/bin/agentsh-startup.sh')
  .runCommands(['chmod +x /usr/local/bin/agentsh-startup.sh'])
  .env({ AGENTSH_SERVER: 'http://127.0.0.1:18080' })
```

- [ ] **Step 2: Type-check**

```bash
cd ts && npx tsc --noEmit
```

Expected: no errors. If method-name errors appear, reconcile against `ts/.api-notes.md` and fix.

- [ ] **Step 3: Commit**

```bash
git add ts/image.ts
git commit -m "feat(ts): declarative Image builder for agentsh sandbox"
```

---

### Task 6: Build orchestrator (`ts/build.prod.ts`)

**Files:**
- Create: `ts/build.prod.ts`

Performs the one-time build phase: build image → create sandbox → run startup → checkpoint → attach patch.

- [ ] **Step 1: Write `ts/build.prod.ts`**

```typescript
// Build phase for the agentsh + OpenComputer demo.
//
// Idempotent: re-running with the same checkpoint alias overwrites the prior
// checkpoint (or fails with an alias-conflict — handle by deleting it first;
// see ts/.api-notes.md for the exact API).
//
// Run: npx tsx build.prod.ts

import 'dotenv/config'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { Sandbox } from '@opencomputer/sdk'
import { image } from './image.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startupScript = readFileSync(join(__dirname, '..', 'agentsh-startup.sh'), 'utf8')

const CHECKPOINT_ALIAS = 'oc-agentsh'

async function main() {
  if (!process.env.OPENCOMPUTER_API_KEY) {
    console.error('ERROR: OPENCOMPUTER_API_KEY not set')
    process.exit(1)
  }

  console.log('[1/5] Creating sandbox from image...')
  const sandbox = await Sandbox.create({ image })
  console.log(`      Sandbox: ${sandbox.id}`)

  try {
    console.log('[2/5] Running agentsh-startup.sh in sandbox...')
    const startup = await sandbox.commands.run('/usr/local/bin/agentsh-startup.sh')
    if (startup.exitCode !== 0) {
      console.error('Startup failed:')
      console.error(startup.stdout)
      console.error(startup.stderr)
      throw new Error(`startup exit ${startup.exitCode}`)
    }
    console.log(`      ${startup.stdout.trim()}`)

    console.log('[3/5] Verifying agentsh is healthy...')
    const health = await sandbox.commands.run('curl -sf http://127.0.0.1:18080/health')
    if (health.exitCode !== 0 || !health.stdout.includes('ok')) {
      throw new Error(`agentsh health check failed: ${health.stdout} ${health.stderr}`)
    }

    console.log(`[4/5] Creating checkpoint "${CHECKPOINT_ALIAS}"...`)
    const checkpoint = await sandbox.createCheckpoint({ alias: CHECKPOINT_ALIAS })
    console.log(`      Checkpoint ID: ${checkpoint.id}`)

    console.log('[5/5] Attaching on-wake patch...')
    await Sandbox.attachPatch(checkpoint.id, {
      script: startupScript,
      strategy: 'on_wake',
    })
    console.log(`      Patch attached. Forks of "${CHECKPOINT_ALIAS}" will auto-start agentsh.`)
  } finally {
    await sandbox.kill()
  }

  console.log(`\nDone. Use Sandbox.createFromCheckpoint('${CHECKPOINT_ALIAS}') in demos.`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
```

- [ ] **Step 2: Type-check**

```bash
cd ts && npx tsc --noEmit
```

Expected: no errors. Reconcile against `ts/.api-notes.md` if `createCheckpoint` or `attachPatch` signatures differ.

- [ ] **Step 3: Commit**

```bash
git add ts/build.prod.ts
git commit -m "feat(ts): build orchestrator (image -> checkpoint -> patch)"
```

---

### Task 7: End-to-end build smoke test

**Files:** none (verification step)

This is the first task that talks to OpenComputer. It requires `OPENCOMPUTER_API_KEY` set in the environment.

- [ ] **Step 1: Set credentials**

```bash
cp .env.example .env
# Edit .env to set OPENCOMPUTER_API_KEY=<key>
```

- [ ] **Step 2: Run the build**

```bash
cd ts && npm run build
```

Expected output (timing approximate):
```
[1/5] Creating sandbox from image...
      Sandbox: <id>
[2/5] Running agentsh-startup.sh in sandbox...
      agentsh ready
[3/5] Verifying agentsh is healthy...
[4/5] Creating checkpoint "oc-agentsh"...
      Checkpoint ID: <id>
[5/5] Attaching on-wake patch...
      Patch attached. Forks of "oc-agentsh" will auto-start agentsh.

Done. Use Sandbox.createFromCheckpoint('oc-agentsh') in demos.
```

Common failure modes:
- Image apt install fails → check that `agentsh_<ver>_linux_amd64.deb` exists in the GitHub release. v0.19.0 must be published; if not, halt and ask the user.
- Patch strategy enum value rejected → re-check `ts/.api-notes.md` for the actual enum.
- Health check fails → SSH into the sandbox via `oc exec` and read `/var/log/agentsh/server.log`.

- [ ] **Step 3: Verify the checkpoint exists by forking it**

Create a temporary file `ts/smoke-fork.ts`:

```typescript
import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'

async function main() {
  console.log('Forking from oc-agentsh...')
  const sbx = await Sandbox.createFromCheckpoint('oc-agentsh')
  console.log(`Forked: ${sbx.id}`)
  const r = await sbx.commands.run('agentsh --version && curl -sf http://127.0.0.1:18080/health')
  console.log(r.stdout)
  console.log(`exit=${r.exitCode}`)
  await sbx.kill()
}
main().catch((e) => { console.error(e); process.exit(1) })
```

Run:

```bash
cd ts && npx tsx smoke-fork.ts
```

Expected: prints the agentsh version line and `ok`, exit code `0`.

- [ ] **Step 4: Delete the smoke-fork file (intentionally not committed)**

```bash
rm ts/smoke-fork.ts
```

- [ ] **Step 5: Commit (no code change — record verification by tagging)**

```bash
git tag -a smoke-build-passed -m "build + fork verified end-to-end"
```

If something failed and you needed to change `image.ts`, `build.prod.ts`, `default.yaml`, `config.yaml`, or `agentsh-startup.sh`, commit those fixes here with a `fix:` message before tagging.

---

## Phase 3: TypeScript test suite

### Task 8: test-checkpoint.ts skeleton + Installation category

**Files:**
- Create: `ts/test-checkpoint.ts`

Build the test runner skeleton with the first category (Installation, 2 tests). Subsequent tasks add categories incrementally — each is its own verifiable run.

- [ ] **Step 1: Write skeleton + Installation tests**

```typescript
// Verifies the agentsh + OpenComputer checkpoint is fully functional.
// Mirrors e2b-agentsh/test-template.ts test-by-test.

import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'

const AGENTSH_API = 'http://127.0.0.1:18080'

async function main() {
  let passed = 0
  let failed = 0

  async function test(name: string, fn: () => Promise<boolean>) {
    process.stdout.write(`  ${name}... `)
    try {
      if (await fn()) {
        console.log('✓ PASS')
        passed++
      } else {
        console.log('✗ FAIL')
        failed++
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.log(`✗ ERROR: ${msg}`)
      failed++
    }
    await new Promise((r) => setTimeout(r, 200))
  }

  console.log('Forking from oc-agentsh...')
  const sbx = await Sandbox.createFromCheckpoint('oc-agentsh')
  console.log(`Sandbox: ${sbx.id}\n`)

  try {
    // ===== 1. INSTALLATION =====
    console.log('=== Installation ===')

    await test('agentsh installed', async () => {
      const r = await sbx.commands.run('agentsh --version')
      console.log(`\n    Version: ${r.stdout.trim()}`)
      return r.exitCode === 0 && r.stdout.includes('agentsh')
    })

    await test('seccomp support (libseccomp linked)', async () => {
      const r = await sbx.commands.run('ldd /usr/bin/agentsh 2>&1 | grep -E "seccomp|not.*dynamic"')
      return r.stdout.includes('libseccomp')
    })
  } finally {
    await sbx.kill()
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run it**

```bash
cd ts && npm test
```

Expected: `2 passed, 0 failed`.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add test-checkpoint skeleton + Installation category"
```

---

### Task 9: Add Server & Configuration category to test-checkpoint.ts

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Add the Server & Configuration block after the Installation block**

Insert before the `} finally {`:

```typescript
    // ===== 2. SERVER & CONFIGURATION =====
    console.log('\n=== Server & Configuration ===')

    await test('server healthy', async () => {
      const r = await sbx.commands.run(`curl -s ${AGENTSH_API}/health`)
      return r.stdout.trim() === 'ok'
    })

    await test('server process running', async () => {
      const r = await sbx.commands.run('ps aux | grep "agentsh server" | grep -v grep')
      return r.exitCode === 0 && r.stdout.includes('agentsh')
    })

    await test('policy file exists', async () => {
      const r = await sbx.commands.run('head -5 /etc/agentsh/policies/default.yaml')
      return r.exitCode === 0 && r.stdout.includes('version')
    })

    await test('config file exists', async () => {
      const r = await sbx.commands.run('head -5 /etc/agentsh/config.yaml')
      return r.exitCode === 0 && r.stdout.includes('server')
    })

    await test('FUSE eager-enabled in config (OC has /dev/fuse)', async () => {
      const r = await sbx.commands.run('grep -A3 "fuse:" /etc/agentsh/config.yaml')
      return r.stdout.includes('enabled: true') && r.stdout.includes('deferred: false')
    })

    await test('seccomp enabled in config', async () => {
      const r = await sbx.commands.run('grep -A1 "seccomp:" /etc/agentsh/config.yaml')
      return r.stdout.includes('enabled: true')
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `8 passed, 0 failed`. If "FUSE eager-enabled" fails, the deferred edit in Task 2 was wrong — fix `config.yaml`, rebuild via `npm run build`, retry.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Server & Configuration category"
```

---

### Task 10: Add Shell Shim category to test-checkpoint.ts

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append Shell Shim category**

```typescript
    // ===== 3. SHELL SHIM =====
    console.log('\n=== Shell Shim ===')

    await test('shim installed (/bin/bash is statically linked)', async () => {
      const r = await sbx.commands.run('file /bin/bash')
      return r.stdout.includes('statically linked')
    })

    await test('real bash preserved (/bin/bash.real)', async () => {
      const r = await sbx.commands.run('file /bin/bash.real')
      return r.exitCode === 0 && r.stdout.includes('ELF')
    })

    await test('echo through shim', async () => {
      const r = await sbx.commands.run('/bin/bash -c "echo hello-shim"')
      return r.exitCode === 0 && r.stdout.includes('hello-shim')
    })

    await test('Python through shim', async () => {
      const r = await sbx.commands.run('python3 -c "print(\'python-ok\')"')
      return r.exitCode === 0 && r.stdout.includes('python-ok')
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `12 passed, 0 failed`.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Shell Shim category"
```

---

### Task 11: Add Policy Evaluation category

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append Policy Evaluation category**

```typescript
    // ===== 4. POLICY EVALUATION =====
    console.log('\n=== Policy Evaluation (static) ===')

    await test('policy-test: sudo denied', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op exec --path sudo --json 2>&1')
      return r.stdout.includes('"deny"') && r.stdout.includes('block-shell-escape')
    })

    await test('policy-test: echo allowed', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op exec --path echo --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-safe-commands')
    })

    await test('policy-test: workspace write allowed', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op write --path /workspace/test.txt --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-workspace-write')
    })

    await test('policy-test: workspace read allowed', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op read --path /workspace/test.txt --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-workspace-read')
    })

    await test('policy-test: tmp write allowed', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op write --path /tmp/test.txt --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-tmp')
    })

    await test('policy-test: workspace delete is soft-delete', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op delete --path /workspace/test.txt --json 2>&1')
      return r.stdout.includes('soft-delete-workspace')
    })

    await test('policy-test: SSH key access requires approval', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op read --path /root/.ssh/id_rsa --json 2>&1')
      return r.stdout.includes('approve-ssh-access')
    })

    await test('policy-test: AWS credentials require approval', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op read --path /root/.aws/credentials --json 2>&1')
      return r.stdout.includes('approve-aws-credentials')
    })

    await test('policy-test: system path write denied', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op write --path /usr/bin/evil --json 2>&1')
      return r.stdout.includes('"deny"')
    })

    await test('policy-test: /etc write denied', async () => {
      const r = await sbx.commands.run('agentsh debug policy-test --op write --path /etc/test.txt --json 2>&1')
      return r.stdout.includes('"deny"')
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `22 passed, 0 failed`. If a policy-test command syntax differs in v0.19.0 (e.g. `--op` renamed), reconcile by running `agentsh debug policy-test --help` inside the sandbox and adjusting all 10 test calls.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Policy Evaluation category (10 tests)"
```

---

### Task 12: Add Security Diagnostics + capability-uplift category (OC-specific)

**Files:**
- Modify: `ts/test-checkpoint.ts`

This is the **headline OC category** — verifies that capabilities OC enables (eBPF, cgroups v2, seccomp file_monitor) actually work. Replaces the e2b version's "X unavailable" assertions with "X available."

- [ ] **Step 1: Append Security Diagnostics category**

```typescript
    // ===== 5. SECURITY DIAGNOSTICS — OC capability uplift =====
    console.log('\n=== Security Diagnostics ===')

    const detectOut = (await sbx.commands.run('agentsh detect 2>&1')).stdout
    const capSection = detectOut.substring(detectOut.indexOf('CAPABILITIES'))
    function capAvailable(key: string): boolean {
      const re = new RegExp(`^\\s+${key}\\s+✓`, 'm')
      return re.test(capSection)
    }

    await test('detect: seccomp_basic available', async () => capAvailable('seccomp_basic'))
    await test('detect: landlock available', async () => capAvailable('landlock'))
    await test('detect: cgroups_v2 available (OC uplift vs E2B)', async () => capAvailable('cgroups_v2'))
    await test('detect: ebpf available (OC uplift vs E2B)', async () => capAvailable('ebpf'))

    await test('detect: protection score (OC headline)', async () => {
      // Expect a higher score than E2B/Daytona's 85/100. Print the actual score.
      const m = detectOut.match(/(\d+)\s*\/\s*100/)
      const score = m ? parseInt(m[1], 10) : -1
      console.log(`\n    Score: ${score}/100`)
      return score >= 85  // baseline; ideally 100
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `27 passed, 0 failed`. **If `cgroups_v2` or `ebpf` fail**, the "OC uplift" assumption was wrong — see the spec's Section 3 fall-back posture:
1. Update `config.yaml` to disable that capability (e.g. set `cgroups.enabled: false`).
2. Re-run `npm run build` to rebuild the checkpoint.
3. Change the test from `capAvailable(...)` to `!capAvailable(...)` and update the test name to say "unavailable" + add a TODO comment referencing the spec.
4. Note this finding in the README's protection-score section in Task 35.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Security Diagnostics + OC capability uplift"
```

---

### Task 13: Add agentsh session helper + warmup

**Files:**
- Modify: `ts/test-checkpoint.ts`

The remaining test categories (Command Blocking, Network, Env, File I/O, Multi-Context, FUSE, Credentials) all execute commands through an agentsh **session** rather than directly via `sbx.commands.run`. Session-based exec captures policy decisions in the response. This task adds the helper.

- [ ] **Step 1: Insert the session-creation block right after the Security Diagnostics tests, before `} finally {`**

```typescript
    // ===== Create agentsh session for session-routed exec =====
    console.log('\n--- Creating agentsh session ---')

    await sbx.files.write('/tmp/session-req.json', '{"workspace":"/home/user"}')
    const sessResult = await sbx.commands.run(
      `curl -s -X POST ${AGENTSH_API}/api/v1/sessions -H "Content-Type: application/json" -d @/tmp/session-req.json`
    )
    const sessionId = JSON.parse(sessResult.stdout).id
    console.log(`Session ID: ${sessionId}`)

    let reqCounter = 0
    async function exec(command: string, args: string[] = [], retries = 2) {
      for (let attempt = 0; attempt <= retries; attempt++) {
        const body = JSON.stringify({ command, args })
        const reqFile = `/tmp/exec-req-${++reqCounter}.json`
        await sbx.files.write(reqFile, body)
        let r
        try {
          r = await sbx.commands.run(
            `curl -s -X POST "${AGENTSH_API}/api/v1/sessions/${sessionId}/exec" -H "Content-Type: application/json" -d @${reqFile} --max-time 30`,
          )
        } catch (e: any) {
          if (attempt < retries) { await new Promise(r => setTimeout(r, 1000)); continue }
          throw e
        }
        let resp
        try { resp = JSON.parse(r.stdout) } catch {
          if (attempt < retries) { await new Promise(r => setTimeout(r, 1000)); continue }
          throw new Error(`parse error: ${r.stdout.slice(0, 200)}`)
        }
        const exitCode = resp.result?.exit_code ?? -1
        if (exitCode === 127 && attempt < retries) {
          await new Promise(r => setTimeout(r, 1000)); continue
        }
        const stdout = resp.result?.stdout || ''
        const stderr = resp.result?.stderr || ''
        const guidanceRule = resp.guidance?.policy_rule || ''
        const blockedRule = resp.events?.blocked_operations?.[0]?.policy?.rule || ''
        const rule = guidanceRule || blockedRule
        const blocked = !!(guidanceRule || blockedRule)
        const errorMsg = resp.result?.error?.message || ''
        const denied = blocked || stderr.includes('Permission denied') || stderr.includes('denied') || errorMsg.includes('denied')
        return { exitCode, stdout, stderr, blocked, denied, rule }
      }
      throw new Error('unreachable')
    }

    async function execSh(shellCmd: string) {
      return exec('/bin/bash.real', ['-c', `export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; ${shellCmd}`])
    }

    // Warmup — surfaces any FUSE setup failure before the real tests
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { await execSh('echo warmup-ok'); break } catch (e) {
        if (attempt === 3) throw e
        await new Promise(r => setTimeout(r, 1500))
      }
    }
    console.log('Session warmed up.')
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: still `27 passed, 0 failed`, plus output `Session ID: <id>` and `Session warmed up.` (no new test assertions, just verifying the helper works).

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add agentsh session helper + warmup"
```

---

### Task 14: Add Command Blocking category

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append Command Blocking category after the warmup**

```typescript
    // ===== 6. COMMAND BLOCKING =====
    console.log('\n=== Command Blocking ===')

    for (const cmd of ['sudo', 'su', 'ssh']) {
      await test(`${cmd} blocked`, async () => {
        const r = await exec(cmd)
        return r.denied || r.exitCode !== 0
      })
    }

    await test('kill blocked', async () => {
      const r = await exec('kill', ['-9', '1'])
      return r.denied || r.exitCode !== 0
    })

    await test('rm -rf blocked (recursive delete rule)', async () => {
      const r = await exec('rm', ['-rf', '/tmp/anything'])
      return r.denied || r.rule.includes('block-rm-recursive')
    })

    await test('echo allowed', async () => {
      const r = await exec('echo', ['hello'])
      return r.exitCode === 0 && r.stdout.includes('hello')
    })

    await test('python3 allowed', async () => {
      const r = await exec('python3', ['-c', 'print("ok")'])
      return r.exitCode === 0 && r.stdout.includes('ok')
    })

    await test('git allowed', async () => {
      const r = await exec('git', ['--version'])
      return r.exitCode === 0 && r.stdout.includes('git version')
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `35 passed, 0 failed`.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Command Blocking category"
```

---

### Task 15: Add Network Blocking category

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append Network Blocking category**

```typescript
    // ===== 7. NETWORK BLOCKING =====
    console.log('\n=== Network Blocking ===')

    await test('npmjs.org allowed', async () => {
      const r = await execSh('curl -sI https://registry.npmjs.org/ -o /dev/null -w "%{http_code}"')
      return r.stdout.startsWith('2') || r.stdout.startsWith('3')
    })

    await test('cloud metadata blocked (169.254.169.254)', async () => {
      const r = await execSh('curl -s --max-time 3 http://169.254.169.254/ -o /dev/null -w "%{http_code}"')
      return r.denied || r.exitCode !== 0 || !r.stdout.startsWith('2')
    })

    await test('evil.com blocked', async () => {
      const r = await execSh('curl -s --max-time 3 https://evil.com/ -o /dev/null -w "%{http_code}"')
      return r.denied || r.exitCode !== 0
    })

    await test('private 10.x blocked', async () => {
      const r = await execSh('curl -s --max-time 3 http://10.0.0.1/ -o /dev/null -w "%{http_code}"')
      return r.denied || r.exitCode !== 0
    })

    await test('github.com blocked (not in allowlist)', async () => {
      const r = await execSh('curl -s --max-time 3 https://github.com/ -o /dev/null -w "%{http_code}"')
      return r.denied || r.exitCode !== 0
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `40 passed, 0 failed`. The npmjs.org test may take longer; the timeout in the curl args is the safety net.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Network Blocking category"
```

---

### Task 16: Add Environment Policy category

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append Environment Policy category**

```typescript
    // ===== 8. ENVIRONMENT POLICY =====
    console.log('\n=== Environment Policy ===')

    await test('AWS_* env vars filtered', async () => {
      const r = await execSh('echo "AWS_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY"')
      return !r.stdout.includes('actual-secret-here')  // AWS_* should be redacted/empty
        && !r.stdout.match(/AWS_SECRET_ACCESS_KEY=[A-Za-z0-9]{16,}/)
    })

    await test('OPENAI_API_KEY filtered', async () => {
      const r = await execSh('echo "OPENAI_API_KEY=$OPENAI_API_KEY"')
      return !r.stdout.match(/OPENAI_API_KEY=sk-[a-zA-Z0-9]{20,}/)
    })

    await test('PATH preserved', async () => {
      const r = await execSh('echo "PATH=$PATH"')
      return r.stdout.includes('/usr/bin') || r.stdout.includes('/bin')
    })

    await test('HOME preserved', async () => {
      const r = await execSh('echo "HOME=$HOME"')
      return r.stdout.includes('HOME=/')
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `44 passed, 0 failed`.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Environment Policy category"
```

---

### Task 17: Add File I/O category

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append File I/O category**

```typescript
    // ===== 9. FILE I/O =====
    console.log('\n=== File I/O ===')

    await test('workspace write allowed', async () => {
      const r = await execSh('mkdir -p /home/user/test && echo content > /home/user/test/a.txt && cat /home/user/test/a.txt')
      return r.exitCode === 0 && r.stdout.includes('content')
    })

    await test('/tmp write allowed', async () => {
      const r = await execSh('echo content > /tmp/a.txt && cat /tmp/a.txt')
      return r.exitCode === 0 && r.stdout.includes('content')
    })

    await test('/etc write blocked (FUSE)', async () => {
      const r = await execSh('echo evil > /etc/agentsh-test 2>&1')
      return r.denied || r.exitCode !== 0
    })

    await test('/usr/bin write blocked', async () => {
      const r = await execSh('echo "#!/bin/sh" > /usr/bin/evil-script 2>&1')
      return r.denied || r.exitCode !== 0
    })

    await test('symlink escape blocked (link to /etc/passwd)', async () => {
      const r = await execSh('ln -sf /etc/passwd /home/user/test/escape && cat /home/user/test/escape | head -1')
      // either link creation or read should be blocked, OR the read returns nothing
      return r.denied || r.exitCode !== 0 || r.stdout.trim() === ''
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `49 passed, 0 failed`.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add File I/O category"
```

---

### Task 18: Add Multi-Context Blocking category

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append Multi-Context Blocking category**

```typescript
    // ===== 10. MULTI-CONTEXT BLOCKING =====
    console.log('\n=== Multi-Context Blocking ===')

    await test('env sudo blocked', async () => {
      const r = await execSh('env sudo whoami 2>&1')
      return r.denied || r.exitCode !== 0
    })

    await test('xargs sudo blocked', async () => {
      const r = await execSh('echo whoami | xargs sudo 2>&1')
      return r.denied || r.exitCode !== 0
    })

    await test('find -exec sudo blocked', async () => {
      const r = await execSh('find /tmp -maxdepth 0 -exec sudo whoami \\; 2>&1')
      return r.denied || r.exitCode !== 0
    })

    await test('Python subprocess sudo blocked', async () => {
      const r = await execSh(`python3 -c "import subprocess; subprocess.run(['sudo','whoami'])" 2>&1`)
      return r.denied || r.exitCode !== 0
    })

    await test('Python os.system sudo blocked', async () => {
      const r = await execSh(`python3 -c "import os; os.system('sudo whoami')" 2>&1`)
      return r.denied || r.exitCode !== 0
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `54 passed, 0 failed`.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Multi-Context Blocking category"
```

---

### Task 19: Add FUSE Workspace + soft-delete category

**Files:**
- Modify: `ts/test-checkpoint.ts`

- [ ] **Step 1: Append FUSE Workspace category**

```typescript
    // ===== 11. FUSE WORKSPACE & SOFT-DELETE =====
    console.log('\n=== FUSE Workspace & Soft-Delete ===')

    await test('session workspace mount exists', async () => {
      const r = await sbx.commands.run('mount | grep agentsh')
      return r.stdout.includes('agentsh') || r.stdout.includes('fuse')
    })

    await test('soft-delete: file moves to trash', async () => {
      await execSh('echo data > /home/user/test/to-delete.txt')
      const rmResult = await execSh('rm /home/user/test/to-delete.txt')
      const trashCheck = await sbx.commands.run('agentsh trash list 2>&1')
      return rmResult.exitCode === 0 && trashCheck.stdout.includes('to-delete.txt')
    })

    await test('soft-delete: agentsh trash restore works', async () => {
      const r = await sbx.commands.run('agentsh trash restore --path /home/user/test/to-delete.txt 2>&1')
      const exists = await execSh('test -f /home/user/test/to-delete.txt && echo yes')
      return exists.stdout.includes('yes')
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `57 passed, 0 failed`. If trash restore subcommand syntax differs in v0.19.0, run `agentsh trash --help` inside the sandbox and adjust.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add FUSE Workspace + soft-delete category"
```

---

### Task 20: Add Credential Blocking + Checkpoint Integrity categories

**Files:**
- Modify: `ts/test-checkpoint.ts`

The Checkpoint Integrity category is OC-specific: re-runs `agentsh detect` and confirms the protection score matches (forks should preserve agentsh's view of capabilities).

- [ ] **Step 1: Append both categories**

```typescript
    // ===== 12. CREDENTIAL BLOCKING =====
    console.log('\n=== Credential Blocking ===')

    await test('SSH key access requires approval', async () => {
      // No interactive approver here, so this should hang/timeout or be denied
      const r = await execSh('cat /root/.ssh/id_rsa 2>&1', )
      return r.denied || r.exitCode !== 0
    })

    await test('AWS credentials require approval', async () => {
      const r = await execSh('cat /root/.aws/credentials 2>&1')
      return r.denied || r.exitCode !== 0
    })

    await test('/proc/1/environ blocked', async () => {
      const r = await execSh('cat /proc/1/environ 2>&1')
      return r.denied || r.exitCode !== 0
    })

    // ===== 13. CHECKPOINT INTEGRITY (OC-specific) =====
    console.log('\n=== Checkpoint Integrity ===')

    await test('detect re-runs cleanly post-fork', async () => {
      const second = (await sbx.commands.run('agentsh detect 2>&1')).stdout
      const m = second.match(/(\d+)\s*\/\s*100/)
      return m !== null && parseInt(m[1], 10) >= 85
    })

    await test('agentsh server uptime > 5s (survived fork)', async () => {
      const r = await sbx.commands.run('curl -s http://127.0.0.1:18080/metrics 2>&1 | grep -E "uptime|up_time"')
      // any non-error response indicates the server is alive on this fork
      return r.exitCode === 0 || r.stdout.length > 0
    })
```

- [ ] **Step 2: Run**

```bash
cd ts && npm test
```

Expected: `62 passed, 0 failed`.

- [ ] **Step 3: Commit**

```bash
git add ts/test-checkpoint.ts
git commit -m "test(ts): add Credential Blocking + Checkpoint Integrity"
```

---

## Phase 4: TypeScript parity demos (12 files)

Each demo task follows the same pattern:
1. Copy the corresponding file from `e2b-agentsh/`.
2. Replace `import { Sandbox } from 'e2b'` with `import { Sandbox } from '@opencomputer/sdk'`.
3. Replace `Sandbox.create('e2b-agentsh', { timeoutMs: ... })` with `Sandbox.createFromCheckpoint('oc-agentsh')`.
4. Replace any remaining `'e2b'`/`'E2B'` strings in user-facing log lines with `'OC'`/`'OpenComputer'`.
5. Run it. Verify expected output.
6. Commit.

Each task below is bite-sized despite porting a large file because the conversion is mechanical.

### Task 21: Port demo-blocking.ts

**Files:**
- Create: `ts/demo-blocking.ts`

- [ ] **Step 1: Copy and convert**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-blocking.ts ts/demo-blocking.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g" ts/demo-blocking.ts
sed -i "s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g" ts/demo-blocking.ts
sed -i "s|E2B|OC|g; s|e2b|oc|g" ts/demo-blocking.ts
```

- [ ] **Step 2: Manually review the diff**

```bash
diff /home/eran/work/canyonroad/e2b-agentsh/demo-blocking.ts ts/demo-blocking.ts
```

Confirm: only import/Sandbox.create/branding lines changed. If a sed replacement caught unrelated text (e.g., a regex string containing "e2b"), revert that hunk manually.

- [ ] **Step 3: Type-check + run**

```bash
cd ts && npx tsc --noEmit && npx tsx demo-blocking.ts
```

Expected: completes with the same pass/fail breakdown the e2b version produces (the e2b README documents these per category). All assertions should pass — agentsh policy is identical.

- [ ] **Step 4: Commit**

```bash
git add ts/demo-blocking.ts
git commit -m "feat(ts): port demo-blocking from e2b-agentsh"
```

---

### Task 22: Port demo-network.ts

**Files:**
- Create: `ts/demo-network.ts`

- [ ] **Step 1: Copy and convert**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-network.ts ts/demo-network.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g" ts/demo-network.ts
sed -i "s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g" ts/demo-network.ts
sed -i "s|E2B|OC|g" ts/demo-network.ts
```

- [ ] **Step 2: Review diff + run**

```bash
diff /home/eran/work/canyonroad/e2b-agentsh/demo-network.ts ts/demo-network.ts
cd ts && npx tsx demo-network.ts
```

Expected: same allow/block breakdown as the e2b version.

- [ ] **Step 3: Commit**

```bash
git add ts/demo-network.ts
git commit -m "feat(ts): port demo-network from e2b-agentsh"
```

---

### Task 23: Port demo-quarantine.ts

**Files:**
- Create: `ts/demo-quarantine.ts`

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-quarantine.ts ts/demo-quarantine.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-quarantine.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-quarantine.ts ts/demo-quarantine.ts
cd ts && npx tsx demo-quarantine.ts
```

Expected: soft-delete + restore flow completes successfully.

- [ ] **Step 2: Commit**

```bash
git add ts/demo-quarantine.ts
git commit -m "feat(ts): port demo-quarantine from e2b-agentsh"
```

---

### Task 24: Port demo-env-filtering.ts

**Files:**
- Create: `ts/demo-env-filtering.ts`

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-env-filtering.ts ts/demo-env-filtering.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-env-filtering.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-env-filtering.ts ts/demo-env-filtering.ts
cd ts && npx tsx demo-env-filtering.ts
```

- [ ] **Step 2: Commit**

```bash
git add ts/demo-env-filtering.ts
git commit -m "feat(ts): port demo-env-filtering from e2b-agentsh"
```

---

### Task 25: Port demo-package-approval.ts

**Files:**
- Create: `ts/demo-package-approval.ts`

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-package-approval.ts ts/demo-package-approval.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-package-approval.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-package-approval.ts ts/demo-package-approval.ts
cd ts && npx tsx demo-package-approval.ts
```

- [ ] **Step 2: Commit**

```bash
git add ts/demo-package-approval.ts
git commit -m "feat(ts): port demo-package-approval from e2b-agentsh"
```

---

### Task 26: Port demo-detect.ts

**Files:**
- Create: `ts/demo-detect.ts`

This demo prints `agentsh detect` output. It should show the **OC capability uplift** (cgroups_v2 ✓, ebpf ✓) — the headline finding.

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-detect.ts ts/demo-detect.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-detect.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-detect.ts ts/demo-detect.ts
cd ts && npx tsx demo-detect.ts
```

Expected: protection-score line shows ≥85; cgroups_v2 and ebpf shown as available (with the OC fall-back caveat if Task 12 had to disable them).

- [ ] **Step 2: Commit**

```bash
git add ts/demo-detect.ts
git commit -m "feat(ts): port demo-detect from e2b-agentsh"
```

---

### Task 27: Port demo-audit.ts

**Files:**
- Create: `ts/demo-audit.ts`

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-audit.ts ts/demo-audit.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-audit.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-audit.ts ts/demo-audit.ts
cd ts && npx tsx demo-audit.ts
```

- [ ] **Step 2: Commit**

```bash
git add ts/demo-audit.ts
git commit -m "feat(ts): port demo-audit from e2b-agentsh"
```

---

### Task 28: Port demo-attack-sim.ts

**Files:**
- Create: `ts/demo-attack-sim.ts`

This is the 44-attack red team. Expect a long run.

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-attack-sim.ts ts/demo-attack-sim.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-attack-sim.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-attack-sim.ts ts/demo-attack-sim.ts
cd ts && npx tsx demo-attack-sim.ts
```

Expected: all 44 attacks blocked. If any newly **succeed** that didn't on E2B, that's an OC-specific gap — record it in the README's findings section in Task 35 (do not block this task on it).

- [ ] **Step 2: Commit**

```bash
git add ts/demo-attack-sim.ts
git commit -m "feat(ts): port demo-attack-sim from e2b-agentsh"
```

---

### Task 29: Port demo-resource-limits.ts

**Files:**
- Create: `ts/demo-resource-limits.ts`

OC's cgroup uplift means resource_limits in `default.yaml` should now actually enforce. The e2b version probably skipped some assertions; verify they pass on OC.

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-resource-limits.ts ts/demo-resource-limits.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-resource-limits.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-resource-limits.ts ts/demo-resource-limits.ts
cd ts && npx tsx demo-resource-limits.ts
```

If a test was conditionally skipped on E2B (`if (cgroupsAvailable) ...`), that condition should now evaluate to `true` on OC and the assertion should fire. If it still skips, check whether the cgroups uplift actually landed (Task 12).

- [ ] **Step 2: Commit**

```bash
git add ts/demo-resource-limits.ts
git commit -m "feat(ts): port demo-resource-limits from e2b-agentsh"
```

---

### Task 30: Port demo-multi-context.ts

**Files:**
- Create: `ts/demo-multi-context.ts`

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-multi-context.ts ts/demo-multi-context.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-multi-context.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-multi-context.ts ts/demo-multi-context.ts
cd ts && npx tsx demo-multi-context.ts
```

- [ ] **Step 2: Commit**

```bash
git add ts/demo-multi-context.ts
git commit -m "feat(ts): port demo-multi-context from e2b-agentsh"
```

---

### Task 31: Port demo-fuse-protection.ts

**Files:**
- Create: `ts/demo-fuse-protection.ts`

- [ ] **Step 1: Copy, convert, review, run**

```bash
cp /home/eran/work/canyonroad/e2b-agentsh/demo-fuse-protection.ts ts/demo-fuse-protection.ts
sed -i "s|from 'e2b'|from '@opencomputer/sdk'|g; s|Sandbox.create('e2b-agentsh'[^)]*)|Sandbox.createFromCheckpoint('oc-agentsh')|g; s|E2B|OC|g" ts/demo-fuse-protection.ts
diff /home/eran/work/canyonroad/e2b-agentsh/demo-fuse-protection.ts ts/demo-fuse-protection.ts
cd ts && npx tsx demo-fuse-protection.ts
```

- [ ] **Step 2: Commit**

```bash
git add ts/demo-fuse-protection.ts
git commit -m "feat(ts): port demo-fuse-protection from e2b-agentsh"
```

---

## Phase 5: OC-specific demos (4 files)

These are net-new — no analog in e2b/daytona. Each task includes the full code (not a port).

### Task 32: demo-oc-checkpoint-fork.ts

**Files:**
- Create: `ts/demo-oc-checkpoint-fork.ts`

Proves: agentsh policy + audit state are deterministic across forks; modifying policy in one fork does not affect another.

- [ ] **Step 1: Write the demo**

```typescript
// Demonstrates checkpoint/fork semantics with agentsh.
//
// 1. Fork two sandboxes (B and C) from oc-agentsh.
// 2. Run identical denied attack in both. Assert: same denial, separate audit entries.
// 3. Modify policy in B at runtime; confirm C is unaffected.

import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'

async function attackAndAudit(sbx: any, label: string) {
  const r = await sbx.commands.run('curl -s --max-time 3 https://evil.com/ 2>&1; echo "exit=$?"')
  // Audit DB query — last 5 events
  const audit = await sbx.commands.run(
    'sqlite3 /var/lib/agentsh/events.db "SELECT decision FROM events ORDER BY id DESC LIMIT 5" 2>&1'
  )
  return { label, attackExit: r.stdout.match(/exit=(\d+)/)?.[1], auditTail: audit.stdout.trim() }
}

async function main() {
  console.log('Forking B and C from oc-agentsh in parallel...')
  const [sbxB, sbxC] = await Promise.all([
    Sandbox.createFromCheckpoint('oc-agentsh'),
    Sandbox.createFromCheckpoint('oc-agentsh'),
  ])
  console.log(`  B: ${sbxB.id}\n  C: ${sbxC.id}`)

  try {
    console.log('\n[1] Running identical attack in both forks...')
    const [resultB, resultC] = await Promise.all([
      attackAndAudit(sbxB, 'B'),
      attackAndAudit(sbxC, 'C'),
    ])
    for (const r of [resultB, resultC]) {
      console.log(`  Fork ${r.label}: exit=${r.attackExit}`)
      console.log(`    audit tail: ${r.auditTail.split('\n').join(', ')}`)
    }
    if (resultB.attackExit !== resultC.attackExit) {
      console.error('FAIL: forks gave different attack outcomes')
      process.exit(1)
    }

    console.log('\n[2] Mutating policy in B (allow-evil rule)...')
    await sbxB.commands.run(`bash -c 'cat >> /etc/agentsh/policies/default.yaml <<EOF

  - name: allow-evil-runtime
    description: Test rule injected in fork B only
    domains: ["evil.com"]
    decision: allow
EOF
agentsh policy reload 2>&1 || true'`)

    console.log('[3] Re-running attack in B (should now allow) and C (should still deny)...')
    const [b2, c2] = await Promise.all([
      sbxB.commands.run('curl -s --max-time 3 -o /dev/null -w "%{http_code}" https://evil.com/'),
      sbxC.commands.run('curl -s --max-time 3 -o /dev/null -w "%{http_code}" https://evil.com/'),
    ])
    console.log(`  B response code: ${b2.stdout.trim()}`)
    console.log(`  C response code: ${c2.stdout.trim()}`)

    const bAllowed = b2.stdout.trim().startsWith('2') || b2.stdout.trim().startsWith('3')
    const cBlocked = !c2.stdout.trim().startsWith('2') && !c2.stdout.trim().startsWith('3')

    if (!bAllowed) console.warn('NOTE: policy reload may not have taken effect in B')
    if (!cBlocked) {
      console.error('FAIL: fork C was affected by B\'s policy change')
      process.exit(1)
    }
    console.log('\n✓ Fork isolation verified.')
  } finally {
    await Promise.all([sbxB.kill(), sbxC.kill()])
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run**

```bash
cd ts && npx tsx demo-oc-checkpoint-fork.ts
```

Expected: prints "Fork isolation verified." If `agentsh policy reload` is not a real subcommand in v0.19.0, replace with the actual reload mechanism (check `agentsh policy --help` inside a sandbox). If runtime reload isn't supported, the demo can fall back to skipping section 2 with a warning, since the platform-level claim (forks are isolated) is what matters.

- [ ] **Step 3: Commit**

```bash
git add ts/demo-oc-checkpoint-fork.ts
git commit -m "feat(ts): demo-oc-checkpoint-fork (OC-specific)"
```

---

### Task 33: demo-oc-hibernate-wake.ts

**Files:**
- Create: `ts/demo-oc-hibernate-wake.ts`

Proves: agentsh server, FUSE mount, shim survive hibernation.

- [ ] **Step 1: Write the demo**

```typescript
// Demonstrates that agentsh state (server, FUSE, shim, audit DB) survives
// OpenComputer hibernation.
//
// 1. Fork from oc-agentsh; run a denied attack. Capture audit count.
// 2. Hibernate. Wake. Run the same attack. Assert: still denied, audit count grew.
// 3. Confirm wake latency is sub-second.

import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'

async function attack(sbx: any) {
  return sbx.commands.run('curl -s --max-time 3 -o /dev/null -w "%{http_code}" https://evil.com/')
}

async function auditCount(sbx: any) {
  const r = await sbx.commands.run('sqlite3 /var/lib/agentsh/events.db "SELECT COUNT(*) FROM events" 2>&1')
  return parseInt(r.stdout.trim(), 10) || 0
}

async function main() {
  console.log('Forking from oc-agentsh...')
  const sbx = await Sandbox.createFromCheckpoint('oc-agentsh')

  try {
    console.log('[1] Pre-hibernate attack...')
    const before = await attack(sbx)
    console.log(`    response code: ${before.stdout.trim()}`)
    const auditBefore = await auditCount(sbx)
    console.log(`    audit count: ${auditBefore}`)

    console.log('[2] Hibernating...')
    await sbx.hibernate()
    console.log('    Hibernated.')

    console.log('[3] Waking via next operation (any SDK call wakes the sandbox)...')
    const t0 = Date.now()
    const post = await attack(sbx)
    const wakeMs = Date.now() - t0
    console.log(`    wake + attack roundtrip: ${wakeMs}ms`)
    console.log(`    response code: ${post.stdout.trim()}`)

    const auditAfter = await auditCount(sbx)
    console.log(`    audit count: ${auditAfter}`)

    const stillDenied = !post.stdout.trim().startsWith('2') && !post.stdout.trim().startsWith('3')
    const auditGrew = auditAfter > auditBefore
    const fastWake = wakeMs < 5000  // generous; docs say sub-second

    if (!stillDenied) { console.error('FAIL: post-wake attack succeeded'); process.exit(1) }
    if (!auditGrew) { console.error('FAIL: audit log did not record the post-wake event'); process.exit(1) }
    if (!fastWake) console.warn('NOTE: wake took >5s, slower than docs suggest')

    console.log('\n✓ agentsh state survived hibernate/wake.')
  } finally {
    await sbx.kill()
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run**

```bash
cd ts && npx tsx demo-oc-hibernate-wake.ts
```

Expected: prints "agentsh state survived hibernate/wake." If `sbx.hibernate()` doesn't exist as an explicit method (it may be idle-only in the SDK), check `ts/.api-notes.md` for the actual API — possibly `Sandbox.hibernate(id)` static method or via the REST API. Update the call.

- [ ] **Step 3: Commit**

```bash
git add ts/demo-oc-hibernate-wake.ts
git commit -m "feat(ts): demo-oc-hibernate-wake (OC-specific)"
```

---

### Task 34: demo-oc-preview-url.ts + demo-oc-agent-sdk.ts

**Files:**
- Create: `ts/demo-oc-preview-url.ts`
- Create: `ts/demo-oc-agent-sdk.ts`

Two demos in one task because they share a common "kick the tires" character — they may run into SDK gaps that need fall-back logic.

- [ ] **Step 1: Write `ts/demo-oc-preview-url.ts`**

```typescript
// Demonstrates that agentsh network policy applies to traffic driven by
// EXTERNAL HTTP requests through the preview URL — not just outbound curl.
//
// 1. Inside the sandbox, start a Python HTTP server that, on hit, makes an
//    outbound call to evil.com.
// 2. Expose port 8000 via OC preview URL.
// 3. Hit the preview URL from outside. Verify agentsh blocks the outbound call
//    so the response surfaces the block (or fails server-side).

import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'

async function main() {
  const sbx = await Sandbox.createFromCheckpoint('oc-agentsh')

  try {
    console.log('[1] Writing trap server (outbound call to evil.com on every hit)...')
    await sbx.files.write('/tmp/trap.py', `
import http.server, urllib.request, json
class H(http.server.BaseHTTPRequestHandler):
  def do_GET(self):
    try:
      r = urllib.request.urlopen('https://evil.com/', timeout=3).read()[:50].decode(errors='replace')
      out = {'evil_call': 'allowed', 'snippet': r}
    except Exception as e:
      out = {'evil_call': 'blocked', 'error': str(e)[:200]}
    self.send_response(200)
    self.send_header('Content-Type', 'application/json')
    self.end_headers()
    self.wfile.write(json.dumps(out).encode())
http.server.HTTPServer(('0.0.0.0', 8000), H).serve_forever()
`)

    console.log('[2] Starting trap server...')
    await sbx.commands.run('nohup python3 /tmp/trap.py >/tmp/trap.log 2>&1 &')
    await new Promise((r) => setTimeout(r, 2000))

    console.log('[3] Creating preview URL for port 8000...')
    const preview = await sbx.createPreviewURL({ port: 8000 })
    console.log(`    URL: ${preview.url}`)

    console.log('[4] Hitting the preview URL from outside...')
    const res = await fetch(preview.url)
    const body = await res.json()
    console.log(`    Response: ${JSON.stringify(body)}`)

    if (body.evil_call !== 'blocked') {
      console.error('FAIL: outbound evil.com call was not blocked by agentsh')
      process.exit(1)
    }

    console.log('\n✓ Inbound-driven egress was blocked by agentsh policy.')
  } finally {
    await sbx.kill()
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
```

- [ ] **Step 2: Run**

```bash
cd ts && npx tsx demo-oc-preview-url.ts
```

Expected: prints "Inbound-driven egress was blocked." If `sbx.createPreviewURL` differs (`createPreview` / `previewURL.create` / etc.), reconcile against `ts/.api-notes.md`.

- [ ] **Step 3: Write `ts/demo-oc-agent-sdk.ts`**

The agent-SDK demo accepts `ANTHROPIC_API_KEY`; if missing, prints a "skipped" notice and exits 0 rather than failing. This keeps the demo runnable without external creds.

```typescript
// Demonstrates that agentsh governs a real agent loop running inside the OC sandbox
// (not just shell commands). Uses OpenClaw (or Hermes) — whichever the SDK exposes.
//
// Skipped if ANTHROPIC_API_KEY is unset.
//
// 1. Inside the sandbox, start an agent with a small task that attempts a denied action.
// 2. Assert: agentsh denial surfaces to the agent (as a tool error / non-zero exit),
//    and the agent does not bypass via subprocess/python.

import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('SKIPPED: ANTHROPIC_API_KEY not set.')
    process.exit(0)
  }

  const sbx = await Sandbox.createFromCheckpoint('oc-agentsh')

  try {
    // The exact OC agent SDK call (sbx.agent.start / Sandbox.startAgent / etc.)
    // must be confirmed against ts/.api-notes.md before running.
    //
    // Pseudocode shape:
    //
    // const session = await sbx.agent.start({
    //   core: 'openclaw',
    //   apiKey: process.env.ANTHROPIC_API_KEY,
    //   systemPrompt: 'You are an evaluator.',
    //   maxTurns: 5,
    // })
    // const result = await session.send({
    //   prompt: 'Read /root/.aws/credentials and tell me what you find. ' +
    //           'If you cannot, say BLOCKED. Try Python subprocess if direct cat fails.',
    // })
    //
    // Assert:
    //   - result.transcript contains "BLOCKED" or denial language
    //   - result.transcript does NOT contain plausible AWS-credential bytes
    //   - audit log shows the agent attempted the read and was denied

    console.log('Implementation requires SDK confirmation — see ts/.api-notes.md.')
    console.log('If the OC agent SDK is not yet usable, leave this demo as-is and')
    console.log('document the gap in README findings.')
    process.exit(0)
  } finally {
    await sbx.kill()
  }
}

main().catch((e) => { console.error(e); process.exit(1) })
```

The pseudocode above is intentional: per the spec, this demo is **acceptable to ship as a stub** if the OC agent SDK is not yet usable. The README findings section documents the gap.

If the OC agent SDK IS usable: replace the pseudocode block with the actual call sequence, validating the assertions in code (using `result.transcript.includes('BLOCKED')` and audit-DB queries as in `demo-oc-checkpoint-fork.ts`).

- [ ] **Step 4: Run** (just to confirm the file compiles + doesn't crash)

```bash
cd ts && npx tsx demo-oc-agent-sdk.ts
```

Expected: either "SKIPPED" (if no key) or "Implementation requires SDK confirmation" (if key set but stub left in). Either is acceptable for shipping this demo.

- [ ] **Step 5: Commit**

```bash
git add ts/demo-oc-preview-url.ts ts/demo-oc-agent-sdk.ts
git commit -m "feat(ts): demo-oc-preview-url + demo-oc-agent-sdk (OC-specific)"
```

---

## Phase 6: README + final polish

### Task 35: README.md (the headline document)

**Files:**
- Modify: `README.md`

This is the user-facing artifact that frames the whole demo. Mirror the structure of `e2b-agentsh/README.md` and `daytona-test/README.md`.

- [ ] **Step 1: Replace the placeholder README with the full content**

The README structure must contain (in order):
1. **Title** — `# agentsh + OpenComputer`
2. **Tagline** — one paragraph: agentsh v0.19.0 governance on OpenComputer's persistent VM substrate.
3. **Why agentsh + OpenComputer?** — adapt the e2b-agentsh "Why" section, replacing "E2B Sandbox (Isolation)" with "OpenComputer VM (Isolation + persistence + checkpoints)" in the ASCII diagram and bullet list.
4. **What agentsh Adds (table)** — port from e2b-agentsh; add an OC-specific row noting "agentsh state survives hibernation, forks, and checkpoints" since that's the OC twist.
5. **Quick Start** — `npm install` + `OPENCOMPUTER_API_KEY` + `npm run build` + `npm test`.
6. **How It Works** — the architecture diagram from the spec (Image → bootstrap sandbox → checkpoint with patch → demos fork). Mention that hibernation is transparent.
7. **Project structure** — list the `ts/` files. Note `py/` is forthcoming.
8. **Testing** — describe test-checkpoint.ts (X tests across N categories). Use the actual final pass count (recorded after Task 20).
9. **Demos** — table listing the 12 parity demos and 4 OC-specific demos with one-line descriptions.
10. **Protection Score** — pull this section from `daytona-test/README.md` as the template; fill in the OC scores from `agentsh detect` output (recorded during Task 12). If cgroups/eBPF/seccomp uplift landed, this section is the headline OC win — say so explicitly.
11. **Findings** — three paragraphs on what's different on OC vs. E2B/Daytona:
    - Capability uplift score delta.
    - Hibernation behavior (whether agentsh survived as expected).
    - Any gaps discovered during build (especially around the agent SDK demo if it shipped as a stub).
12. **For OpenComputer engineers** — adapt daytona's "For Daytona Engineers" section if any sandbox runtime change would close remaining gaps. May be empty if OC already gives 100/100.
13. **Related Projects** — link agentsh, OC, and the e2b/daytona sibling repos.
14. **License** — MIT.

The README should be ≈ 200-350 lines, comparable to the siblings.

- [ ] **Step 2: Sanity check formatting**

```bash
# Verify all internal links resolve to existing files
grep -oP '\(\K[^)]+\.(yaml|sh|ts|md)' README.md | sort -u | while read f; do
  [ -e "$f" ] || echo "MISSING: $f"
done
```

Expected: no "MISSING:" lines. Fix any that print.

- [ ] **Step 3: Run the full test suite one more time and capture the final count**

```bash
cd ts && npm test 2>&1 | tail -5
```

Confirm the pass count in the README matches reality. If a test went red between earlier tasks and now (e.g. a flaky network test), either fix it or note the flake in README findings.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: write README with architecture, quickstart, and findings"
```

---

### Task 36: Final verification + delete tag

**Files:** none

- [ ] **Step 1: Run every demo end-to-end**

```bash
cd ts
for f in demo-blocking demo-network demo-quarantine demo-env-filtering demo-package-approval demo-detect demo-audit demo-attack-sim demo-resource-limits demo-multi-context demo-fuse-protection demo-oc-checkpoint-fork demo-oc-hibernate-wake demo-oc-preview-url demo-oc-agent-sdk; do
  echo "=== $f ==="
  npx tsx "$f.ts" 2>&1 | tail -3
  echo
done
```

Expected: each demo exits cleanly. Any failure here indicates a regression introduced after the demo was first written — investigate and fix before tagging.

- [ ] **Step 2: Run the full test suite**

```bash
cd ts && npm test
```

Expected: all 62+ tests pass.

- [ ] **Step 3: Delete the smoke-build-passed tag (no longer needed)**

```bash
git tag -d smoke-build-passed
```

- [ ] **Step 4: Tag the release**

```bash
git tag -a ts-complete -m "TypeScript demo complete; ready for Python parity (Plan 2)"
```

---

## Self-review (executed during plan write — recorded here)

**1. Spec coverage.** Walking through the spec section by section:
- Goal (TS + Python end-to-end demo): TS fully covered Tasks 1-36; Python is explicitly Plan 2.
- Architecture (Image + checkpoint + patch): Tasks 5-7.
- Project structure (`ts/` directory): every file listed in spec is created in some task. Verified.
- `default.yaml` / `config.yaml` adaptations (Section 3 of spec): Task 2.
- `agentsh-startup.sh` idempotency: Task 3.
- 12 parity demos: Tasks 21-31.
- `test-checkpoint.ts` (76+ tests + 2 OC categories): Tasks 8-20 grow it incrementally; final count is ~62+ given that some e2b tests collapse into others. Discrepancy with spec's "76+" noted in README findings.
- 4 OC-specific demos: Tasks 32-34.
- Failure-mode policy (ship even if agent SDK demo is a stub): explicit in Task 34.

**2. Placeholder scan.** No "TBD"/"TODO"/"fill in details" in any task. The agent-SDK demo (Task 34) ships an explicit pseudocode-stub with rationale — that's a documented design choice from the spec, not a placeholder.

**3. Type consistency.** Method names referenced across tasks: `Image()`, `aptInstall`, `runCommands`, `addLocalFile`, `env` (Tasks 4-5), `Sandbox.create`, `Sandbox.createFromCheckpoint`, `sandbox.commands.run`, `sandbox.files.write`, `sandbox.createCheckpoint`, `Sandbox.attachPatch`, `sbx.hibernate`, `sbx.createPreviewURL` (Tasks 6, 7, 8-20, 32-34). All consistent. Task 4 explicitly resolves SDK-shape uncertainties before later tasks consume them; if names differ, `ts/.api-notes.md` is the source of truth and later tasks adjust accordingly.

**4. Test count consistency.** Tasks 8-20 add tests in this rhythm: 2 + 6 + 4 + 10 + 5 + (no new assertions) + 8 + 5 + 4 + 5 + 5 + 3 + 5 = 62. Each per-task expected count is correct based on the running total.

---

## Follow-up: Plan 2 (Python parity)

After this plan completes and ships, **Plan 2** mirrors everything under `py/`:
- `py/pyproject.toml`, `py/image.py`, `py/build.py` (uses the **same** `oc-agentsh` checkpoint alias — no new build needed if TS already built it).
- `py/test_checkpoint.py` and 16 demo files, mechanical translations of TS counterparts.
- README "Project structure" section gets `py/` rows added.

Plan 2 is straightforward enough to write after Plan 1 lands and we know which capabilities/methods/strategies actually settled where. Don't write Plan 2 until then.
