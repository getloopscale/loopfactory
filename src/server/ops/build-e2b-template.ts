// Builds the E2B template the factory's sandboxes start from, out of the same Dockerfile the Docker provider
// uses, so an agent finds the same tools on either. Run it again after changing ops/sandbox/Dockerfile, and
// bump the tag in E2B_TEMPLATE (factory/e2b-template.ts) with it:
//
//   pnpm e2b:template              the default template
//   pnpm e2b:template --browser    the variant with a headless browser (ops/sandbox/Dockerfile.browser)
//   pnpm e2b:template --go         the variant with a Go toolchain (ops/sandbox/Dockerfile.go)
//
// Uses the active E2B account and prints the template's name and id.
import { buildTemplate } from '../factory/e2b-template-build'
import { providerKey } from '../factory/provider-keys'

const image = process.argv.includes('--browser')
  ? 'browser'
  : process.argv.includes('--go')
    ? 'go'
    : 'default'
const built = await buildTemplate(image, providerKey('e2b'), (entry) => console.log(String(entry)))
console.log(JSON.stringify({ name: built.name, templateId: built.templateId, tags: built.tags }))
