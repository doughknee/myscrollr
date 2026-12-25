import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, Trash2, UserPlus, Users } from 'lucide-react'
import {
  EmptyState,
  ErrorPanel,
  Loaded,
  PageFrame,
  PageHeader,
  useReport,
} from './ui'
import type { AdminRow } from '@/api/admin'
import { adminApi } from '@/api/admin'
import { useGetToken } from '@/hooks/useGetToken'

/**
 * The Admins section: who has staff access, and the controls to change it
 * without a deploy.
 *
 * A new admin is stored by email with no Logto sub. The server pins their sub
 * the first time they sign in and their Logto-verified address matches, so
 * "claimed" below means "has signed in at least once", not "is allowed".
 *
 * Two removals are refused by the server and hidden here: the last remaining
 * admin, and your own row. Between them there is no sequence of clicks that
 * ends with nobody able to get back in.
 */

export default function AdminsPage() {
  const getToken = useGetToken()
  const [reloads, setReloads] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [email, setEmail] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState<AdminRow | null>(null)
  const [removalBusy, setRemovalBusy] = useState(false)
  const confirmation = useRef<HTMLDialogElement>(null)
  const cancelRemoval = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (removing) {
      confirmation.current?.showModal()
      cancelRemoval.current?.focus()
    }
  }, [removing])
  const closeConfirmation = () => {
    confirmation.current?.close()
    setRemoving(null)
    setError(null)
  }

  const report = useReport(
    useCallback(
      (signal: AbortSignal) => {
        void reloads
        return adminApi.admins(getToken, signal).then((res) => res.admins)
      },
      [getToken, reloads],
    ),
  )
  const admins = report.data
  const load = () => setReloads((n) => n + 1)

  async function add(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await adminApi.addAdmin(getToken, email.trim(), note.trim())
      setEmail('')
      setNote('')
      load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add that admin')
    } finally {
      setBusy(false)
    }
  }

  async function remove(row: AdminRow) {
    if (removalBusy) return
    setRemovalBusy(true)
    setError(null)
    try {
      await adminApi.removeAdmin(getToken, row.id)
      closeConfirmation()
      load()
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not remove that admin',
      )
    } finally {
      setRemovalBusy(false)
    }
  }

  // The delete button is hidden for the two rows the server refuses, so the
  // UI never offers a click that is guaranteed to fail.
  const removable = (row: AdminRow) => !row.self && (admins?.length ?? 0) > 1

  return (
    <PageFrame>
      <div className="admin-stack">
        <PageHeader
          title="Staff access"
          subtitle="Manage who can open the staff console."
        />

        {error && !removing && (
          <ErrorPanel title="Staff access not updated" message={error} />
        )}
        {removing && (
          <dialog
            ref={confirmation}
            className="admin-confirmation"
            aria-labelledby="remove-admin-title"
            aria-describedby="remove-admin-description"
            onCancel={(event) => {
              event.preventDefault()
              if (!removalBusy) closeConfirmation()
            }}
          >
            <h2 id="remove-admin-title">Remove staff access?</h2>
            <p id="remove-admin-description">
              <strong>{removing.email}</strong> This person will no longer be
              able to open the staff console. Their Scrollr account stays
              intact.
            </p>
            {error && (
              <ErrorPanel title="Access removal failed" message={error} />
            )}
            <div className="admin-confirmation-actions">
              <button
                ref={cancelRemoval}
                type="button"
                disabled={removalBusy}
                className="admin-state-action"
                onClick={closeConfirmation}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={removalBusy}
                className="admin-state-action admin-confirmation-danger"
                onClick={() => remove(removing)}
              >
                {removalBusy ? 'Removing…' : 'Remove access'}
              </button>
            </div>
          </dialog>
        )}

        <form onSubmit={add} className="admin-surface admin-access-form">
          <label>
            <span>Email</span>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="person@example.com"
              className="admin-field"
            />
          </label>
          <label>
            <span>Note (optional)</span>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="why they need access"
              className="admin-field"
            />
          </label>
          <button
            type="submit"
            disabled={busy}
            className="admin-button admin-button-primary"
          >
            {busy ? (
              <Loader2 size={16} className="animate-spin" aria-hidden />
            ) : (
              <UserPlus size={16} aria-hidden />
            )}
            Add admin
          </button>
        </form>

        <Loaded report={report} label="admins">
          {(rows) =>
            rows.length === 0 ? (
              <EmptyState title="Staff list is empty" icon={Users}>
                <p>No staff accounts were returned.</p>
                <button
                  type="button"
                  onClick={load}
                  className="admin-state-action focus-visible:outline-2 focus-visible:outline-primary"
                >
                  Refresh staff list
                </button>
              </EmptyState>
            ) : (
              <div className="admin-surface admin-table-wrap">
                <table className="admin-table admin-mobile-table admin-access-table min-w-[38rem]">
                  <thead>
                    <tr>
                      <th>Email</th>
                      <th>Added</th>
                      <th>Last seen</th>
                      <th>
                        <span className="sr-only">Remove</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td>
                          <span className="admin-access-identity">
                            <span className="font-medium">{row.email}</span>
                            {row.self && (
                              <span className="admin-tag admin-tag-accent">
                                you
                              </span>
                            )}
                            {!row.claimed && (
                              <span className="admin-tag">
                                not signed in yet
                              </span>
                            )}
                          </span>
                          {row.note && (
                            <span className="admin-table-sub">{row.note}</span>
                          )}
                        </td>
                        <td data-label="Added">
                          {new Date(row.added_at).toLocaleDateString()}
                          {row.added_by && (
                            <span className="admin-table-sub">
                              by{'\u00a0'}
                              {row.added_by}
                            </span>
                          )}
                        </td>
                        <td data-label="Last seen">
                          {row.last_seen_at
                            ? new Date(row.last_seen_at).toLocaleString()
                            : '—'}
                        </td>
                        <td className="admin-table-action">
                          {removable(row) ? (
                            <button
                              type="button"
                              onClick={() => {
                                setError(null)
                                setRemoving(row)
                              }}
                              aria-label={`Remove ${row.email}`}
                              title={`Remove ${row.email}`}
                              className="admin-icon-button admin-icon-danger"
                            >
                              <Trash2 size={16} aria-hidden />
                            </button>
                          ) : (
                            <span className="admin-table-aside">
                              {row.self
                                ? 'cannot remove yourself'
                                : 'last admin'}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
        </Loaded>
      </div>
    </PageFrame>
  )
}
