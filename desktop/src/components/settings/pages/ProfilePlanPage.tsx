/**
 * Profile & plan.
 *
 * Carries over every behavior from the old Account tab: the
 * unauthenticated sign-in card, ProfileField inline editing, the
 * password-reset cooldown, the slot meter, the full subscription-status
 * matrix, the billing portal, and the sign-out confirm.
 *
 * Two identity sources are preserved deliberately. The JWT
 * (`getUserIdentity`) is what this device is authenticated as and is
 * available immediately; the server overview is the editable record and
 * arrives async. The card prefers the server copy and falls back to the
 * JWT so it is never blank on first paint.
 */
import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { openBillingPortal, trialDaysRemaining } from "../../../lib/upgrade";
import { toast } from "sonner";
import { TIER_LABELS, getUserIdentity } from "../../../auth";
import {
  requestPasswordReset,
  updateProfile,
} from "../../../api/client";
import { queryKeys, userOverviewQueryOptions } from "../../../api/queries";
import { useShell } from "../../../shell-context";
import { resolveFreeWidgetLimit } from "../../../tierLimits";
import { slotHeadline, slotSubline, useSlotUsage } from "../../SlotMeter";
import type { SubscriptionTier } from "../../../auth";
import type { SubscriptionInfo } from "../../../api/client";
import {
  ActionRow,
  CARD_SURFACE,
  DisplayRow,
  RowList,
  SettingsGroup,
} from "../SettingsControls";
import ProfileField from "../ProfileField";
import ConfirmDialog from "../../ConfirmDialog";
import { Row } from "./Row";
import { SETTINGS_ROWS } from "../rows";

const R = SETTINGS_ROWS.profile;

// ── Status helpers (unchanged semantics) ────────────────────────

export const STATUS_CONFIG: Record<
  string,
  { label: string; color: string; bg: string }
> = {
  none: { label: "No subscription", color: "text-fg-4", bg: "bg-fg-4/10" },
  active: { label: "Active", color: "text-success", bg: "bg-success/10" },
  trialing: { label: "Free Trial", color: "text-info", bg: "bg-info/10" },
  canceling: { label: "Canceling", color: "text-warn", bg: "bg-warn/10" },
  canceled: { label: "Canceled", color: "text-error", bg: "bg-error/10" },
  past_due: { label: "Past Due", color: "text-error", bg: "bg-error/10" },
};

export function formatAmount(amount: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency.toUpperCase(),
    minimumFractionDigits: 2,
  }).format(amount / 100);
}

export function formatDate(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}


interface ProfilePlanPageProps {
  authenticated: boolean;
  tier: SubscriptionTier;
  subscriptionInfo: SubscriptionInfo | null;
  onLogin: () => void;
  onLogout: () => void;
}

export default function ProfilePlanPage({
  authenticated,
  tier,
  subscriptionInfo: sub,
  onLogin,
  onLogout,
}: ProfilePlanPageProps) {
  const [openingPortal, setOpeningPortal] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);
  const [resetState, setResetState] = useState<"idle" | "sending" | "sent">(
    "idle",
  );
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  // The email is the account's identity, so the inline edit asks first.
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const shell = useShell();
  const slots = useSlotUsage();

  const jwtIdentity = authenticated ? getUserIdentity() : null;

  const {
    data: overview,
    isError: overviewFailed,
    refetch: refetchOverview,
  } = useQuery({
    ...userOverviewQueryOptions(),
    enabled: authenticated,
  });

  const displayName = overview?.identity.name ?? jwtIdentity?.name ?? "";
  const email = overview?.identity.email ?? jwtIdentity?.email ?? "";
  const username = overview?.identity.username ?? "";

  const handleProfileSave = useCallback(
    async (payload: { name?: string; email?: string }, label: string) => {
      await updateProfile(payload);
      await queryClient.invalidateQueries({ queryKey: queryKeys.userOverview });
      toast.success(`${label} updated`);
    },
    [queryClient],
  );

  const handleSendReset = useCallback(async () => {
    try {
      setResetState("sending");
      await requestPasswordReset();
      setResetState("sent");
      toast.success("Password reset email sent");
    } catch (err) {
      setResetState("idle");
      toast.error(
        err instanceof Error
          ? err.message
          : "Failed to send password reset email",
      );
    }
  }, []);

  // Clear the sticky "Email sent" state after 30s so a user who never
  // got the mail can retry. Component-local on purpose: leaving the page
  // resets it, which is the existing behavior.
  useEffect(() => {
    if (resetState !== "sent") return;
    const timer = setTimeout(() => setResetState("idle"), 30_000);
    return () => clearTimeout(timer);
  }, [resetState]);

  const handleOpenPortal = useCallback(async () => {
    try {
      setOpeningPortal(true);
      setPortalError(null);
      await openBillingPortal();
    } catch (err) {
      setPortalError(
        err instanceof Error ? err.message : "Failed to open billing portal",
      );
    } finally {
      setOpeningPortal(false);
    }
  }, []);

  const status = sub?.status ?? "none";
  const statusCfg = STATUS_CONFIG[status] ?? STATUS_CONFIG.none;
  // The cardless trial keeps plan "free" but is a subscription to show:
  // its countdown and the Upgrade that converts it.
  const hasSub = sub && (sub.plan !== "free" || sub.cardless_trial === true) && status !== "none";
  const isLifetime = sub?.lifetime === true;
  // The cardless trial has no Stripe customer behind it: nothing to manage
  // in the portal, so its billing action is Upgrade.
  const cardlessTrial = sub?.cardless_trial === true;

  const displayTier: SubscriptionTier =
    tier === "super_user"
      ? "super_user"
      : status === "trialing"
        ? "uplink_ultimate"
        : tier;

  const trialDays =
    status === "trialing" && sub?.trial_end
      ? trialDaysRemaining(sub.trial_end)
      : null;

  const passwordResetLabel =
    resetState === "sending"
      ? "Sending…"
      : resetState === "sent"
        ? "Email sent"
        : "Send reset email";

  const billingActionLabel =
    status === "past_due"
      ? openingPortal
        ? "Opening…"
        : "Update payment"
      : status === "canceled"
        ? "See plans"
        : cardlessTrial
          ? "Upgrade"
          : status === "trialing"
          ? openingPortal
            ? "Opening…"
            : "Manage trial"
          : openingPortal
            ? "Opening…"
            : "Manage subscription";

  const showBillingAction =
    status === "past_due" ||
    status === "canceled" ||
    ((status === "active" || status === "trialing" || status === "canceling") &&
      !isLifetime);

  // Buying happens on the Uplink page, where both billing intervals are.
  const handleBillingAction =
    status === "canceled" || cardlessTrial
      ? () => void navigate({ to: "/uplink" })
      : handleOpenPortal;

  // ── Signed out ────────────────────────────────────────────────
  if (!authenticated) {
    return (
      <SettingsGroup>
        <RowList>
          <Row id="signIn">
            <ActionRow
              label={R.signIn.label}
              description={R.signIn.description}
              action="Sign in"
              tone="accent"
              onClick={onLogin}
            />
          </Row>
        </RowList>
      </SettingsGroup>
    );
  }

  const initial = (username || displayName || email || "?")
    .trim()
    .charAt(0)
    .toUpperCase();
  const planCohort = overview?.entitlements?.plan_cohort ?? shell.planCohort;
  const freeWidgetLimit = resolveFreeWidgetLimit(
    planCohort,
    overview?.entitlements?.free_widget_limit ?? shell.freeWidgetLimit,
  );
  const cohortLabel = planCohort === "founding_1000"
    ? "Founding 1,000"
    : planCohort === "standard_v2" && displayTier === "free"
      ? "Standard Free"
      : null;

  return (
    <>
      {/* ── Identity card ──────────────────────────────────── */}
      {/* Two search targets, one card: "Signed in as" and "Plan" both
          land here (flashRow matches data-row tokens). The plan anchor
          used to sit on the 20px badge, so "plan" focused a chip. */}
      <div
        data-row="signedIn plan"
        className={`${CARD_SURFACE} flex flex-wrap items-center gap-x-3.5 gap-y-3 p-4`}
      >
        <span
          className="flex size-11 shrink-0 items-center justify-center rounded-full bg-accent/15 text-[17px] font-bold text-accent"
          aria-hidden
        >
          {initial}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-ui-title text-fg">
            {displayName || "Signed in"}
            {username && (
              <span className="ml-1.5 font-mono text-ui-chip font-medium text-fg-4">
                · {username}
              </span>
            )}
          </span>
          {email && (
            <span className="truncate text-ui-meta text-fg-3">{email}</span>
          )}
        </div>
        <span
          className="shrink-0 rounded-full bg-accent/12 px-3 py-1 text-ui-chip font-bold tracking-wide text-accent uppercase"
        >
          {TIER_LABELS[displayTier]} · {slots.used} widget
          {slots.used === 1 ? "" : "s"}
        </span>
        {cohortLabel && (
          <span className="w-full border-t border-fg/7 pt-3 text-ui-meta font-medium text-fg-2">
            {cohortLabel} · {freeWidgetLimit} free widget{freeWidgetLimit === 1 ? "" : "s"}
          </span>
        )}
      </div>

      {/* ── Profile ────────────────────────────────────────── */}
      <SettingsGroup label="Profile">
        <RowList>
          {/* The editable fields hold the server's copy. Until it has loaded
              they would read as an empty profile (and a save would write over
              one the user cannot see), so they wait (UD-10). */}
          {overview ? (
            <>
              <Row id="displayName">
                <ProfileField
                  label={R.displayName.label}
                  value={overview.identity.name ?? ""}
                  placeholder="Add a display name"
                  onSave={(next) => handleProfileSave({ name: next }, "Display name")}
                />
              </Row>
              <Row id="email">
                <ProfileField
                  label={R.email.label}
                  type="email"
                  value={overview.identity.email ?? ""}
                  placeholder="you@example.com"
                  onSave={async (next) => setPendingEmail(next)}
                />
              </Row>
            </>
          ) : overviewFailed ? (
            <Row id="displayName">
              <ActionRow
                label="Couldn’t load your profile"
                description="Your name and email can’t be edited until it loads."
                action="Try again"
                onClick={() => void refetchOverview()}
              />
            </Row>
          ) : (
            <Row id="displayName">
              <DisplayRow label="Profile" value="Loading…" />
            </Row>
          )}
          <Row id="password">
            <ActionRow
              label={R.password.label}
              description={R.password.description}
              action={passwordResetLabel}
              muted={resetState !== "idle"}
              onClick={() => {
                if (resetState === "idle") handleSendReset();
              }}
            />
          </Row>
        </RowList>
      </SettingsGroup>

      {/* ── Subscription ───────────────────────────────────── */}
      {hasSub && (
        <SettingsGroup label="Subscription">
          <RowList>
            <DisplayRow
              label="Status"
              value={
                <span
                  className={`rounded-full px-2 py-0.5 text-ui-chip font-semibold tracking-wide uppercase ${statusCfg.color} ${statusCfg.bg}`}
                >
                  {statusCfg.label}
                </span>
              }
            />
            {sub.amount && sub.currency && !isLifetime && (
              <DisplayRow
                label="Billing"
                value={`${formatAmount(sub.amount, sub.currency)}${
                  sub.interval === "month"
                    ? "/mo"
                    : sub.interval === "year"
                      ? "/yr"
                      : ""
                }`}
                valueClass="text-ui-meta text-fg-2 tabular-nums"
              />
            )}
            {isLifetime && <DisplayRow label="Billing" value="Lifetime access" />}
            {status === "active" && sub.current_period_end && !isLifetime && (
              <DisplayRow
                label="Renews"
                value={formatDate(sub.current_period_end)}
              />
            )}
            {status === "trialing" && sub.trial_end && trialDays !== null && (
              <DisplayRow
                label="Trial"
                value={`${trialDays} day${trialDays !== 1 ? "s" : ""} remaining`}
                valueClass="text-ui-meta text-info"
              />
            )}
            {status === "canceling" && sub.current_period_end && (
              <DisplayRow
                label="Cancels on"
                value={formatDate(sub.current_period_end)}
                valueClass="text-ui-meta text-warn"
              />
            )}
            {sub.pending_downgrade_plan && sub.scheduled_change_at && (
              <DisplayRow
                label="Scheduled change"
                value={`${sub.pending_downgrade_plan} on ${formatDate(sub.scheduled_change_at)}`}
                valueClass="text-ui-meta text-warn"
              />
            )}
            {showBillingAction && (
              <ActionRow
                label={
                  status === "past_due"
                    ? "Update payment method"
                    : status === "canceled"
                      ? "Plans"
                      : cardlessTrial
                        ? "Keep Scrollr Uplink"
                        : "Manage"
                }
                description={
                  status === "past_due"
                    ? "Your last payment failed. Update your card to keep your plan."
                    : status === "canceled"
                      ? "Browse plans and resubscribe."
                      : cardlessTrial
                        ? "No card on file. Upgrade to keep Scrollr Uplink after your trial."
                        : "Open the Stripe billing portal."
                }
                action={billingActionLabel}
                tone={status === "past_due" ? "error" : "accent"}
                onClick={handleBillingAction}
              />
            )}
            {portalError && (
              <div className="px-4 pb-2 text-ui-meta text-error">
                {portalError}
              </div>
            )}
          </RowList>
        </SettingsGroup>
      )}

      {/* ── Widgets ────────────────────────────────────────── */}
      <SettingsGroup label="Widgets">
        <RowList>
          <Row id="slots">
            <ActionRow
              label={slotHeadline(slots)}
              description={slotSubline(slots)}
              action="Open Catalog"
              onClick={() => navigate({ to: "/catalog" })}
            />
          </Row>
          {tier !== "uplink_ultimate" &&
            tier !== "super_user" &&
            !isLifetime && (
              <ActionRow
                label={tier === "free" ? "Upgrade to Scrollr Uplink" : "Upgrade plan"}
                description="More pages on your bar — run more widgets at once."
                action="See Uplink"
                tone="accent"
                onClick={() => void navigate({ to: "/uplink" })}
              />
            )}
        </RowList>
      </SettingsGroup>

      {/* ── Session ────────────────────────────────────────── */}
      <SettingsGroup label="Session">
        <RowList>
          <Row id="signOut">
            <ActionRow
              label={R.signOut.label}
              description={R.signOut.description}
              action="Sign out"
              tone="error"
              onClick={() => setConfirmSignOut(true)}
            />
          </Row>
        </RowList>
      </SettingsGroup>

      <ConfirmDialog
        open={pendingEmail !== null}
        title="Change your account email?"
        description={`Sign-in and billing emails will go to ${pendingEmail ?? ""} from now on.`}
        confirmLabel="Change email"
        onConfirm={() => {
          const next = pendingEmail;
          setPendingEmail(null);
          if (next) {
            handleProfileSave({ email: next }, "Email").catch((err) =>
              toast.error(
                err instanceof Error ? err.message : "Failed to update email",
              ),
            );
          }
        }}
        onCancel={() => setPendingEmail(null)}
      />

      <ConfirmDialog
        open={confirmSignOut}
        title="Sign out of Scrollr?"
        description="You'll need to sign in again to access your subscription, profile, and saved data on this machine. Local preferences (ticker layout, widgets) stay intact."
        confirmLabel="Sign out"
        destructive
        onConfirm={() => {
          setConfirmSignOut(false);
          onLogout();
        }}
        onCancel={() => setConfirmSignOut(false)}
      />
    </>
  );
}
