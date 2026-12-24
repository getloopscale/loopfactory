import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    {
      name: 'stage-panel',
      apply: 'build',
      // LoopZero's Node adapter sets this inline independently of its distDir.
      config({ build }) {
        if (process.env.FACTORY_STAGE_BUILD === '1' && build?.outDir === '.loopzero/client')
          return { build: { outDir: '.loopzero/next/client' } }
      },
    },
  ],
})
