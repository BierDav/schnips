import { expect, test } from 'bun:test'
import { linkState, parseJson, summarize, type Link, type Stat } from '../src/api'

test('the UTC window includes today, combines policies and fills empty days', () => {
  const now = Date.parse('2026-03-01T00:01:00Z')
  const rows: Stat[] = [
    { day: '2026-02-26', event: 'issued', policy_id: 'p', count: 40 },
    { day: '2026-02-27', event: 'issued', policy_id: 'p', count: 2 },
    { day: '2026-02-27', event: 'issued', policy_id: 'q', count: 5 },
    { day: '2026-03-01', event: 'opened', policy_id: 'q', count: 1 },
    { day: '2026-03-01', event: 'redeemed', policy_id: 'p', count: 2 },
  ]
  expect(summarize(rows, 3, '', now)).toEqual([
    { day: '2026-02-27', issued: 7, opened: 0, redirected: 0, redeemed: 0 },
    { day: '2026-02-28', issued: 0, opened: 0, redirected: 0, redeemed: 0 },
    { day: '2026-03-01', issued: 0, opened: 1, redirected: 0, redeemed: 2 },
  ])
  expect(summarize(rows, 3, 'p', now).map(d => [d.issued, d.opened, d.redeemed])).toEqual([[2,0,0],[0,0,0],[0,0,2]])
})

test('expiry is inclusive, but a completed redemption remains visible', () => {
  const expires_at = '2026-12-01T10:00:00Z'
  const time = Date.parse(expires_at)
  const link: Link = {
    id: 'x', policy_id: 'a', kind: 'payload', style: 'machine', label: null,
    revoked_at: null, redeemed_at: null, url: null, destination: null, expires_at,
    created_at: '2026-12-01T09:00:00Z',
  }
  expect(linkState(link, time - 1)).toBe('Active')
  expect(linkState(link, time)).toBe('Expired')
  expect(linkState({ ...link, redeemed_at: link.created_at }, time)).toBe('Redeemed')
  expect(linkState({ ...link, revoked_at: link.created_at }, time)).toBe('Revoked')
})

test('a malformed payload never appears in the validation error', () => {
  expect(() => parseJson('{"secret":invalid}', 'Payload')).toThrow(/^Payload must be valid JSON. Check the quotes and commas.$/)
  expect(parseJson('{"id":"a"}', 'Payload')).toEqual({id:'a'})
})
