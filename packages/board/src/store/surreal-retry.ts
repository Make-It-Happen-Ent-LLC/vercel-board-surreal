/** Retry only serialization conflicts; domain aborts and validation errors escape unchanged. */
export async function withConflictRetry<T>(op: () => Promise<T>, attempts = 12): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await op() } catch (error) {
      const message = String((error as { message?: unknown })?.message ?? error)
      if (i + 1 >= attempts || !/transaction conflict|A2_TRANSACTION_CONFLICT|read or write conflict|write conflict|could not serialize|transaction.*conflict|transaction.*retry/i.test(message)) throw error
      await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(250, 8 * 2 ** i)))
    }
  }
}
