import { AsyncLocalStorage } from 'node:async_hooks'

type Context = { waitUntil?: (promise: Promise<unknown>) => void; [key: string]: unknown }
type Provider = { get?: () => Context | undefined }
const symbol = Symbol.for('@vercel/request-context')
const scopes = new AsyncLocalStorage<Set<Promise<unknown>>>()
let installed: Provider | undefined

/** Preserve the host's context, adding local tracking only inside a Surreal backend invocation. */
function install() {
  const previous = Reflect.get(globalThis, symbol) as Provider | undefined
  if (previous === installed && installed) return
  const provider: Provider = { get() {
    const context = previous?.get?.()
    const scope = scopes.getStore()
    if (!scope) return context
    return { ...context, waitUntil(promise) {
      scope.add(promise)
      const remove = () => scope.delete(promise)
      promise.then(remove, remove)
      context?.waitUntil?.(promise)
    } }
  } }
  // On Vercel the host owns this slot and it cannot be replaced: keep the host's waitUntil and skip our extra tracking.
  if (!Reflect.set(globalThis, symbol, provider)) { installed = previous ?? provider; return }
  installed = provider
}
export function lifecycle() {
  const work = new Set<Promise<unknown>>()
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      install()
      const result = scopes.run(work, fn)
      work.add(result)
      const remove = () => work.delete(result)
      result.then(remove, remove)
      return result
    },
    async settle() { while (work.size) await Promise.allSettled([...work]) },
  }
}
