import { CornerDownRight, Pencil, Plus, ScanLine } from 'lucide-preact'
import { useState } from 'preact/hooks'
import { allPolicies, api, parseJson, type Policy } from './api'
import { CopyValue, Duration, Editor, Empty, useList } from './ui'

function PolicyEditor({ current, dismiss, done }: {
  current?: Policy; dismiss: () => void; done: () => void
}) {
  const [kind, setKind] = useState<Policy['kind']>(current?.kind || 'redirect')
  const pairing = kind === 'payload'
  return <Editor title={current ? 'Edit policy' : 'New policy'} dismiss={dismiss}
    submit={current ? 'Save and revoke links' : 'Create policy'} danger={!!current}
    save={async form => {
      const fields = pairing
        ? { app_uri: form.get('app_uri'), schema: parseJson(String(form.get('schema')), 'Schema') }
        : { host: form.get('host'), pattern: form.get('pattern') }
      await api(current ? '/api/policies/' + current.id : '/api/policies', current ? 'PUT' : 'POST', {
        name: form.get('name'), kind, single_use: pairing, max_ttl: Number(form.get('max_ttl')), ...fields,
      })
      done()
    }}>
    <label>Name<input name="name" required defaultValue={current?.name} placeholder="Shopme pairing" /></label>
    <label>What can this policy issue?
      <select value={kind} disabled={!!current} onChange={e => setKind(e.currentTarget.value as Policy['kind'])}>
        <option value="redirect">HTTPS redirects</option>
        <option value="payload">Single-use payloads</option>
      </select>
    </label>
    {pairing ? <>
      <label>App URI<input name="app_uri" required defaultValue={current?.app_uri ?? ''} placeholder="shopme://pair" />
        <small>The camera page adds the code as a query parameter. Only a redeemer can retrieve the payload.</small>
      </label>
      <label>JSON Schema<textarea name="schema" spellcheck={false} required rows={7}
        defaultValue={current?.schema ? JSON.stringify(current.schema, null, 2) : ''}
        placeholder={'{\n  "type": "object",\n  "properties": {"id": {"type": "string"}},\n  "required": ["id"],\n  "additionalProperties": false\n}'} />
      </label>
    </> : <>
      <label>Allowed host<input name="host" required defaultValue={current?.host ?? ''} placeholder="example.com" />
        <small>Exact hostname only, without the protocol or path.</small>
      </label>
      <label>Destination pattern<input name="pattern" required spellcheck={false}
        defaultValue={current?.pattern ?? ''} placeholder={String.raw`https://example\.com/docs/.*`} />
        <small>A Rust regular expression must match the full HTTPS URL, including its path.</small>
      </label>
    </>}
    <label>Maximum lifetime in seconds<input name="max_ttl" type="number" min="60" max="31536000" required
      key={kind} defaultValue={current?.max_ttl || (pairing ? 300 : 86400)} /></label>
    {current && <p class="warning">Saving revokes every active link under this policy. Existing tokens will use the new rules.</p>}
  </Editor>
}

export function Policies() {
  const { data, status, refresh } = useList(allPolicies, [])
  const [edit, setEdit] = useState<Policy | 'new'>()
  const dismiss = () => setEdit(undefined)
  return <>
    <div class="heading"><h1>Policies</h1><button class="primary" onClick={() => setEdit('new')}><Plus />New policy</button></div>
    <p class="intro-line">Each policy controls one destination or payload type and how long its links last.</p>
    {status}
    {data?.length === 0 && <Empty title="Choose where your first link can go">Create a policy for an HTTPS host or an app that accepts pairing codes.</Empty>}
    {data?.map(policy => <section key={policy.id} class="policy">
      <div class="heading">
        <h2>{policy.kind === 'payload' ? <ScanLine /> : <CornerDownRight />}{policy.name}</h2>
        <button onClick={() => setEdit(policy)}><Pencil />Edit</button>
      </div>
      <dl>
        <dt>{policy.kind === 'payload' ? 'Single-use payload' : 'HTTPS redirect'}</dt>
        <dd>{policy.app_uri || policy.host}</dd>
        <dt>Maximum lifetime</dt><dd><Duration seconds={policy.max_ttl} /></dd>
        <dt>Policy ID</dt><dd>{policy.id} <CopyValue value={policy.id} /></dd>
        {policy.kind === 'payload' ? <>
          <dt>Validation</dt><dd><details><summary>JSON Schema</summary><pre>{JSON.stringify(policy.schema, null, 2)}</pre></details></dd>
        </> : <><dt>Pattern</dt><dd><code>{policy.pattern}</code></dd></>}
      </dl>
    </section>)}
    {edit && <PolicyEditor current={edit === 'new' ? undefined : edit} dismiss={dismiss} done={() => { dismiss(); refresh() }} />}
  </>
}
