import { useEffect, useState } from 'react'

export interface GitHubStats {
  stars: number
  forks: number
  issues: number
  /** Whole days since the last push to the repo (0 = pushed today). */
  daysSincePush: number
}

const CACHE_KEY_PREFIX = 'gh-stats-cache:'
const CACHE_TTL_MS = 10 * 60 * 1000

interface CachedEntry {
  stars: number
  forks: number
  issues: number
  daysSincePush: number
  ts: number
}

function readCache(repo: string): GitHubStats | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY_PREFIX + repo)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CachedEntry
    if (Date.now() - parsed.ts > CACHE_TTL_MS) return null
    // Entries written before `daysSincePush` existed or with partial shapes are stale — refetch.
    if (
      typeof parsed.stars !== 'number' ||
      typeof parsed.forks !== 'number' ||
      typeof parsed.issues !== 'number' ||
      typeof parsed.daysSincePush !== 'number'
    ) {
      return null
    }
    return {
      stars: parsed.stars,
      forks: parsed.forks,
      issues: parsed.issues,
      daysSincePush: parsed.daysSincePush,
    }
  } catch {
    return null // private mode / disabled storage / malformed JSON
  }
}

function writeCache(repo: string, stats: GitHubStats) {
  try {
    sessionStorage.setItem(
      CACHE_KEY_PREFIX + repo,
      JSON.stringify({ ...stats, ts: Date.now() } satisfies CachedEntry),
    )
  } catch {
    // private mode / quota — silently skip
  }
}

export function useGitHubStats(repo: string) {
  const [stats, setStats] = useState<GitHubStats | null>(null)

  useEffect(() => {
    const cached = readCache(repo)
    if (cached) {
      setStats(cached)
      return
    }

    let cancelled = false
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(10_000),
    ])
    fetch(`https://api.github.com/repos/${repo}`, { signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (
          !cancelled &&
          typeof data?.stargazers_count === 'number' &&
          typeof data?.forks_count === 'number'
        ) {
          const pushedAt = Date.parse(
            typeof data.pushed_at === 'string' ? data.pushed_at : '',
          )
          const next: GitHubStats = {
            stars: data.stargazers_count,
            forks: data.forks_count,
            issues:
              typeof data.open_issues_count === 'number'
                ? data.open_issues_count
                : 0,
            daysSincePush: Number.isNaN(pushedAt)
              ? 0
              : Math.max(0, Math.round((Date.now() - pushedAt) / 86_400_000)),
          }
          setStats(next)
          writeCache(repo, next)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [repo])

  return stats
}
