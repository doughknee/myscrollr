/**
 * TanStack Query client configuration.
 *
 * Shared between both windows (each gets its own instance since
 * they are separate browser contexts in Tauri).
 */
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api/client";

/** Retry at most once, skipping non-retryable 4xx client errors (RES-M15). */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 1) return false;
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 429) {
    return false;
  }
  return true;
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 10s stale time — matches the previous manual 10s throttle
        staleTime: 10_000,
        // 5 min garbage collection
        gcTime: 5 * 60 * 1000,
        // Refetch when the window regains focus
        refetchOnWindowFocus: true,
        // Retry once on transient failures; skip non-retryable 4xx
        retry: shouldRetryQuery,
      },
    },
  });
}
