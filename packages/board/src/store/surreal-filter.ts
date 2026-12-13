import type { MessageFilter } from './types.ts'

export const clean = (value: string) => value.replaceAll('\u0000', '').toWellFormed()

/** Only fixed SQL fragments and generated variable names; user values always remain bound. */
export function filterQuery(filter: MessageFilter, extra: Record<string, unknown> = {}) {
  const vars: Record<string, unknown> = { ...extra }
  let seq = 0
  const param = (value: unknown) => {
    const name = 'f' + seq++
    vars[name] = value
    return '$' + name
  }
  const clauses: string[] = []
  if (filter.channel) {
    const {path,subtree} = filter.channel
    const exact = 'channel = ' + param(path)
    clauses.push(subtree ? '(' + exact + ' OR string::starts_with(channel,' + param(path + '/') + '))' : exact)
  }
  if (filter.channels) clauses.push('channel IN ' + param(filter.channels))
  if (filter.re !== undefined) {
    const re = param(filter.re)
    clauses.push('(mid = ' + re + ' OR root_id = ' + re + ')')
  }
  if (filter.by) clauses.push('(by_actor IN ' + param(filter.by.actors) + ' OR by_principal IN ' + param(filter.by.principals) + ')')
  if (filter.mentions) {
    const terms = param(filter.mentions.terms), prefixes = param(filter.mentions.prefixes)
    clauses.push('array::any(mentions, |$m| $m IN ' + terms + ' OR array::any(' + prefixes + ', |$p| string::starts_with($m,$p)))')
  }
  if (filter.from !== undefined) clauses.push('from_key = ' + param(filter.from))
  if (filter.text !== undefined) clauses.push('string::contains(text_lower,' + param(clean(filter.text)) + ')')
  for (const label of filter.labels ?? []) {
    const key = param(label.key)
    const condition = '$l.key = ' + key + (label.values === null ? '' : ' AND $l.val IN ' + param(label.values.map(clean)))
    clauses.push('(array::any(labels, |$l| ' + condition + ') OR array::any(root_ref.labels, |$l| ' + condition + '))')
  }
  return { vars, clauses, where: (additional: string[] = []) => [...clauses,...additional].length ? ' WHERE ' + [...clauses,...additional].join(' AND ') : '' }
}
