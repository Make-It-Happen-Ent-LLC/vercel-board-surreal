// The board's conformance kit against the prior (sprite) SurrealDB backend, on the target in SURREAL_* env.
const PB = new URL('../../packages/board/dist/', import.meta.url)
const { board } = await import(new URL('index.node.mjs', PB))
const { conformance } = await import(new URL('conformance.mjs', PB))
const { surreal } = await import(new URL('backend-surreal.mjs', PB))
const backend = surreal({ dir: new URL('../data/conf-blobs', import.meta.url).pathname })
const report = await conformance(board({ backend }))
const by = {}
for (const c of report.checks) { by[c.status] = (by[c.status] || 0) + 1; if (c.status === 'failed') console.log('FAIL', c.group, '|', c.name, '|', (c.detail ?? '').slice(0, 300)) }
console.log('conformance on ' + (process.env.SURREAL_URL ? 'hosted ' + process.env.SURREAL_NS + '/' + process.env.SURREAL_DB : 'embedded') + ':', JSON.stringify(by), 'ok=' + report.ok)
await backend.close?.(); process.exit(report.ok ? 0 : 1)
