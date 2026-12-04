import { useState, useMemo, useEffect, useCallback } from 'react'
import { Megaphone, Send, Search, CheckSquare, Square, Loader2, ShieldCheck } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import { usePortal } from '@/lib/store'
import type { BroadcastJob, BroadcastStatus } from '@/types/portal'
import { toast } from 'sonner'

const SECONDS_PER_MESSAGE = 50 // sends are 40 to 60 seconds apart

function duration(messages: number) {
  const min = Math.ceil((messages * SECONDS_PER_MESSAGE) / 60)
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`
}

function JobCard({ job, onCancel, cancelling }: { job: BroadcastJob; onCancel: () => void; cancelling: boolean }) {
  const running = job.status === 'running'
  const title = {
    running: `Sending, about ${duration(job.total - job.next)} left`,
    done: 'Broadcast finished',
    cancelled: 'Broadcast cancelled',
    stopped: 'Broadcast stopped',
  }[job.status]
  return (
    <Card className={job.status === 'stopped' ? 'border-amber-500' : undefined}>
      <CardContent className="p-4 space-y-3 text-sm">
        <div className="flex items-center justify-between gap-3">
          <span className="font-medium flex items-center gap-2">
            {running && <Loader2 className="size-4 animate-spin" />} {title}
          </span>
          {running && (
            <Button size="sm" variant="outline" onClick={onCancel} disabled={cancelling}>
              Cancel
            </Button>
          )}
        </div>
        <Progress value={(job.next / job.total) * 100} aria-label="Broadcast progress" />
        <p className="text-muted-foreground">
          {job.sent} of {job.total} sent
          {job.failed > 0 && `, ${job.failed} failed`}
          {job.skipped > 0 && `, ${job.skipped} skipped`}
        </p>
        {job.reason && <p className="text-amber-700 dark:text-amber-400">Reason: {job.reason}</p>}
        {running && <p className="text-xs text-muted-foreground">You can close this page. It keeps sending in the background.</p>}
      </CardContent>
    </Card>
  )
}

export default function Broadcast() {
  const { contacts, tenant, broadcastJob, sendBroadcast, getBroadcastStatus, cancelBroadcast } = usePortal()

  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<BroadcastStatus | null>(null)

  const refresh = useCallback(() => {
    getBroadcastStatus().then(setStatus).catch(() => {})
  }, [getBroadcastStatus])

  // Reload the allowance when the page opens, the workspace changes or a run ends
  const job = broadcastJob?.tenantId === tenant?.id ? broadcastJob : null
  const jobStatus = job?.status
  useEffect(refresh, [refresh, jobStatus])

  const allowed = useMemo(() => {
    const ids = new Set(status?.eligibleIds ?? [])
    return contacts.filter((c) => ids.has(c.id) && c.optedIn !== false)
  }, [contacts, status])

  const filtered = useMemo(
    () => allowed.filter((c) => c.name.toLowerCase().includes(search.toLowerCase()) || c.phone.includes(search)),
    [allowed, search],
  )

  const remaining = status?.remainingToday ?? 0
  const running = jobStatus === 'running'
  const tooMany = selected.size > remaining

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const send = async () => {
    setBusy(true)
    try {
      await sendBroadcast(message, [...selected])
      toast.success('Broadcast started')
      setMessage('')
      setSelected(new Set())
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not start the broadcast')
    } finally {
      setBusy(false)
    }
  }

  const cancel = async () => {
    setBusy(true)
    try {
      await cancelBroadcast()
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : 'Could not cancel')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="p-4 sm:p-6 space-y-6 max-w-4xl">
      <div>
        <h2 className="text-2xl font-bold tracking-tight flex items-center gap-2">
          <Megaphone className="size-6" /> Broadcast Message
        </h2>
        <p className="text-muted-foreground mt-1">Send one message to many of your customers on WhatsApp.</p>
      </div>

      {job && <JobCard job={job} onCancel={cancel} cancelling={busy} />}

      <div className="grid lg:grid-cols-2 gap-6">
        {/* Contact picker */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <Label>Recipients ({selected.size} selected)</Label>
            <div className="flex gap-2 text-xs">
              <button className="text-primary hover:underline" onClick={() => setSelected(new Set(filtered.map((c) => c.id)))}>Select all</button>
              <span className="text-muted-foreground">·</span>
              <button className="text-muted-foreground hover:underline" onClick={() => setSelected(new Set())}>Clear</button>
            </div>
          </div>

          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            <Input className="pl-9" placeholder="Search contacts…" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>

          <div className="border rounded-lg overflow-hidden divide-y max-h-96 overflow-y-auto">
            {filtered.length === 0 && (
              <p className="px-4 py-8 text-center text-sm text-muted-foreground">
                {!status ? 'Loading…' : allowed.length ? 'No contacts found' : 'Nobody has messaged this number yet. People appear here after they write to you.'}
              </p>
            )}
            {filtered.map((c) => (
              <button key={c.id} className="w-full flex items-center gap-3 px-4 py-3 hover:bg-accent text-left" onClick={() => toggle(c.id)}>
                {selected.has(c.id) ? (
                  <CheckSquare className="size-4 text-primary shrink-0" />
                ) : (
                  <Square className="size-4 text-muted-foreground shrink-0" />
                )}
                <div className="flex-1 min-w-0">
                  <div className="font-medium truncate">{c.name}</div>
                  <div className="text-xs text-muted-foreground">{c.phone}</div>
                </div>
                {c.tags?.length > 0 && (
                  <Badge variant="secondary" className="shrink-0 text-xs">{c.tags.length} {c.tags.length === 1 ? 'tag' : 'tags'}</Badge>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Compose */}
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="broadcast-message">Message</Label>
            <textarea
              id="broadcast-message"
              className="w-full rounded-md border bg-background px-3 py-2 text-sm resize-none min-h-40"
              placeholder="Type your broadcast message here…"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
            {status && <p className="text-xs text-muted-foreground">Added at the end: “{status.footer}”</p>}
          </div>

          {tooMany && status?.connected && (
            <p className="text-sm text-amber-700 dark:text-amber-400">
              You can send to {remaining} more {remaining === 1 ? 'person' : 'people'} today. Please select fewer.
            </p>
          )}
          {status && !status.connected && (
            <p className="text-sm text-amber-700 dark:text-amber-400">Connect a WhatsApp number first.</p>
          )}

          <Button
            className="w-full"
            disabled={busy || running || !status?.connected || selected.size === 0 || tooMany || !message.trim()}
            onClick={send}
          >
            <Send className="size-4 mr-2" />
            Send to {selected.size} contact{selected.size !== 1 ? 's' : ''}
            {selected.size > 1 && ` (about ${duration(selected.size)})`}
          </Button>

          <div className="rounded-lg border p-3 text-xs text-muted-foreground space-y-1.5">
            <p className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldCheck className="size-4" /> How we protect your number
            </p>
            <p>Messages go out 40 to 60 seconds apart, up to {status?.perDay ?? 100} people a day per number.</p>
            <p>Only people who messaged you first are listed. Anyone who replies STOP is removed.</p>
            <p>Sending stops by itself if WhatsApp starts rejecting messages. This lowers the risk of a ban but can't remove it.</p>
          </div>
        </div>
      </div>
    </div>
  )
}
