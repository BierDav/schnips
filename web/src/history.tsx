import { Download } from 'lucide-preact'
import { useState } from 'preact/hooks'
import { allPolicies, api, events, summarize, type Change, type Metric, type Stat } from './api'
import { Empty, Pager, When, useList } from './ui'

export function Audit() {
  const [offset, setOffset] = useState(0)
  const { data, status } = useList(signal => api<Change[]>('/api/audit?offset=' + offset, 'GET', undefined, signal), [offset])
  return <>
    <div class="heading"><h1>Changes</h1></div>
    <p class="intro-line">Actions by people, services and agents, newest first.</p>
    {status}
    {data && (data.length ? <table class="audit">
      <thead><tr><th>Who</th><th>Action</th><th>Target</th><th>When</th></tr></thead>
      <tbody>{data.map((change, i) => <tr key={i}>
        <td>{change.actor}</td><td>{change.action}</td><td>{change.target}</td><td><When date={change.created_at} /></td>
      </tr>)}</tbody>
    </table> : <Empty title={offset ? 'No more changes' : 'No changes recorded yet'} />)}
    {data && <Pager offset={offset} move={setOffset} length={data.length} />}
  </>
}

const display = { issued: 'Issued', redirected: 'Redirects', opened: 'App pages opened', redeemed: 'Redeemed' }

function Chart({ rows, days, policy }: { rows: Stat[]; days: number; policy: string }) {
  const [metric, setMetric] = useState<Metric>('issued')
  const series = summarize(rows, days, policy)
  const peak = Math.max(...series.map(entry => entry[metric]))
  const width = 900 / days
  return <>
    <div class="metrics">
      {events.map(key => <button key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>
        {display[key]}<strong>{series.reduce((sum, entry) => sum + entry[key], 0).toLocaleString()}</strong>
      </button>)}
    </div>
    {peak ? <figure>
      <figcaption>{display[metric]} per day, UTC <span>Peak {peak.toLocaleString()}</span></figcaption>
      <svg viewBox="0 0 900 180" width="100%" height="180" preserveAspectRatio="none" aria-hidden="true">
        <path stroke="currentColor" opacity=".18" d="M0 .5H900 M0 90H900 M0 179.5H900" />
        {series.map((entry, i) => {
          const height = entry[metric] ? Math.max(2, 180 * entry[metric] / peak) : 0
          return <rect key={entry.day} x={(i + .1) * width} y={180 - height} width={width * .8} height={height} rx="2">
            <title>{entry.day} · {entry[metric]}</title>
          </rect>
        })}
      </svg>
      <div class="dates"><span>{series[0].day}</span><span>{series[days - 1].day}</span></div>
    </figure> : <Empty title="No events for this selection">Choose another event, date range or policy.</Empty>}
    <details class="daily"><summary>Daily counts in UTC</summary>
      <div class="scroll"><table>
        <thead><tr><th>Day</th>{events.map(key => <th key={key}>{display[key]}</th>)}</tr></thead>
        <tbody>{series.reverse().map(entry => <tr key={entry.day}>
          <td>{entry.day}</td>{events.map(key => <td key={key}>{entry[key].toLocaleString()}</td>)}
        </tr>)}</tbody>
      </table></div>
    </details>
  </>
}

export function Analytics() {
  const [days, setDays] = useState(30)
  const [policy, setPolicy] = useState('')
  const { data, status } = useList(signal => Promise.all([
    api<Stat[]>('/api/analytics?days=' + days, 'GET', undefined, signal), allPolicies(signal),
  ]), [days])
  return <>
    <div class="heading">
      <h1>Analytics</h1>
      <a class="button" download="schnips.csv" href={'/api/analytics.csv?days=' + days}><Download />All policies CSV</a>
    </div>
    <div class="filters">
      <select aria-label="Policy" value={policy} onChange={e => setPolicy(e.currentTarget.value)}>
        <option value="">All policies</option>
        {data?.[1].map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <select aria-label="Date range" value={days} onChange={e => setDays(Number(e.currentTarget.value))}>
        {[7, 30, 90].map(n => <option value={n} key={n}>Last {n} days</option>)}
      </select>
    </div>
    {status}
    {data && <Chart rows={data[0]} days={days} policy={policy} />}
  </>
}
