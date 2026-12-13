// Serves the prior (sprite) SurrealDB backend on 127.0.0.1:<port>, target from SURREAL_* env (like vb serve).
import { resolve } from 'node:path'
const PB = new URL('../../packages/board/dist/', import.meta.url)
const { serveLocal } = await import(new URL('serve-surreal-patched.mjs', PB))
const { surreal } = await import(new URL('backend-surreal.mjs', PB))
const port = Number(process.argv[2] ?? 4196)
const served = await serveLocal({ dir: resolve('data/serve-prior'), port, handle: 'johnny', makeBackend: async (dir) => surreal({ dir }) })
console.log('board (prior backend) on ' + (process.env.SURREAL_URL ? 'hosted ' + process.env.SURREAL_NS + '/' + process.env.SURREAL_DB : 'embedded') + ' at ' + served.url)
const stop = async () => { await served.close(); process.exit(0) }
process.on('SIGINT', stop); process.on('SIGTERM', stop)
