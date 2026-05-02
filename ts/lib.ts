// Shared helpers for the agentsh + OpenComputer demo.
//
// The OC SDK identifies checkpoints by UUID; this helper provides the
// human-friendly "look up by name" pattern that every demo uses.

import 'dotenv/config'
import { Sandbox } from '@opencomputer/sdk'

export const CHECKPOINT_NAME = 'oc-agentsh'

/**
 * Find a checkpoint by its user-supplied name (the value passed to
 * sbx.createCheckpoint(name)). Returns the CheckpointInfo or throws.
 *
 * Note: requires a running sandbox to call listCheckpoints() — but the
 * OC API exposes checkpoints per org, so we create a throwaway sandbox
 * just to query. To avoid that round-trip in every demo, we cache the
 * id in process.env (set by build.prod.ts) when available.
 */
export async function findCheckpointId(name: string = CHECKPOINT_NAME): Promise<string> {
  // Fast path: env var set by the build script (or by the user)
  const cached = process.env.OC_AGENTSH_CHECKPOINT_ID
  if (cached) return cached

  // Slow path: query the API. We need a sandbox to call listCheckpoints,
  // so spin up a minimal one and discard it. (One-time cost per process.)
  const probe = await Sandbox.create({ template: 'default' })
  try {
    const listed = (await probe.listCheckpoints()) as unknown
    // SDK type says CheckpointInfo[] but the API may wrap in { checkpoints: [...] }
    const checkpoints: Array<{ id: string; name: string }> = Array.isArray(listed)
      ? (listed as any[])
      : ((listed as any)?.checkpoints ?? [])
    const match = checkpoints.find((c) => c.name === name)
    if (!match) {
      const known = checkpoints.map((c) => c.name).join(', ')
      throw new Error(
        `No checkpoint named "${name}". Known: [${known}]. Run "npm run build" first.`
      )
    }
    return match.id
  } finally {
    await probe.kill()
  }
}

/**
 * Fork a fresh sandbox from the named checkpoint. Use in every demo.
 */
export async function forkAgentshSandbox() {
  const id = await findCheckpointId()
  return Sandbox.createFromCheckpoint(id)
}
