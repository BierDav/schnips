import { KeyRound, Plus } from 'lucide-preact'
import { useState } from 'preact/hooks'
import { allPolicies, api, type Policy, type Role, type Token } from './api'
import { CopyValue, Dialog, Editor, Empty, Pager, When, useList } from './ui'

function NewToken({ policies, dismiss, done }: {
  policies: Policy[]; dismiss: () => void; done: (secret: string) => void
}) {
  const [role, setRole] = useState<Role>(policies.length ? 'issuer' : 'agent')
  const allowed = policies.filter(p => role !== 'redeemer' || p.kind === 'payload')
  return <Editor title="New token" submit="Create token" dismiss={dismiss} save={async data => {
    const result = await api<{secret: string}>('/api/tokens', 'POST', {
      name: data.get('name'), role, policy_id: data.get('policy_id'),
    })
    done(result.secret)
  }}>
    <label>Name<input name="name" required placeholder="Shopme server" />
      <small>Use a distinct name to identify this token in the change history.</small>
    </label>
    <label>Role<select value={role} onChange={e => setRole(e.currentTarget.value as Role)}>
      <option value="issuer" disabled={!policies.length}>Issuer · create links</option>
      <option value="redeemer" disabled={!policies.some(p => p.kind === 'payload')}>Redeemer · retrieve payloads</option>
      <option value="agent">Agent · configure Schnips</option>
    </select></label>
    {role === 'agent' ?
      <p class="warning">Agents can manage all policies, scoped tokens and links, and read analytics. Only a signed-in administrator can create or revoke agent tokens.</p> :
      <label>Allowed policy<select name="policy_id" key={role} required>
        {allowed.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>}
    {!policies.length && <p>Create a policy first if you need an issuer or redeemer.</p>}
  </Editor>
}

export function Tokens() {
  const [offset, setOffset] = useState(0)
  const [active, setActive] = useState<'new' | Token>()
  const [secret, setSecret] = useState('')
  const dismiss = () => setActive(undefined)
  const { data, status, refresh } = useList(signal => Promise.all([
    api<Token[]>('/api/tokens?offset=' + offset, 'GET', undefined, signal), allPolicies(signal),
  ]), [offset])
  const [tokens, policies] = data || [[], []]
  const byId = new Map(policies.map(p => [p.id, p.name]))
  return <>
    <div class="heading"><h1>Tokens</h1><button class="primary" disabled={!data} onClick={() => setActive('new')}><Plus />New token</button></div>
    <p class="intro-line">Give a service access to one policy or let an agent manage the whole workspace.</p>
    {status}
    {data && !tokens.length && <Empty title={offset ? 'No more tokens' : 'No tokens yet'} />}
    {tokens.map(token => <div key={token.id} class="token-row">
      <span class="symbol"><KeyRound /></span>
      <div><strong>{token.name}</strong><small>{token.role} · {token.policy_id ? byId.get(token.policy_id) || token.policy_id : 'All policies'}</small>
        <details><summary>Token ID</summary>{token.id} <CopyValue value={token.id} /></details>
      </div>
      <span>Created <When date={token.created_at} /></span>
      {token.revoked_at ? <span class="state" title={token.revoked_at}>Revoked</span> :
        <button class="quiet destructive" onClick={() => setActive(token)}>Revoke</button>}
    </div>)}
    <Pager offset={offset} move={setOffset} length={tokens.length} />
    {active === 'new' && <NewToken policies={policies} dismiss={dismiss} done={secret => {
      dismiss(); setOffset(0); setSecret(secret); refresh()
    }} />}
    {active && active !== 'new' && <Editor title="Revoke token?" submit="Revoke token" danger dismiss={dismiss} save={async () => {
      await api('/api/tokens/' + active.id, 'DELETE')
      dismiss()
      refresh()
    }}>
      <p><strong>{active.name}</strong> will lose access immediately. Any active links it issued will stop working.</p>
    </Editor>}
    {secret && <Dialog title="Save your token" dismiss={() => setSecret('')}>
      <p>You’ll only see this token once. Keep it on a trusted server, outside your app and source code.</p>
      <pre class="secret">{secret}</pre><CopyValue value={secret} label="Copy token" />
      <p>For the CLI, save it in a private file and set <code>SCHNIPS_TOKEN_FILE</code> to the file path.</p>
      <div class="submit"><button class="primary" onClick={() => setSecret('')}>Done</button></div>
    </Dialog>}
  </>
}
