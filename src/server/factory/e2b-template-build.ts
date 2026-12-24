import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Template, type BuildOptions } from 'e2b'

import { templateTagExists } from './e2b-sandbox'
import { E2B_BROWSER_TEMPLATE, E2B_TEMPLATE, E2B_TEMPLATE_RESOURCES } from './e2b-template'

export function buildTemplate(
  browser: boolean,
  apiKey?: string,
  onBuildLogs?: BuildOptions['onBuildLogs'],
) {
  const dockerfile = resolve('ops/sandbox/Dockerfile')
  const base = readFileSync(dockerfile, 'utf8')
  const content = browser
    ? base +
      '\n' +
      readFileSync(dockerfile + '.browser', 'utf8')
        .split('\n')
        .filter((line) => !/^(ARG|FROM) /.test(line))
        .join('\n')
    : base
  return Template.build(
    Template().fromDockerfile(content),
    browser ? E2B_BROWSER_TEMPLATE : E2B_TEMPLATE,
    {
      ...E2B_TEMPLATE_RESOURCES,
      apiKey,
      onBuildLogs,
      signal: AbortSignal.timeout(30 * 60_000),
    },
  )
}

export async function prepareTemplates(
  key: string,
  progress: (step: 'default' | 'browser') => Promise<void>,
) {
  const available = (tag: string) =>
    templateTagExists(tag, (name) => Template.getTags(name, { apiKey: key }))
  for (const browser of [false, true]) {
    await progress(browser ? 'browser' : 'default')
    const tag = browser ? E2B_BROWSER_TEMPLATE : E2B_TEMPLATE
    if (!(await available(tag))) await buildTemplate(browser, key)
  }
  // The second build can take minutes. Confirm the pair on this team immediately before activation.
  const ready = await Promise.all([E2B_TEMPLATE, E2B_BROWSER_TEMPLATE].map(available))
  if (!ready.every(Boolean)) throw new Error('Template tag unavailable after build')
}
