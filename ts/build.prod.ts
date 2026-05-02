// Build phase for the agentsh + OpenComputer demo.
//
// One-time bootstrap: create sandbox from the declarative Image, run the
// agentsh-startup.sh once, snapshot via createCheckpoint("oc-agentsh"),
// attach a patch with the same startup script as the body so every fork
// runs it on wake.
//
// Idempotent re-run: deletes any existing "oc-agentsh" checkpoint first.
//
// Run: npx tsx build.prod.ts

import 'dotenv/config'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { Sandbox } from '@opencomputer/sdk'
import { image } from './image.js'
import { CHECKPOINT_NAME } from './lib.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const startupScript = readFileSync(join(__dirname, '..', 'agentsh-startup.sh'), 'utf8')

async function main() {
  if (!process.env.OPENCOMPUTER_API_KEY) {
    console.error('ERROR: OPENCOMPUTER_API_KEY not set')
    process.exit(1)
  }

  console.log(`[1/6] Creating sandbox from image (this may take 2-5 min on first build)...`)
  const sandbox = await Sandbox.create({
    image,
    onBuildLog: (log) => process.stdout.write(log),
  })
  console.log(`\n      Sandbox: ${sandbox.sandboxId}`)

  try {
    console.log('[2/6] Running agentsh-startup.sh in sandbox...')
    const startup = await sandbox.exec.run('/usr/local/bin/agentsh-startup.sh', { timeout: 30 })
    if (startup.exitCode !== 0) {
      console.error('Startup failed:')
      console.error(startup.stdout)
      console.error(startup.stderr)
      throw new Error(`startup exit ${startup.exitCode}`)
    }
    console.log(`      ${startup.stdout.trim()}`)

    console.log('[3/6] Verifying agentsh is healthy...')
    const health = await sandbox.exec.run('curl -sf http://127.0.0.1:18080/health')
    if (health.exitCode !== 0 || !health.stdout.includes('ok')) {
      throw new Error(`agentsh health check failed: ${health.stdout} ${health.stderr}`)
    }

    console.log('[4/6] Removing any prior "oc-agentsh" checkpoint (idempotent)...')
    const listed = (await sandbox.listCheckpoints()) as unknown
    // SDK type says CheckpointInfo[] but the API may wrap in { checkpoints: [...] }.
    // Tolerate both shapes.
    const existing: any[] = Array.isArray(listed)
      ? (listed as any[])
      : ((listed as any)?.checkpoints ?? [])
    for (const c of existing) {
      if (c.name === CHECKPOINT_NAME) {
        console.log(`      Deleting existing checkpoint ${c.id}`)
        await sandbox.deleteCheckpoint(c.id)
      }
    }

    console.log(`[5/6] Creating checkpoint "${CHECKPOINT_NAME}"...`)
    const checkpoint = await sandbox.createCheckpoint(CHECKPOINT_NAME)
    console.log(`      Checkpoint ID: ${checkpoint.id}`)

    // Wait for the checkpoint to be ready (S3 upload happens async).
    // Poll listCheckpoints up to ~3 minutes.
    process.stdout.write('      Waiting for checkpoint to be ready')
    let ready = false
    for (let i = 0; i < 90; i++) {
      const listed2 = (await sandbox.listCheckpoints()) as unknown
      const arr: any[] = Array.isArray(listed2)
        ? (listed2 as any[])
        : ((listed2 as any)?.checkpoints ?? [])
      const found = arr.find((c) => c.id === checkpoint.id)
      if (found && (found.status === 'ready' || found.status === 'READY')) {
        ready = true
        process.stdout.write(' ready\n')
        break
      }
      process.stdout.write('.')
      await new Promise((r) => setTimeout(r, 2000))
    }
    if (!ready) {
      throw new Error('checkpoint did not reach "ready" status within 3 minutes')
    }

    console.log('[6/6] Attaching patch (runs agentsh-startup.sh on every fork)...')
    const patchResult = await Sandbox.createCheckpointPatch(checkpoint.id, {
      script: startupScript,
      description: 'Start agentsh server and install shell shim on every fork',
    })
    console.log(`      Patch ID: ${patchResult.patch.id}`)

    console.log(`\nDone.`)
    console.log(`Checkpoint name: ${CHECKPOINT_NAME}`)
    console.log(`Checkpoint id:   ${checkpoint.id}`)
    console.log(`\nTo speed up demos, you can export this id to skip the lookup:`)
    console.log(`  export OC_AGENTSH_CHECKPOINT_ID=${checkpoint.id}`)
  } finally {
    await sandbox.kill()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
