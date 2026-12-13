import { configDefaults, defineConfig } from 'vitest/config'

// The SurrealDB suites each start an embedded SurrealDB engine that wants every core, so run beside
// the rest of the suite on a CI runner they starve each other and the job hangs until its timeout.
// The "SurrealDB backend" workflow (.github/workflows/surreal.yml) runs them one at a time with
// SURREAL_TESTS=1; `pnpm check` leaves them out.
const surreal = Boolean(process.env.SURREAL_TESTS)

export default defineConfig({
  test: {
    exclude: surreal ? configDefaults.exclude : [...configDefaults.exclude, 'test/surreal-*.test.ts'],
    testNamePattern: surreal ? undefined : /^(?!.*on SurrealDB)/,
  },
})
