import { ChevronRight, Link2, Plus, QrCode, Search } from 'lucide-preact'
import { useEffect, useState } from 'preact/hooks'
import { allPolicies, api, linkState, parseJson, type Link, type Policy } from './api'
import { QR } from './qr'
import { CopyValue, Dialog, Duration, Editor, Empty, Pager, When, useList } from './ui'

function Issue({ policies, dismiss, done }: {
  policies: Policy[]; dismiss: () => void; done: (link: Link) => void
}) {
  const [policyId, setPolicyId] = useState(policies[0].id)
  const [style, setStyle] = useState<Link['style']>('human')
  const policy = policies.find(p => p.id === policyId)!
  const pairing = policy.kind === 'payload'
  return <Editor title="New link" submit="Create link" dismiss={dismiss} save={async form => {
    const label = form.get('label') || undefined
    const alias = form.get('alias') || undefined
    const fields = pairing
      ? { style: 'machine', payload: parseJson(String(form.get('payload')), 'Payload') }
      : { style, destination: form.get('destination'), alias }
    const link = await api<Link>('/api/links', 'POST', { policy_id: policy.id, ttl: Number(form.get('ttl')), label, ...fields })
    done(link)
  }}>
    <label>Policy<select value={policyId} onChange={e => setPolicyId(e.currentTarget.value)}>
      {policies.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select></label>
    {pairing ? <>
      <label>JSON payload<textarea name="payload" key={policy.id} rows={5} spellcheck={false} required />
        <small>Single use via {policy.app_uri}. The QR link is shown only once.</small>
      </label>
      <details><summary>View required schema</summary><pre>{JSON.stringify(policy.schema, null, 2)}</pre></details>
    </> : <>
      <label>Destination<input key={policy.id} type="url" name="destination" placeholder={'https://' + policy.host + '/'} required />
        <small>Must match <code>{policy.pattern}</code></small>
      </label>
      <label>Code style<select value={style} onChange={e => setStyle(e.currentTarget.value as Link['style'])}>
        <option value="human">Readable</option>
        <option value="machine">Compact for scanners</option>
      </select></label>
      {style === 'human' && <label>Custom code (optional)<input name="alias" placeholder="Generate automatically" pattern="[a-z][a-z0-9\-]{2,39}" />
        <small>Use 3–40 lowercase letters, digits or hyphens. Start with a letter.</small>
      </label>}
    </>}
    <label>Lifetime in seconds<input key={policy.id} type="number" name="ttl" required min="1" max={policy.max_ttl} defaultValue={policy.max_ttl} />
      <small>Up to <Duration seconds={policy.max_ttl} />.</small>
    </label>
    <label>Label (optional)<input name="label" maxLength={80} />
      <small>Visible in the dashboard and CLI. Leave out personal data and secrets.</small>
    </label>
  </Editor>
}

function Details({ link, policy, dismiss, revoke, now }: {
  link: Link; policy?: Policy; dismiss: () => void; revoke: () => void; now: number
}) {
  const state = linkState(link, now)
  return <Dialog title={link.label || (link.kind === 'payload' ? 'Pairing code' : 'Link details')} dismiss={dismiss}>
    {link.url && state === 'Active' && <div class="result">
      <QR value={link.url} />
      <strong>{link.url}</strong><CopyValue value={link.url} label="Copy link" />
      {link.kind === 'payload' && <p class="warning">Save this link now. The code won’t appear again after you close this window.</p>}
    </div>}
    <dl>
      {link.destination && <><dt>Destination</dt><dd>{link.destination}</dd></>}
      <dt>State</dt><dd>{state}</dd>
      <dt>Policy</dt><dd>{policy?.name || link.policy_id}</dd>
      <dt>Created</dt><dd><When date={link.created_at} /></dd>
      <dt>Expiration</dt><dd><When date={link.expires_at} /></dd>
      {link.redeemed_at && <><dt>Redeemed</dt><dd><When date={link.redeemed_at} /></dd></>}
      {link.revoked_at && <><dt>Revoked</dt><dd><When date={link.revoked_at} /></dd></>}
      <dt>Link ID</dt><dd>{link.id}</dd>
    </dl>
    <div class="submit">
      {state === 'Active' && <button class="quiet destructive" onClick={revoke}>Revoke link</button>}
      <button onClick={dismiss}>Done</button>
    </div>
  </Dialog>
}

export function Links() {
  const [offset, setOffset] = useState(0)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [now, setNow] = useState(Date.now())
  const [active, setActive] = useState<Link | 'new'>()
  const [confirm, setConfirm] = useState(false)
  const dismiss = () => { setActive(undefined); setConfirm(false) }
  const { data, status, refresh } = useList(signal => Promise.all([
    api<Link[]>('/api/links?offset=' + offset, 'GET', undefined, signal), allPolicies(signal),
  ]), [offset])
  const [links, policies] = data || [[], []]
  // Only re-render the list when the next active link expires.
  useEffect(() => {
    const candidates = [...(data?.[0] ?? [])]
    if (active && active !== 'new') candidates.push(active)
    const next = Math.min(...candidates
      .filter(link => linkState(link, now) === 'Active')
      .map(link => Date.parse(link.expires_at)))
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now() + 1, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [data, active, now])
  const byId = new Map(policies.map(p => [p.id, p]))
  const visible = links.filter(link => (!filter || linkState(link, now) === filter) &&
    [link.label, link.url, link.destination, byId.get(link.policy_id)?.name, link.id].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  return <>
    <div class="heading">
      <h1>Short links</h1>
      {!!policies.length && <button class="primary" onClick={() => setActive('new')}><Plus />New link</button>}
    </div>
    {status}
    {data && !policies.length && <Empty title="Start with a destination">
      <a href="#policies">Create a policy</a> to allow an HTTPS address or an app pairing code.
    </Empty>}
    {data && !!policies.length && <>
      <div class="filters">
        <label class="search"><Search /><input type="search" aria-label="Search this page" placeholder="Search this page" value={query} onInput={e => setQuery(e.currentTarget.value)} /></label>
        <select aria-label="Link state" value={filter} onChange={e => setFilter(e.currentTarget.value)}>
          <option value="">All states</option>
          {['Active', 'Redeemed', 'Expired', 'Revoked'].map(state => <option key={state}>{state}</option>)}
        </select>
      </div>
      {!visible.length && (links.length || offset ? <Empty title="No matching links on this page" /> :
        <Empty title="Ready for your first link">Use New link to create a redirect or a pairing code.</Empty>)}
      {visible.map(link => {
        const state = linkState(link, now)
        return <button key={link.id} class="link-row" onClick={() => setActive(link)}>
          <span class="symbol">{link.style === 'human' ? <Link2 /> : <QrCode />}</span>
          <span class="truncate"><strong>{link.label || link.url || 'Pairing code'}</strong>
            <small>{link.label && link.url ? link.url : link.destination || 'Single use'}</small>
          </span>
          <span class="truncate">{byId.get(link.policy_id)?.name || link.policy_id}<small>Expires <When date={link.expires_at} /></small></span>
          <span class={'state ' + state}>{state}</span>
          <ChevronRight />
        </button>
      })}
      <Pager offset={offset} move={setOffset} length={links.length} />
    </>}
    {active === 'new' && policies.length > 0 && <Issue policies={policies} dismiss={dismiss}
      done={link => { setActive(link); setOffset(0); setFilter(''); setQuery(''); setNow(Date.now()); refresh() }} />}
    {active && active !== 'new' && (confirm ?
      <Editor title="Revoke link?" submit="Revoke link" danger dismiss={() => setConfirm(false)} save={async () => {
        await api('/api/links/' + active.id, 'DELETE')
        dismiss()
        refresh()
      }}><p>This link will stop working immediately. You can’t undo this action.</p></Editor> :
      <Details link={active} policy={byId.get(active.policy_id)} now={now} dismiss={dismiss} revoke={() => setConfirm(true)} />)}
  </>
}
