// Run by `pnpm build` after `loopzero build`: records the commit the build was made from (see writeBuildIdentity).
import { writeBuildIdentity } from '../factory/build-identity'

import { publishBuild } from './client-assets'

publishBuild()
const commit = writeBuildIdentity()
console.log(commit ? `build of ${commit}` : 'build of an unknown commit (no git checkout)')
