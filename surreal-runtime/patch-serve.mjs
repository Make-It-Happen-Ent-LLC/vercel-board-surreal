// Makes packages/board/dist/serve-surreal-patched.mjs: a copy of the built local serve module that lets the
// caller plug in another storage backend (options.makeBackend). Run after building the package.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
const dist = new URL('../packages/board/dist/', import.meta.url)
const OLD = '\tawait carryOver(dir);\n\tconst backend = local({ dir });'
const NEW = '\t\n\tconst backend = options.makeBackend ? await options.makeBackend(dir) : local({ dir });'
const hit = readdirSync(dist).filter((f) => /^serve-.*\.mjs$/.test(f) && f !== 'serve-surreal-patched.mjs' && readFileSync(new URL(f, dist), 'utf8').includes(OLD))
if (hit.length !== 1) { console.error('expected one serve module with the local backend line, found', hit); process.exit(1) }
writeFileSync(new URL('serve-surreal-patched.mjs', dist), readFileSync(new URL(hit[0], dist), 'utf8').replace(OLD, NEW))
console.log('wrote dist/serve-surreal-patched.mjs from', hit[0])
