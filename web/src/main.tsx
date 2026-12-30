import '@fontsource-variable/instrument-sans'
import './style.css'
import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { LogOut, RefreshCw } from 'lucide-preact'
import { api, RequestError, type Account } from './api'
import { Brand, Login } from './login'
import { Links } from './links'
import { Policies } from './policies'
import { Tokens } from './tokens'
import { Analytics, Audit } from './history'
import { errorText, useList } from './ui'

const pages = [
  { path: 'links', label: 'Links', Screen: Links },
  { path: 'policies', label: 'Policies', Screen: Policies },
  { path: 'tokens', label: 'Tokens', Screen: Tokens },
  { path: 'analytics', label: 'Analytics', Screen: Analytics },
  { path: 'changes', label: 'Changes', Screen: Audit },
]

function currentPage() {
  return pages.find(page => '#' + page.path === location.hash) || pages[0]
}

function Dashboard({ account, exit }: { account: Account; exit: () => void }) {
  const [page, setPage] = useState(currentPage)
  const [revision, refresh] = useState(0)
  const [error, setError] = useState('')
  useEffect(() => {
    const navigate = () => { setPage(currentPage()); window.scrollTo(0, 0) }
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [])
  useEffect(() => { document.title = page.label + ' · Schnips' }, [page])
  async function logout() {
    try { await api('/auth/logout', 'POST'); exit() }
    catch (err) { setError(errorText(err)) }
  }
  return <>
    <header>
      <div class="bar">
        <a href="#links"><Brand /></a>
        <nav aria-label="Workspace">{pages.map(item => <a href={'#' + item.path} key={item.path}
          aria-current={page === item ? 'page' : undefined}>{item.label}</a>)}</nav>
        <span class="account">{account.name}</span>
        <button aria-label="Refresh" title="Refresh" class="quiet icon" onClick={() => refresh(n => n + 1)}><RefreshCw /></button>
        <button class="quiet" onClick={logout}><LogOut />Sign out</button>
      </div>
    </header>
    <main class="workspace">
      {error && <p role="alert">{error}</p>}
      <page.Screen key={revision} />
    </main>
  </>
}

async function identify(signal: AbortSignal) {
  try { return await api<Account>('/api/me', 'GET', undefined, signal) }
  catch (err) {
    if (err instanceof RequestError && err.status === 401) return null
    throw err
  }
}

function App() {
  const { data, status } = useList(identify, [])
  const [signedOut, setSignedOut] = useState<'logout' | 'expired'>()
  useEffect(() => {
    const expired = () => setSignedOut('expired')
    window.addEventListener('sessionexpired', expired)
    return () => window.removeEventListener('sessionexpired', expired)
  }, [])
  if (signedOut || data === null) return <Login expired={signedOut === 'expired'} />
  if (!data) return <main class="workspace">{status}</main>
  return <Dashboard account={data} exit={() => setSignedOut('logout')} />
}

render(<App />, document.getElementById('app')!)
