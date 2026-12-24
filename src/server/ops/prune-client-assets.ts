import { pruneClientAssets } from './client-assets'

try {
  pruneClientAssets()
} catch (error) {
  console.warn('Could not prune old panel assets', error)
}
