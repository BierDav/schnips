// Run with bun run test:browser and a Playwright Chromium install or CHROMIUM_PATH.
// Intercept every request. No server, real credentials or writes are needed.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chromium } from 'playwright-core'

const origin = 'https://schnips.test'
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
const page = await browser.newPage({ viewport: { width: 375, height: 780 } })
const failures = []
page.on('pageerror', e => failures.push(e.message))
page.on('console', m => {
  if (m.text().includes('Content Security Policy')) failures.push(m.text())
})

let signedIn = false
const created_at = new Date().toISOString()
const expires_at = new Date(Date.now() + 300_000).toISOString()
const policies = [
  { id: 'pair', name: 'Shopme', kind: 'payload', app_uri: 'shopme://pair', schema: { type: 'object' }, max_ttl: 300, single_use: true, created_at },
  { id: 'docs', name: 'Docs', kind: 'redirect', host: 'example.com', pattern: 'https://example\\.com/.*', max_ttl: 600, single_use: false, created_at },
]
const link = { id: 'first', policy_id: 'pair', kind: 'payload', style: 'machine', created_at, expires_at, url: null }
const fixtures = {
  me: { name: 'Tester', role: 'admin' },
  links: [link],
  policies,
  tokens: [{ id: 't1', name: 'Shopme server', role: 'issuer', policy_id: 'pair', created_at }],
  audit: [{ actor: 'Tester', action: 'token.created', target: 't1', created_at }],
  analytics: [{ day: created_at.slice(0, 10), event: 'issued', policy_id: 'pair', count: 5 }],
}
const writes = []
await page.route('**/*', route => {
  const request = route.request()
  const url = new URL(request.url())
  if (url.origin !== origin) {
    failures.push('Unexpected request to ' + url.origin)
    return route.abort()
  }
  const path = url.pathname
  if (path === '/auth/login') signedIn = true
  if (path === '/' || path === '/auth/login') return route.fulfill({
    path: resolve('dist/index.html'),
    headers: { 'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'none'" },
  })
  if (path.startsWith('/assets/')) return route.fulfill({ path: resolve('dist' + path) })
  if (path.endsWith('.svg')) return route.fulfill({ path: resolve('../assets/logo' + path) })
  if (!signedIn) return route.fulfill({ status: 401, json: { error: 'Sign in' } })
  if (request.method() === 'GET') return route.fulfill({ json: fixtures[path.slice(5)] })
  if (request.headers().origin !== origin) failures.push('Missing origin on ' + path)
  writes.push({ path, data: request.postDataJSON() })
  if (path === '/api/links') return route.fulfill({ json: { ...link, url: 'https://go.example.org/temporary' } })
  if (path === '/api/tokens') return route.fulfill({ json: { secret: 'test-secret' } })
  return route.fulfill({ status: 204 })
})

const click = text => page.getByText(text, { exact: true }).first().click()
const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

try {
  await page.goto(origin)
  await page.waitForSelector('.login')
  await noOverflow()
  await click('Sign in')
  await page.waitForSelector('.link-row')
  await noOverflow()
  await click('New link')
  await page.locator('textarea').fill('{')
  await click('Create link')
  await page.waitForSelector('[role=alert]')
  assert.equal(writes.length, 0)
  await page.locator('textarea').fill('{"id":"test"}')
  await click('Create link')
  await page.waitForSelector('.result')
  await noOverflow()
  assert.deepEqual(writes.at(-1).data, { policy_id: 'pair', ttl: 300, style: 'machine', payload: { id: 'test' } })
  await click('Done')
  assert.equal(await page.getByText('https://go.example.org/temporary').count(), 0)
  await page.setViewportSize({ width: 1366, height: 850 })
  await click('New link')
  await page.locator('dialog select').first().selectOption('docs')
  await page.locator('[name=destination]').fill('https://example.com/docs')
  await page.locator('[name=alias]').fill('docs')
  await click('Create link')
  await click('Done')
  assert.deepEqual(writes.at(-1).data, {
    policy_id: 'docs', ttl: 600, style: 'human', destination: 'https://example.com/docs', alias: 'docs',
  })
  await click('Policies')
  await click('Edit')
  await click('Save and revoke links')
  await page.waitForSelector('dialog', { state: 'detached' })
  assert.equal(writes.at(-1).path, '/api/policies/pair')
  await click('Tokens')
  await click('New token')
  await page.locator('input[name=name]').fill('Agent')
  await page.locator('dialog select').first().selectOption('agent')
  await click('Create token')
  await page.waitForSelector('.secret')
  assert.deepEqual(writes.at(-1).data, { name: 'Agent', role: 'agent', policy_id: null })
  await click('Done')
  assert.equal(await page.getByText('test-secret').count(), 0)
  await click('Revoke')
  await click('Revoke token')
  await page.waitForSelector('dialog', { state: 'detached' })
  assert.equal(writes.at(-1).path, '/api/tokens/t1')
  await click('Analytics')
  await page.locator('select').first().selectOption('pair')
  await page.locator('select').last().selectOption('90')
  await page.waitForSelector('.metrics')
  assert.equal(await page.locator('select').first().inputValue(), 'pair')
  assert.equal(await page.locator('a[download]').getAttribute('href'), '/api/analytics.csv?days=90')
  await click('Changes')
  await page.waitForSelector('.audit')
  await click('Sign out')
  await page.waitForSelector('.login')
  assert.equal(writes.at(-1).path, '/auth/logout')
  assert.deepEqual(failures, [])
  console.log('Dashboard browser checks passed')
} finally {
  await browser.close()
}
