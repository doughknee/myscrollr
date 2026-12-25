/** Immediate feedback while a staff page's JavaScript loads. */
export function AdminRouteLoading({ page }: { page: string }) {
  return (
    // The same frame the page lands in, so its heading does not jump.
    <div className="admin-page mx-auto w-full max-w-[1400px] space-y-5 px-6 py-8 lg:px-8">
      <p role="status" className="text-sm text-base-content/70">
        Opening {page}…
      </p>
      <div aria-hidden="true" className="space-y-5 motion-safe:animate-pulse">
        <div className="h-9 w-44 rounded-lg bg-base-200" />
        <div className="h-9 max-w-xl rounded-lg bg-base-200/60" />
        <div className="h-64 rounded-xl border border-hairline bg-base-150" />
      </div>
    </div>
  )
}
