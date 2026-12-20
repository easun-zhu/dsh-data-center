/**
 * Component tests (M4 round 9, D34): the first tests that render the browser half's components — the
 * modal layer, the tab strip, the connection list — in jsdom, driving them the way a keyboard would.
 * Everything else stays under `node --test` (the .test.ts files); this config picks up only the .test.tsx
 * files, which Node's strip-types cannot load. React comes from this process, so testing-library's `act`
 * and the components share one React.
 */
import { defineConfig } from 'vitest/config'

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'jsdom',
    include: ['test/**/*.test.tsx'],
    passWithNoTests: false,
  },
})
