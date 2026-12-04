import { defineConfig } from 'vitest/config'
// Runs only the capture spec. The root stays at the repository so the spec can reuse the panel test fixtures.
export default defineConfig({
  root: new URL('../..', import.meta.url).pathname,
  resolve: { dedupe: ['react', 'react-dom'] },
  test: { include: ['design-prototypes/current/capture.spec.tsx'] },
})
