// Verifies the agentsh + OpenComputer "oc-agentsh" checkpoint is fully
// functional. Mirrors e2b-agentsh/test-template.ts test-by-test, with
// OC-specific adaptations.
//
// Run: npm test (from ts/ directory)

import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'
import { findCheckpointId } from './lib.js'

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
  const id = await findCheckpointId()
  const sbx = await Sandbox.createFromCheckpoint(id)
  console.log(`Sandbox: ${sbx.sandboxId}`)

  // The on-fork patch runs agentsh-startup.sh; wait for the server to be
  // healthy before running any tests.
  process.stdout.write('Waiting for agentsh patch to fire')
  let ready = false
  for (let i = 0; i < 30; i++) {
    const r = await sbx.exec.run(`curl -sf ${AGENTSH_API}/health`)
    if (r.exitCode === 0 && r.stdout.includes('ok')) { ready = true; break }
    process.stdout.write('.')
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (!ready) {
    console.log(' FAILED')
    console.error('agentsh server did not become healthy within 30s — patch may not have fired')
    await sbx.kill()
    process.exit(1)
  }
  process.stdout.write(' ready\n\n')

  try {
    // ===== 1. INSTALLATION =====
    console.log('=== Installation ===')

    await test('agentsh installed', async () => {
      const r = await sbx.exec.run('agentsh --version')
      console.log(`\n    Version: ${r.stdout.trim()}`)
      return r.exitCode === 0 && r.stdout.includes('agentsh')
    })

    await test('seccomp support (libseccomp linked or symbols present)', async () => {
      // Three valid cases:
      //   1. Dynamic binary linking libseccomp.so (e.g. e2b-agentsh).
      //   2. Static binary ("not a dynamic executable") — libseccomp linked statically.
      //   3. Dynamic binary with seccomp via raw syscalls (Go binary in OC build) —
      //      no libseccomp.so but seccomp symbols are present in the binary.
      const ldd = await sbx.exec.run('ldd /usr/bin/agentsh 2>&1')
      if (ldd.stdout.includes('libseccomp') || ldd.stdout.includes('not a dynamic')) {
        return true
      }
      const sym = await sbx.exec.run('strings /usr/bin/agentsh | grep -iq seccomp && echo yes')
      return sym.stdout.includes('yes')
    })

    // ===== 2. SERVER & CONFIGURATION =====
    console.log('\n=== Server & Configuration ===')

    await test('server healthy', async () => {
      const r = await sbx.exec.run(`curl -s ${AGENTSH_API}/health`)
      return r.stdout.trim() === 'ok'
    })

    await test('server process running', async () => {
      const r = await sbx.exec.run('ps aux | grep "agentsh server" | grep -v grep')
      return r.exitCode === 0 && r.stdout.includes('agentsh')
    })

    await test('policy file exists', async () => {
      const r = await sbx.exec.run('head -5 /etc/agentsh/policies/default.yaml')
      return r.exitCode === 0 && r.stdout.includes('version')
    })

    await test('config file exists', async () => {
      const r = await sbx.exec.run('head -5 /etc/agentsh/config.yaml')
      return r.exitCode === 0 && r.stdout.includes('server')
    })

    await test('FUSE eager-enabled in config (OC has /dev/fuse)', async () => {
      const r = await sbx.exec.run('grep -A3 "fuse:" /etc/agentsh/config.yaml')
      return r.stdout.includes('enabled: true') && r.stdout.includes('deferred: false')
    })

    await test('seccomp enabled in config', async () => {
      const r = await sbx.exec.run('grep -A1 "seccomp:" /etc/agentsh/config.yaml')
      return r.stdout.includes('enabled: true')
    })

    // ===== 3. SHELL SHIM =====
    console.log('\n=== Shell Shim ===')

    await test('shim installed (/bin/bash is statically linked)', async () => {
      const r = await sbx.exec.run('file /bin/bash')
      return r.stdout.includes('statically linked')
    })

    await test('real bash preserved (/bin/bash.real)', async () => {
      const r = await sbx.exec.run('file /bin/bash.real')
      return r.exitCode === 0 && r.stdout.includes('ELF')
    })

    await test('echo through shim', async () => {
      const r = await sbx.exec.run('/bin/bash -c "echo hello-shim"')
      return r.exitCode === 0 && r.stdout.includes('hello-shim')
    })

    await test('Python through shim', async () => {
      const r = await sbx.exec.run('python3 -c "print(\'python-ok\')"')
      return r.exitCode === 0 && r.stdout.includes('python-ok')
    })

    // ===== 4. POLICY EVALUATION =====
    console.log('\n=== Policy Evaluation (static) ===')

    await test('policy-test: sudo denied', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op exec --path sudo --json 2>&1')
      return r.stdout.includes('"deny"') && r.stdout.includes('block-shell-escape')
    })

    await test('policy-test: echo allowed', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op exec --path echo --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-safe-commands')
    })

    await test('policy-test: workspace write allowed', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op write --path /workspace/test.txt --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-workspace-write')
    })

    await test('policy-test: workspace read allowed', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op read --path /workspace/test.txt --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-workspace-read')
    })

    await test('policy-test: tmp write allowed', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op write --path /tmp/test.txt --json 2>&1')
      return r.stdout.includes('"allow"') && r.stdout.includes('allow-tmp')
    })

    await test('policy-test: workspace delete is soft-delete', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op delete --path /workspace/test.txt --json 2>&1')
      return r.stdout.includes('soft-delete-workspace')
    })

    await test('policy-test: SSH key access requires approval', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op read --path /root/.ssh/id_rsa --json 2>&1')
      return r.stdout.includes('approve-ssh-access')
    })

    await test('policy-test: AWS credentials require approval', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op read --path /root/.aws/credentials --json 2>&1')
      return r.stdout.includes('approve-aws-credentials')
    })

    await test('policy-test: system path write denied', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op write --path /usr/bin/evil --json 2>&1')
      return r.stdout.includes('"deny"')
    })

    await test('policy-test: /etc write denied', async () => {
      const r = await sbx.exec.run('agentsh debug policy-test --op write --path /etc/test.txt --json 2>&1')
      return r.stdout.includes('"deny"')
    })

    // ===== 5. SECURITY DIAGNOSTICS — OC capability uplift =====
    console.log('\n=== Security Diagnostics ===')

    const detectOut = (await sbx.exec.run('agentsh detect 2>&1', { timeout: 30 })).stdout
    const capSection = detectOut.substring(detectOut.indexOf('CAPABILITIES'))
    function capAvailable(key: string): boolean {
      const re = new RegExp(`^\\s+${key}\\s+✓`, 'm')
      return re.test(capSection)
    }

    await test('detect: seccomp_basic available', async () => capAvailable('seccomp_basic'))
    await test('detect: landlock available', async () => capAvailable('landlock'))
    // OC capability uplift vs E2B (which had cgroups_v2 ✗): cgroups_v2 IS available on OC.
    await test('detect: cgroups_v2 available (OC uplift vs E2B)', async () => capAvailable('cgroups_v2'))
    // OC limitation discovered during Task 12: eBPF requires CAP_BPF/CAP_SYS_ADMIN,
    // which OC does not grant. landlock-network covers the NETWORK category instead,
    // so the protection score is unaffected.
    await test('detect: ebpf unavailable (OC limitation, covered by landlock-network)', async () => !capAvailable('ebpf'))

    await test('detect: protection score (OC headline)', async () => {
      const m = detectOut.match(/(\d+)\s*\/\s*100/)
      const score = m ? parseInt(m[1], 10) : -1
      console.log(`\n    Score: ${score}/100`)
      return score >= 85
    })

    // ===== Create agentsh session for session-routed exec =====
    console.log('\n--- Creating agentsh session ---')

    await sbx.files.write('/tmp/session-req.json', '{"workspace":"/home/sandbox"}')
    const sessResult = await sbx.exec.run(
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
          r = await sbx.exec.run(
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
  } finally {
    await sbx.kill()
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
