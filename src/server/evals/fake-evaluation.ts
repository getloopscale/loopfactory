import { judgePaths } from './evaluation-sandbox'

export const base = 'b'.repeat(40)
export const judge = {
  base,
  deployed: new Map(judgePaths.map((path) => [path, base])),
  blobs: new Map(judgePaths.map((path) => [path, Buffer.from(path)])),
}

// Mirror the sandbox's bounded reads. Unexpected files cannot silently return a delivery.
export function evaluationReply(cmd: string, downloads: Map<string, Buffer>) {
  if (cmd.includes('ls-tree'))
    return { stdout: judgePaths.map((path) => '100644 blob ' + base + '\t' + path + '\0').join('') }
  if (cmd.includes('wc -c') || cmd.includes('dd if=')) {
    const path = [...downloads.keys()].find((p) => cmd.includes(p))
    const bytes = path && downloads.get(path)
    if (!bytes) throw new Error('Unexpected download')
    return { stdout: cmd.includes('wc -c') ? String(bytes.length) : bytes.toString('base64') }
  }
}
