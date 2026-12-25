import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Search, SearchX } from 'lucide-react'
import { EmptyState, ErrorPanel, Loading, PageFrame, PageHeader } from './ui'
import type { AccountDetail, AccountRow, AccountsPage } from '@/api/admin'
import type { UsersSearch } from '@/lib/adminSearch'
import { adminApi } from '@/api/admin'
import { useGetToken } from '@/hooks/useGetToken'
import { planLabel } from '@/lib/supportConsole'

/**
 * The Users section. Read-only, and not by omission.
 *
 * Reading another person's email, plan and ticket history is already the most
 * sensitive thing in this console. Editing it is a separate decision with
 * separate consequences, so there is no write path here at all — no disabled
 * button, no "coming soon" affordance, nothing to reach for.
 *
 * The list is every account, from Logto. It used to be every row in
 * user_preferences, which meant the 83 people who signed up and never set the
 * app up were not in it at all (REL-265). Search runs against Logto and so
 * matches email and username; widget and ticket counts are local and cannot be
 * searched or sorted across the whole set, which the page says out loud rather
 * than sorting one page and letting it look global.
 */

/** The plan as a person reads it: "Uplink Ultimate", never `uplink_ultimate`. */
function accountPlan(a: AccountRow): string {
  if (a.plan === 'free' || a.status === 'none') return 'Free'
  return `${planLabel(a.plan)}${a.lifetime ? ' · lifetime' : ''} · ${a.status}`
}

/** A date, or an em dash when the event never happened. */
function day(iso: string | null): string {
  return iso ? new Date(iso).toLocaleDateString() : '—'
}

function DetailPanel({ sub, onBack }: { sub: string; onBack: () => void }) {
  const getToken = useGetToken()
  const [detail, setDetail] = useState<AccountDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const backButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    backButton.current?.focus()
  }, [sub])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    setDetail(null)
    setError(null)
    adminApi
      .account(getToken, sub, controller.signal)
      .then((res) => !cancelled && setDetail(res))
      .catch(
        (err: unknown) =>
          !cancelled &&
          setError(
            err instanceof Error ? err.message : 'Could not load that user',
          ),
      )
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [getToken, sub, attempt])

  return (
    <div className="admin-user-detail admin-stack">
      <PageHeader
        className="admin-user-identity"
        eyebrow={
          <button
            ref={backButton}
            type="button"
            onClick={onBack}
            className="admin-back-link"
          >
            <ChevronLeft size={16} aria-hidden /> All users
          </button>
        }
        title={
          detail
            ? (detail.account.email ??
              detail.account.name ??
              detail.account.logto_sub)
            : 'User account'
        }
        subtitle={
          detail && (
            <>
              {accountPlan(detail.account)}
              {detail.account.suspended && ' · suspended'}
              {detail.account.deletion_state &&
                ` · deletion ${detail.account.deletion_state}`}
            </>
          )
        }
      />

      {error && (
        <ErrorPanel
          title="Couldn’t load this user"
          message={error}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      )}
      {!detail && !error && <Loading label="user" />}

      {detail && (
        <>
          <dl className="admin-signals admin-user-dates">
            <div>
              <dt>Signed up</dt>
              <dd>{day(detail.account.signed_up_at)}</dd>
            </div>
            <div>
              <dt>Last sign-in</dt>
              <dd>{day(detail.account.last_sign_in_at)}</dd>
            </div>
            <div>
              <dt>Last used the app</dt>
              <dd>{day(detail.account.last_used_app)}</dd>
            </div>
          </dl>
          <p className="admin-user-account-id">
            Account ID · {detail.account.logto_sub}
          </p>
          {!detail.account.set_up && (
            <p className="admin-user-warning text-warning">
              This account has never set the app up — no preferences were ever
              saved.
            </p>
          )}

          <div className="admin-user-sections">
            <section>
              <h2>
                Widgets <span>({detail.widgets.length})</span>
              </h2>
              <div className="admin-surface admin-list">
                {detail.widgets.length === 0 ? (
                  <p className="admin-empty-inline">No widgets configured.</p>
                ) : (
                  detail.widgets.map((w) => (
                    <div key={w.type} className="admin-list-row">
                      <span className="font-medium">{w.type}</span>
                      <span>
                        {w.enabled ? 'enabled' : 'disabled'}
                        {w.ticker_enabled && ' · on the bar'}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>

            <section>
              <h2>
                Support history <span>({detail.cases.length})</span>
              </h2>
              <div className="admin-surface admin-list">
                {detail.cases.length === 0 ? (
                  <p className="admin-empty-inline">No tickets opened.</p>
                ) : (
                  detail.cases.map((k) => (
                    <div key={k.ticket_number} className="admin-list-item">
                      <div className="admin-list-row">
                        <a
                          href={`/admin/support?ticket=${encodeURIComponent(k.ticket_number)}&rows=ticket`}
                          className="admin-link min-w-0 font-medium"
                        >
                          {k.subject || '(no subject)'}
                        </a>
                        <span className="shrink-0 tabular-nums">
                          {k.ticket_number}
                        </span>
                      </div>
                      <p>
                        {k.status}
                        {k.category && ` · ${k.category}`} ·{' '}
                        {new Date(k.opened_at).toLocaleDateString()}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  )
}

export default function UsersPage({
  search,
  onSearchChange,
}: {
  search?: UsersSearch
  onSearchChange?: (patch: Partial<UsersSearch>, replace?: boolean) => void
} = {}) {
  const getToken = useGetToken()
  const [localSearch, setLocalSearch] = useState<UsersSearch>({
    q: '',
    page: 0,
  })
  const { q: query, page, user: selected } = search ?? localSearch
  const updateSearch = (patch: Partial<UsersSearch>, replace = false) => {
    if (onSearchChange) onSearchChange(patch, replace)
    else setLocalSearch((current) => ({ ...current, ...patch }))
  }
  const listScroll = useRef(0)
  const setSelected = (user: string | null) => {
    if (user) listScroll.current = window.scrollY
    updateSearch({ user: user ?? undefined })
  }
  const [result, setResult] = useState<{
    query: string
    page: number
    data: AccountsPage
  } | null>(null)
  // A previous page is useful on return from detail, but must not be relabeled
  // as matches for a new query or page while its request is still pending.
  const data =
    result?.query === query && result.page === page ? result.data : null
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [loading, setLoading] = useState(true)
  const previousSelection = useRef(selected)
  const userButtons = useRef(new Map<string, HTMLButtonElement>())
  const searchInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const previous = previousSelection.current
    previousSelection.current = selected
    if (!selected && previous) {
      // The list is retained while detail is open. Resume at that account;
      // a changed search can remove it, in which case search is the safe target.
      const target = userButtons.current.get(previous) ?? searchInput.current
      target?.focus({ preventScroll: true })
      window.scrollTo({ top: listScroll.current, behavior: 'instant' })
    }
  }, [selected])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    setError(null)
    setLoading(true)
    // Debounced so typing does not fire a query per keystroke.
    const timer = setTimeout(() => {
      adminApi
        .accounts(getToken, query, page, controller.signal)
        .then((res) => !cancelled && setResult({ query, page, data: res }))
        .catch(
          (err: unknown) =>
            !cancelled &&
            setError(
              err instanceof Error ? err.message : 'Could not load users',
            ),
        )
        .finally(() => !cancelled && setLoading(false))
    }, 250)
    return () => {
      cancelled = true
      controller.abort()
      clearTimeout(timer)
    }
  }, [getToken, query, page, attempt])

  if (selected) {
    return (
      <PageFrame>
        <DetailPanel sub={selected} onBack={() => setSelected(null)} />
      </PageFrame>
    )
  }

  const pageCount = data ? Math.ceil(data.total / data.page_size) : 0
  // The gap REL-265 uncovered: accounts that exist but never saved a
  // preference. Global counts, so they are only honest with no search term.
  const neverSetUp = data ? Math.max(0, data.total - data.set_up) : 0
  const pagination = pageCount > 1 && (
    <div className="admin-users-pagination">
      <button
        type="button"
        disabled={loading || page === 0}
        onClick={() => {
          updateSearch({ page: page - 1 })
          searchInput.current?.focus()
        }}
      >
        <ChevronLeft size={14} aria-hidden /> Previous
      </button>
      <span>
        Page {page + 1} of {pageCount}
      </span>
      <button
        type="button"
        disabled={loading || page + 1 >= pageCount}
        onClick={() => {
          updateSearch({ page: page + 1 })
          searchInput.current?.focus()
        }}
      >
        Next <ChevronRight size={14} aria-hidden />
      </button>
    </div>
  )

  return (
    <PageFrame>
      <div className="admin-users admin-stack">
        <PageHeader
          title="Users"
          subtitle={
            data?.source === 'local' ? (
              <span className="text-warning">
                {data.note ?? 'Logto is unreachable.'} Showing{' '}
                {data.total.toLocaleString()} accounts with local data.
              </span>
            ) : data ? (
              <>
                <strong>{data.total.toLocaleString()}</strong>{' '}
                {data.total === 1 ? 'account' : 'accounts'}
                {query && (data.total === 1 ? ' matches' : ' match')}
                {/* set_up is a count of the whole database, so pairing it with a
                  filtered total would read as a gap within the search. */}
                {!query && (
                  <>
                    {' · '}
                    <strong>{data.set_up.toLocaleString()}</strong> have set up
                    the app ·{' '}
                    <strong className="text-warning">
                      {neverSetUp.toLocaleString()}
                    </strong>{' '}
                    never did
                  </>
                )}
              </>
            ) : (
              // Holds the line so the bar below never jumps when counts land.
              '\u00a0'
            )
          }
        />

        <div className="admin-command-bar admin-users-bar">
          <div className="admin-search-field">
            <Search size={15} aria-hidden />
            <input
              ref={searchInput}
              type="search"
              value={query}
              onChange={(e) => {
                updateSearch({ q: e.target.value, page: 0 }, true)
              }}
              placeholder="Search by email or username"
              aria-label="Search users by email or username"
            />
          </div>
          {data && !error && pagination}
        </div>

        {error && (
          <ErrorPanel
            title="Couldn’t load users"
            message={error}
            onRetry={() => setAttempt((n) => n + 1)}
          />
        )}
        {loading && <Loading label="users" />}

        {data && !error && (
          <>
            {data.accounts.length === 0 ? (
              <EmptyState
                icon={SearchX}
                title={
                  query ? 'No matching accounts' : 'No accounts on this page'
                }
              >
                <p>
                  {query
                    ? 'No accounts match that search. Try another email or username.'
                    : 'No accounts were returned for this page.'}
                </p>
                {(query || page > 0) && (
                  <button
                    type="button"
                    className="admin-state-action"
                    onClick={() => {
                      updateSearch({ q: '', page: 0 }, true)
                      searchInput.current?.focus()
                    }}
                  >
                    {query ? 'Clear search' : 'Back to first page'}
                  </button>
                )}
              </EmptyState>
            ) : (
              <div className="admin-surface admin-table-wrap">
                <table className="admin-table admin-users-table admin-mobile-table min-w-[42rem]">
                  <thead>
                    <tr>
                      <th>User</th>
                      <th>Plan</th>
                      <th>Widgets</th>
                      <th>Tickets</th>
                      <th>Signed up</th>
                      <th>Last sign-in</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.accounts.map((a) => (
                      <tr
                        key={a.logto_sub}
                        onClick={() => setSelected(a.logto_sub)}
                        className="cursor-pointer"
                      >
                        <td className="max-w-[18rem]">
                          <button
                            ref={(element) => {
                              if (element)
                                userButtons.current.set(a.logto_sub, element)
                              else userButtons.current.delete(a.logto_sub)
                            }}
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation()
                              setSelected(a.logto_sub)
                            }}
                            className="admin-link block max-w-full cursor-pointer truncate text-left font-medium focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-primary"
                            aria-label={`View ${a.email ?? a.name ?? a.logto_sub}`}
                          >
                            {a.email ?? a.name ?? '—'}
                          </button>
                          <span className="admin-user-id block truncate">
                            {a.logto_sub}
                            {!a.set_up && (
                              <span className="text-warning">
                                {' '}
                                · never set up
                              </span>
                            )}
                          </span>
                          <span className="admin-user-mobile-summary">
                            <span>{accountPlan(a)}</span>
                            <span>
                              {!a.set_up
                                ? 'Not set up'
                                : a.last_used_app
                                  ? `App used ${day(a.last_used_app)}`
                                  : 'App activity unknown'}
                            </span>
                            {a.tickets > 0 && (
                              <span>
                                {a.tickets}{' '}
                                {a.tickets === 1 ? 'ticket' : 'tickets'}
                              </span>
                            )}
                          </span>
                        </td>
                        <td data-label="Plan">{accountPlan(a)}</td>
                        <td data-label="Widgets">
                          {a.widgets}
                          {a.on_ticker > 0 && (
                            <span className="admin-table-aside">
                              {' '}
                              ({a.on_ticker} on bar)
                            </span>
                          )}
                        </td>
                        <td data-label="Tickets">{a.tickets}</td>
                        <td data-label="Signed up">{day(a.signed_up_at)}</td>
                        <td data-label="Last sign-in">
                          {day(a.last_sign_in_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <p className="admin-footnote">
              Accounts are read-only. Search matches email and username. Widgets
              and tickets come from this database and cannot be sorted or
              searched across the whole set — those columns describe only this
              page.
            </p>

            {pagination}
          </>
        )}
      </div>
    </PageFrame>
  )
}
