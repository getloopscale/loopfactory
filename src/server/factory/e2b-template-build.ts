import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Template, type BuildOptions } from 'e2b'

import { templateTagExists } from './e2b-sandbox'
import {
  E2B_BROWSER_TEMPLATE,
  E2B_GO_TEMPLATE,
  E2B_TEMPLATE,
  E2B_TEMPLATE_RESOURCES,
} from './e2b-template'
import type { SandboxImage } from './sandbox'

const TEMPLATES: Record<SandboxImage, string> = {
  default: E2B_TEMPLATE,
  browser: E2B_BROWSER_TEMPLATE,
  go: E2B_GO_TEMPLATE,
}

/**
 * The Dockerfile of an image's template: the default one, followed for a derived image by its own file
 * (ops/sandbox/Dockerfile.<image>) without the `FROM` of the base and the `BASE` argument. Its other `ARG` lines,
 * such as versions, stay.
 */
export function templateDockerfile(image: SandboxImage): string {
  const dockerfile = resolve('ops/sandbox/Dockerfile')
  const base = readFileSync(dockerfile, 'utf8')
  if (image === 'default') return base
  return (
    base +
    '\n' +
    readFileSync(`${dockerfile}.${image}`, 'utf8')
      .split('\n')
      .filter((line) => !/^(ARG BASE=|FROM )/.test(line))
      .join('\n')
  )
}

export function buildTemplate(
  image: SandboxImage,
  apiKey?: string,
  onBuildLogs?: BuildOptions['onBuildLogs'],
) {
  return Template.build(Template().fromDockerfile(templateDockerfile(image)), TEMPLATES[image], {
    ...E2B_TEMPLATE_RESOURCES,
    apiKey,
    onBuildLogs,
    signal: AbortSignal.timeout(30 * 60_000),
  })
}

export async function prepareTemplates(
  key: string,
  progress: (step: 'default' | 'browser') => Promise<void>,
) {
  const available = (tag: string) =>
    templateTagExists(tag, (name) => Template.getTags(name, { apiKey: key }))
  for (const image of ['default', 'browser'] as const) {
    await progress(image)
    if (!(await available(TEMPLATES[image]))) await buildTemplate(image, key)
  }
  // The second build can take minutes. Confirm the pair on this team immediately before activation.
  const ready = await Promise.all([E2B_TEMPLATE, E2B_BROWSER_TEMPLATE].map(available))
  if (!ready.every(Boolean)) throw new Error('Template tag unavailable after build')
}
