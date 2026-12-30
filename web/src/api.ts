export type Role = 'agent' | 'issuer' | 'redeemer'
export type Account = { name: string; role: Role | 'admin' }
export type Policy = {
  id: string
  name: string
  kind: 'redirect' | 'payload'
  host?: string | null
  pattern?: string | null
  schema?: object | null
  app_uri?: string | null
  max_ttl: number
  single_use: boolean
  created_at: string
}
export type Token = {
  id: string
  name: string
  role: Role
  policy_id: string | null
  created_at: string
  revoked_at: string | null
}
export type Link = {
  id: string
  kind: Policy['kind']
  policy_id: string
  style: 'machine' | 'human'
  label: string | null
  created_at: string
  expires_at: string
  revoked_at: string | null
  redeemed_at: string | null
  url: string | null
  destination: string | null
}
export type Change = { actor: string; action: string; target: string; created_at: string }
export const events = ['issued', 'redirected', 'opened', 'redeemed'] as const
export type Metric = (typeof events)[number]
export type Stat = { day: string; policy_id: string; event: Metric; count: number }
export const pageSize = 100

export class RequestError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/me' && !signal?.aborted) {
      window.dispatchEvent(new Event('sessionexpired'))
    }
    const fault = await response.json().catch(() => null)
    throw new RequestError(response.status, fault?.error || 'Request failed (' + response.status + '). Try again.')
  }
  return response.status === 204 ? undefined as T : response.json()
}

// Selectors must include policies from earlier pages even when the list is paginated.
export async function allPolicies(signal: AbortSignal) {
  const policies: Policy[] = []
  while (true) {
    const page = await api<Policy[]>('/api/policies?offset=' + policies.length, 'GET', undefined, signal)
    policies.push(...page)
    if (page.length < pageSize) return policies
  }
}

export function linkState(link: Link, now = Date.now()) {
  if (link.redeemed_at) return 'Redeemed'
  if (link.revoked_at) return 'Revoked'
  if (Date.parse(link.expires_at) <= now) return 'Expired'
  return 'Active'
}

export function parseJson(text: string, label: string) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(label + ' must be valid JSON. Check the quotes and commas.')
  }
}

export function summarize(rows: Stat[], days: number, policy: string, now = Date.now()) {
  const series = new Map<string, Record<Metric, number>>()
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(now - i * 86400000).toISOString().slice(0, 10)
    series.set(day, { issued: 0, redirected: 0, opened: 0, redeemed: 0 })
  }
  for (const row of rows) {
    const totals = series.get(row.day)
    if (totals && (!policy || row.policy_id === policy) && events.includes(row.event)) {
      totals[row.event] += Number(row.count)
    }
  }
  return Array.from(series, ([day, counts]) => ({ day, ...counts }))
}
