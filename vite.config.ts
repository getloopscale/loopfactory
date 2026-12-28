import { defineConfig } from 'vite'

import { BUILD_DIR, STAGE_DIR } from './src/server/ops/client-assets'

export default defineConfig({
  plugins: [
    {
      name: 'stage-panel',
      apply: 'build',
      // LoopZero's Node adapter sets this inline independently of its distDir.
      config({ build }) {
        if (process.env.FACTORY_STAGE_BUILD === '1' && build?.outDir === `${BUILD_DIR}/client`)
          return { build: { outDir: `${STAGE_DIR}/client` } }
      },
    },
  ],
})
