import { Check, ChevronLeft, ChevronRight, Copy, X } from 'lucide-preact'
import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { pageSize } from './api'

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}

export function When({ date }: { date: string }) {
  const d = new Date(date)
  return <time dateTime={date} title={d.toLocaleString()}>{d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    hour: '2-digit', minute: '2-digit',
  })}</time>
}

export function Duration({ seconds }: { seconds: number }) {
  for (const [size, label] of [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']] as const) {
    if (seconds % size === 0) return <>{seconds / size} {label}{seconds !== size && 's'}</>
  }
}

export function CopyValue({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (!message) return
    const id = setTimeout(() => setMessage(''), 2600)
    return () => clearTimeout(id)
  }, [message])
  async function copy() {
    try { await navigator.clipboard.writeText(value); setMessage('Copied') }
    catch { setMessage('Select and copy the text instead.') }
  }
  return <button type="button" class="quiet copy" onClick={copy} aria-live="polite">
    {message === 'Copied' ? <Check /> : <Copy />}{message || label}
  </button>
}

export function Dialog({ title, dismiss, children, busy = false }: {
  title: string; dismiss: () => void; children: ComponentChildren; busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = ref.current!
    node.showModal()
    return () => node.close()
  }, [])
  return <dialog ref={ref} aria-labelledby="modal-heading" onCancel={e => {
    e.preventDefault()
    if (!busy) dismiss()
  }}>
    <div class="heading">
      <h2 id="modal-heading">{title}</h2>
      <button class="quiet icon" type="button" aria-label="Close dialog" disabled={busy} onClick={dismiss}><X /></button>
    </div>
    {children}
  </dialog>
}

export function Editor({ title, dismiss, children, save, submit, danger = false }: {
  title: string; dismiss: () => void; children: ComponentChildren
  save: (data: FormData) => Promise<void>; submit: string; danger?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <Dialog title={title} dismiss={dismiss} busy={busy}>
    <form autoComplete="off" onSubmit={async e => {
      e.preventDefault()
      if (busy) return
      const data = new FormData(e.currentTarget)
      setBusy(true)
      setError('')
      try { await save(data) }
      catch (err) { setError(errorText(err)) }
      finally { setBusy(false) }
    }}>
      <fieldset disabled={busy}>
        {children}
        {error && <p role="alert">{error}</p>}
        <div class="submit">
          <button type="button" class="quiet" onClick={dismiss}>Cancel</button>
          <button class={danger ? 'danger' : 'primary'}>{busy ? 'Saving…' : submit}</button>
        </div>
      </fieldset>
    </form>
  </Dialog>
}

export function Empty({ title, children }: { title: string; children?: ComponentChildren }) {
  return <div class="empty"><h2>{title}</h2>{children && <p>{children}</p>}</div>
}

export function Pager({ offset, move, length }: { offset: number; move: (offset: number) => void; length: number }) {
  if (!offset && length < pageSize) return null
  return <div class="pager">
    <button class="quiet" disabled={!offset} onClick={() => move(offset - pageSize)}><ChevronLeft />Previous</button>
    <span>Page {offset / pageSize + 1}</span>
    <button class="quiet" disabled={length < pageSize} onClick={() => move(offset + pageSize)}>Next<ChevronRight /></button>
  </div>
}

export function useList<T>(load: (signal: AbortSignal) => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  function refresh() { setRevision(r => r + 1) }
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setData(undefined)
    load(controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(err => {
      if (!controller.signal.aborted) setError(errorText(err))
    })
    return () => controller.abort()
  }, [...deps, revision])
  const status = error ? <div class="empty"><p role="alert">{error}</p><button onClick={refresh}>Try again</button></div>
    : data ? null : <p class="loading" role="status">Loading…</p>
  return { data, status, refresh }
}
