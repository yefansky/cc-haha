import { join } from 'node:path'
import { getCcHahaDir } from '../envUtils.js'
import { readRepairAuthority } from './repairAuthority.js'

/** User-operated validation only; this never writes or grants execution authority. */
if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const controller = new AbortController()
  const result = await readRepairAuthority(join(getCcHahaDir(), 'computer-use'), controller.signal)
  if (!result) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'Contract is missing or invalid' }) + '\n')
    process.exitCode = 1
  } else {
    process.stdout.write(JSON.stringify({ ok: true, contracts: result.authority.contracts.length, digest: result.digest }) + '\n')
  }
}
