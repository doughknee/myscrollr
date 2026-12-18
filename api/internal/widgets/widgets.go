package widgets

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/events"
	"github.com/brandon-relentnet/myscrollr/api/internal/ingestread"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
)

// configOrDefault stores the catalog's DefaultConfig when a create carries no
// config, so a row made without one (the first-run default widget posts {})
// is still a working widget instead of an empty shell (SCROLLR-252).
func configOrDefault(widgetType string, cfg map[string]interface{}) map[string]interface{} {
	if len(cfg) > 0 {
		return cfg
	}
	if def := platform.DefaultConfigFor(widgetType); def != nil {
		return def
	}
	return map[string]interface{}{}
}

// CountEnabledWidgets returns how many enabled widgets a user
// currently has — the "slots in use" for the widget/slot model. Used by
// CreateWidget to gate new additions against the tier's MaxWidgets cap.
//
// A row whose widget_type is no longer in the catalog (a retired widget,
// e.g. fantasy_yahoo/predictions after SCROLLR-239) never counts: it is
// unusable and unremovable by the user, so letting it hold a slot forever
// locks them out of adding anything new (SCROLLR-245). Free-slot widgets
// (clock, weather — the catalog's FreeSlot flag) never count either
// (SCROLLR-282).
func CountEnabledWidgets(ctx context.Context, logtoSub string) (int, error) {
	return countEnabledWidgetsWith(ctx, platform.DBPool, logtoSub)
}

func countEnabledWidgetsWith(ctx context.Context, q platform.Querier, logtoSub string) (int, error) {
	rows, err := q.Query(ctx,
		`SELECT widget_type FROM user_widgets WHERE logto_sub = $1 AND enabled = true`,
		logtoSub)
	if err != nil {
		return 0, err
	}
	defer rows.Close()

	n := 0
	for rows.Next() {
		var widgetType string
		if err := rows.Scan(&widgetType); err != nil {
			return 0, err
		}
		if platform.IsKnownWidgetType(widgetType) && !platform.IsFreeSlotWidgetType(widgetType) {
			n++
		}
	}
	return n, rows.Err()
}

// callWidgetLifecycle delivers a widget lifecycle event to its backing
// local source (ADR-0002; every source is in-process now). Most sources
// only need per-user cache invalidation — the one live behavior of the
// retired HTTP lifecycle contract (Appendix A); rss provides a full
// lifecycle hook because it also syncs custom feeds into the
// polling-target tables.
func callWidgetLifecycle(ctx context.Context, widgetType, event, userSub string, config, oldConfig map[string]interface{}, enabled *bool) {
	// Resolve to the backing data source so widget types (e.g. "news") reach
	// the right source's lifecycle hook (rss). Legacy coarse types map to
	// themselves.
	source := platform.DataSourceForWidget(widgetType)
	ingestread.DispatchLifecycle(source, event, userSub, config, oldConfig, enabled)
}

// GetWidgets returns all widgets for the authenticated user.
func GetWidgets(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	widgets, err := platform.GetUserWidgets(userID)
	if err != nil {
		log.Printf("[Widgets] Error fetching widgets: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to fetch widgets",
		})
	}

	return c.JSON(fiber.Map{"widgets": widgets})
}

func isWatchlist(widgetType string) bool {
	return widgetType == "finance_stocks" || widgetType == "finance_crypto"
}

// A missing list is a settings edit. An explicit [] clears the watchlist.
// Reject a malformed list rather than replacing saved symbols with a scalar.
func malformedWatchlist(widgetType string, config map[string]any) bool {
	symbols, present := config["symbols"]
	if !isWatchlist(widgetType) || !present {
		return false
	}
	_, ok := symbols.([]any) // JSON body, before catalog defaults are applied
	return !ok
}

func symbolCount(config map[string]any) int {
	switch symbols := config["symbols"].(type) {
	case []any: // JSON request or stored config
		return len(symbols)
	case []string: // catalog default
		return len(symbols)
	}
	return 0
}

// A watchlist over the plan limit can shrink or swap symbols. Each
// reduction becomes the new ceiling until the list fits the plan again.
func watchlistLimit(tier, widgetType string, config, current map[string]any) *TierLimitError {
	if !isWatchlist(widgetType) {
		return nil
	}
	limits, ok := DefaultTierLimits[tier]
	if !ok {
		tier = "free"
		limits = DefaultTierLimits[tier]
	}
	n := symbolCount(config)
	if limits.Symbols == nil || n <= *limits.Symbols || n <= symbolCount(current) {
		return nil
	}
	return &TierLimitError{Tier: tier, WidgetType: widgetType, Field: "symbols", Limit: *limits.Symbols, Got: n}
}

// Serialize slot changes even before the account has a preferences row.
// Billing holds this same key while it prunes after a downgrade.
func lockWidgetSlots(ctx context.Context, tx pgx.Tx, userID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('billing:' || $1, 0))`, userID)
	return err
}

type widgetWrite struct {
	tier         string
	create       bool
	enable       bool
	localWidgets int
	oldConfig    map[string]any
}

func (w *widgetWrite) checkSlots(ctx context.Context, tx pgx.Tx, userID, widgetType string) error {
	if !w.create && !w.enable {
		return nil
	}
	if MaxWidgetsForTier(w.tier) == nil || platform.IsFreeSlotWidgetType(widgetType) {
		return nil
	}
	if !w.create {
		// An idempotent enable must still succeed at or above the limit.
		var enabled bool
		err := tx.QueryRow(ctx, `SELECT enabled FROM user_widgets
			WHERE logto_sub = $1 AND widget_type = $2 FOR UPDATE`, userID, widgetType).Scan(&enabled)
		if err != nil || enabled {
			return err
		}
	}
	e, err := platform.UserEntitlementWith(ctx, tx, userID)
	if err != nil {
		return err
	}
	count, err := countEnabledWidgetsWith(ctx, tx, userID)
	if err != nil {
		return err
	}
	if w.localWidgets >= e.FreeWidgetLimit-count {
		return &TierLimitError{Tier: w.tier, WidgetType: widgetType, Field: "widgets", Limit: e.FreeWidgetLimit, Got: count + w.localWidgets + 1}
	}
	return nil
}

// Save the widget and its polling targets atomically, including quota checks.
func saveWidget(userID, widgetType string, config map[string]interface{}, write *widgetWrite, query string, args ...interface{}) (platform.Widget, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var widget platform.Widget
	tx, err := platform.DBPool.Begin(ctx)
	if err != nil {
		return widget, err
	}
	defer tx.Rollback(context.Background())
	// Acquire the slot lock before any widget row or RSS polling locks.
	if write.create || write.enable || (config != nil && platform.DataSourceForWidget(widgetType) == "rss") {
		if err := lockWidgetSlots(ctx, tx, userID); err != nil {
			return widget, err
		}
	}
	if err := write.checkSlots(ctx, tx, userID, widgetType); err != nil {
		return widget, err
	}
	if !write.create && config != nil {
		// Compare against the latest committed config and hold the row through
		// the write. A stale edit must not restore a concurrently reduced list.
		readConfig := `SELECT config FROM user_widgets WHERE logto_sub = $1 AND widget_type = $2`
		if isWatchlist(widgetType) {
			readConfig += " FOR UPDATE"
		}
		if err := tx.QueryRow(ctx, readConfig, userID, widgetType).Scan(&write.oldConfig); err != nil {
			return widget, err
		}
		if limited := watchlistLimit(write.tier, widgetType, config, write.oldConfig); limited != nil {
			return widget, limited
		}
	}
	if platform.DataSourceForWidget(widgetType) == "rss" && config != nil {
		if err := ingestread.SyncRSSFeeds(ctx, tx, userID, config); err != nil {
			return widget, err
		}
	}
	var raw []byte
	if err := tx.QueryRow(ctx, query, args...).Scan(&widget.ID, &widget.LogtoSub, &widget.WidgetType, &widget.Enabled, &widget.TickerEnabled, &raw, &widget.CreatedAt, &widget.UpdatedAt); err != nil {
		return widget, err
	}
	if err := json.Unmarshal(raw, &widget.Config); err != nil {
		return widget, err
	}
	return widget, tx.Commit(ctx)
}

func rssWriteFailure(c *fiber.Ctx, userID string, err *ingestread.RSSWriteError) error {
	ingestread.RecordRSSAbuse(userID, err.Reason)
	if err.RetryAfter > 0 {
		c.Set("Retry-After", strconv.Itoa(err.RetryAfter))
	}
	return c.Status(err.Status).JSON(platform.ErrorResponse{Status: "error", Error: err.Message})
}

// CreateWidget adds a new widget for the authenticated user.
func CreateWidget(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		log.Printf("[Widgets] create rejected: no user on request")
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	var req struct {
		WidgetType string                 `json:"widget_type"`
		Config     map[string]interface{} `json:"config"`
		// LocalWidgets is the client's count of enabled utility widgets
		// that use a slot (timer/sysmon/…, NOT the FreeSlot ones — clock and
		// weather). They live in preferences, not user_widgets, but they count
		// toward the slot cap — so the client reports them and the slot gate
		// adds them to the DB widget count. Absent (older client) = 0,
		// degrading to a data-widget-only gate; clients before the
		// widget-pages release still include clock/weather in it, which only
		// ever errs toward counting more.
		LocalWidgets int `json:"local_widgets"`
	}
	if err := c.BodyParser(&req); err != nil {
		log.Printf("[Widgets] create body parse failed for %s: %v", userID, err)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Invalid request body",
		})
	}

	// The catalog is the only authority on what a widget is.
	//
	// This used to also accept anything registered in Redis service discovery
	// — a different concept entirely, and a set of BACKEND SERVICES. It let a
	// coarse legacy widget_type through even though the catalog only knew the
	// split id, producing a row with no catalog entry: it consumed a slot,
	// resolved to no source, subscribed to no SSE topic, fired no lifecycle
	// event, and could not render. The OR was added so coarse types
	// ("sports") kept working during the widget/slot transition; that
	// transition is over and those types no longer exist.
	if !platform.IsKnownWidgetType(req.WidgetType) {
		log.Printf("[Widgets] create rejected for %s: unknown widget type %q", userID, req.WidgetType)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Unknown widget type",
		})
	}
	// Utility widgets (clock/weather/…) live in desktop preferences, not
	// user_widgets. A row for one has no backing data source and would
	// double-count against the slot cap (once here, once via
	// local_widgets), so reject it outright.
	if platform.IsUtilityWidgetType(req.WidgetType) {
		log.Printf("[Widgets] create rejected for %s: %s is a local utility widget", userID, req.WidgetType)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Utility widgets are stored locally, not as server-side widgets",
		})
	}
	// The client attests its local utility-widget count; never let a
	// negative value subtract from the server-side slot count.
	if req.LocalWidgets < 0 {
		req.LocalWidgets = 0
	}

	if malformedWatchlist(req.WidgetType, req.Config) {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: "Watchlist symbols must be an array."})
	}
	req.Config = configOrDefault(req.WidgetType, req.Config)
	if platform.DataSourceForWidget(req.WidgetType) == "rss" {
		if err := ingestread.ValidateRSSConfig(req.Config); err != nil {
			ingestread.RecordRSSAbuse(userID, "invalid_destination")
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: err.Error()})
		}
	}

	tier := platform.TierFromRoles(platform.GetUserRoles(c))
	if limited := watchlistLimit(tier, req.WidgetType, req.Config, nil); limited != nil {
		return c.Status(fiber.StatusForbidden).JSON(tierLimitErrorResponse(limited))
	}

	// Availability gate: the catalog's required_tier. The desktop already
	// checks this and renders "Requires <tier> — Upgrade", but only the API
	// decides what actually gets stored, so a direct POST bypassed it. Every
	// catalog entry is "free" today, which makes this a no-op right now — and
	// is exactly why it was worth adding before the first paid widget, rather
	// than discovering the gate was decorative afterwards.
	if def, ok := platform.WidgetByID(req.WidgetType); ok && !TierMeets(tier, def.RequiredTier) {
		log.Printf("[Widgets] %s on %s attempted %s (requires %s)", userID, tier, req.WidgetType, def.RequiredTier)
		return c.Status(fiber.StatusForbidden).JSON(platform.ErrorResponse{
			Status: "error",
			Error: fmt.Sprintf("%s requires the %s plan.",
				def.Name, TierDisplayName(def.RequiredTier)),
		})
	}

	write := widgetWrite{tier: tier, create: true, localWidgets: req.LocalWidgets}
	configJSON, _ := json.Marshal(req.Config)

	ch, err := saveWidget(userID, req.WidgetType, req.Config, &write, `
		INSERT INTO user_widgets (logto_sub, widget_type, config)
		VALUES ($1, $2, $3)
		RETURNING id, logto_sub, widget_type, enabled, ticker_enabled, config, created_at, updated_at
	`, userID, req.WidgetType, configJSON)
	if err != nil {
		var limit *TierLimitError
		if errors.As(err, &limit) {
			return c.Status(fiber.StatusForbidden).JSON(tierLimitErrorResponse(limit))
		}
		var limited *ingestread.RSSWriteError
		if errors.As(err, &limited) {
			return rssWriteFailure(c, userID, limited)
		}
		if strings.Contains(err.Error(), "unique") || strings.Contains(err.Error(), "duplicate") {
			log.Printf("[Widgets] create conflict for %s: %s already added", userID, req.WidgetType)
			return c.Status(fiber.StatusConflict).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "That widget is already added",
			})
		}
		log.Printf("[Widgets] Create error: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to create widget",
		})
	}

	afterWidgetCreated(context.Background(), userID, ch)

	return c.Status(fiber.StatusCreated).JSON(ch)
}

// afterWidgetCreated is everything that follows a committed user_widgets
// insert: SSE resubscribe, the lifecycle hook, analytics, cache drops. Shared
// by CreateWidget and the starter set (SCROLLR-283) so a widget made either
// way is indistinguishable.
func afterWidgetCreated(ctx context.Context, userID string, ch platform.Widget) {
	// Rebuild SSE topic subscriptions on every replica holding a
	// connection for this user (Redis control message, ADR-0001)
	if ch.Enabled {
		events.NotifyTopicSubscriptionChange(userID)
	}

	// Fire the "created" lifecycle hook (in-process for local sources)
	callWidgetLifecycle(ctx, ch.WidgetType, "created", userID, ch.Config, nil, nil)
	recordWidgetChange(ctx, userID, ch.WidgetType, "added")

	// Invalidate dashboard cache so next poll gets fresh data
	platform.InvalidateDashboardCache(userID)
	// Widget summary in the overview response changed — drop the
	// per-user overview cache so the next /users/me/overview rebuilds.
	platform.InvalidateOverviewCache(ctx, userID)
}

// recordWidgetChange writes one add/remove fact for the admin widget
// analytics (SCROLLR-210). It is the real change — the row was just inserted
// or deleted — so a reload never produces one. Only accounts with usage
// analytics on have an enrollment row, and the INSERT ... SELECT reads that
// row's internal flag, so consent is enforced by the join and nothing is
// written for anyone else. Only catalog ids are stored: the closed
// vocabulary is the privacy boundary.
func recordWidgetChange(ctx context.Context, userID, widgetType, change string) {
	if platform.DBPool == nil {
		return
	}
	if _, ok := platform.WidgetByID(widgetType); !ok {
		return
	}
	// Staff is a table, not a stored flag: an account added to admin_users
	// after enrolling is internal from its next change, not its next consent
	// re-read (the presence check-in derives it the same way).
	if _, err := platform.DBPool.Exec(ctx, `
		INSERT INTO presence_widget_changes (logto_sub, widget_type, change, internal)
		SELECT e.logto_sub, $2, $3,
		       e.internal OR EXISTS (SELECT 1 FROM admin_users a WHERE a.logto_sub = e.logto_sub)
		  FROM product_analytics_enrollments e WHERE e.logto_sub = $1`,
		userID, widgetType, change); err != nil {
		log.Printf("[Widgets] record %s %s: %v", change, widgetType, err)
	}
}

// UpdateWidget updates a widget by type for the authenticated user.
func UpdateWidget(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		// Every early return below logs. Before REL-238 none of them did,
		// and a desktop stuck on an expired token produced a per-action
		// toast on the client and total silence in both replicas — hours
		// of narrowing to find a 401 nobody had recorded.
		log.Printf("[Widgets] update rejected: no user on request for %q", c.Params("type"))
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	widgetType := c.Params("type")
	// Catalog-only, same as CreateWidget — see the note there.
	if !platform.IsKnownWidgetType(widgetType) {
		log.Printf("[Widgets] update rejected for %s: unknown widget type %q", userID, widgetType)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Unknown widget type",
		})
	}

	var req struct {
		Enabled       *bool                  `json:"enabled"`
		TickerEnabled *bool                  `json:"ticker_enabled"`
		Config        map[string]interface{} `json:"config"`
		// LocalWidgets mirrors CreateWidget: the client's count of enabled
		// utility widgets, added to the DB count when gating a re-enable.
		// Absent (older client) = 0.
		LocalWidgets int `json:"local_widgets"`
	}
	if err := c.BodyParser(&req); err != nil {
		log.Printf("[Widgets] update body parse failed for %s on %s: %v", userID, widgetType, err)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Invalid request body",
		})
	}
	if req.LocalWidgets < 0 {
		req.LocalWidgets = 0
	}

	if malformedWatchlist(widgetType, req.Config) {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: "Watchlist symbols must be an array."})
	}
	if platform.DataSourceForWidget(widgetType) == "rss" && req.Config != nil {
		if err := ingestread.ValidateRSSConfig(req.Config); err != nil {
			ingestread.RecordRSSAbuse(userID, "invalid_destination")
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: err.Error()})
		}
	}

	// Build dynamic UPDATE query
	setClauses := []string{"updated_at = now()"}
	args := []interface{}{userID, widgetType}
	argIdx := 3

	if req.Enabled != nil {
		setClauses = append(setClauses, fmt.Sprintf("enabled = $%d", argIdx))
		args = append(args, *req.Enabled)
		argIdx++
	}
	if req.TickerEnabled != nil {
		setClauses = append(setClauses, fmt.Sprintf("ticker_enabled = $%d", argIdx))
		args = append(args, *req.TickerEnabled)
		argIdx++
	}
	if req.Config != nil {
		// A settings-only edit must leave the saved watchlist intact.
		// Clients send an explicit empty array to clear a list.
		if _, hasList := req.Config["symbols"]; isWatchlist(widgetType) && !hasList {
			setClauses = append(setClauses, fmt.Sprintf("config = config || $%d::jsonb", argIdx))
		} else {
			setClauses = append(setClauses, fmt.Sprintf("config = $%d", argIdx))
		}
		configJSON, _ := json.Marshal(req.Config)
		args = append(args, configJSON)
		argIdx++
	}

	query := fmt.Sprintf(`
		UPDATE user_widgets
		SET %s
		WHERE logto_sub = $1 AND widget_type = $2
		RETURNING id, logto_sub, widget_type, enabled, ticker_enabled, config, created_at, updated_at
	`, strings.Join(setClauses, ", "))

	write := widgetWrite{
		tier:         platform.TierFromRoles(platform.GetUserRoles(c)),
		enable:       req.Enabled != nil && *req.Enabled,
		localWidgets: req.LocalWidgets,
	}
	ch, err := saveWidget(userID, widgetType, req.Config, &write, query, args...)
	if err != nil {
		var limit *TierLimitError
		if errors.As(err, &limit) {
			return c.Status(fiber.StatusForbidden).JSON(tierLimitErrorResponse(limit))
		}
		var limited *ingestread.RSSWriteError
		if errors.As(err, &limited) {
			return rssWriteFailure(c, userID, limited)
		}
		errStr := err.Error()
		if strings.Contains(errStr, "no rows") {
			log.Printf("[Widgets] update 404 for %s: no %s row", userID, widgetType)
			return c.Status(fiber.StatusNotFound).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "Widget not found",
			})
		}
		log.Printf("[Widgets] Update error: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to update widget",
		})
	}

	// Rebuild SSE topic subscriptions on every replica holding a
	// connection for this user (Redis control message, ADR-0001)
	ctx := context.Background()
	events.NotifyTopicSubscriptionChange(userID)

	// Fire the "updated" lifecycle hook (in-process for local sources)
	callWidgetLifecycle(ctx, widgetType, "updated", userID, ch.Config, write.oldConfig, nil)

	// Invalidate dashboard cache so next poll gets fresh data
	platform.InvalidateDashboardCache(userID)
	// Enabled/visible toggles change the overview's by_type summary.
	platform.InvalidateOverviewCache(ctx, userID)

	return c.JSON(ch)
}

// DeleteWidget removes a widget by type for the authenticated user.
func DeleteWidget(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		log.Printf("[Widgets] delete rejected: no user on request for %q", c.Params("type"))
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Authentication required",
		})
	}

	widgetType := c.Params("type")

	// Fetch the widget config before deleting (needed for cleanup hooks)
	var configBytes []byte
	_ = platform.DBPool.QueryRow(context.Background(), `
		SELECT config FROM user_widgets WHERE logto_sub = $1 AND widget_type = $2
	`, userID, widgetType).Scan(&configBytes)

	tag, err := platform.DBPool.Exec(context.Background(), `
		DELETE FROM user_widgets WHERE logto_sub = $1 AND widget_type = $2
	`, userID, widgetType)
	if err != nil {
		log.Printf("[Widgets] Delete error: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to delete widget",
		})
	}

	if tag.RowsAffected() == 0 {
		log.Printf("[Widgets] delete 404 for %s: no %s row", userID, widgetType)
		return c.Status(fiber.StatusNotFound).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Widget not found",
		})
	}

	// Clean up Redis subscription sets
	ctx := context.Background()
	var config map[string]interface{}
	if len(configBytes) > 0 {
		json.Unmarshal(configBytes, &config)
	}
	if config == nil {
		config = map[string]interface{}{}
	}
	// Rebuild SSE topic subscriptions on every replica so active
	// connections stop receiving this widget's data (ADR-0001)
	events.NotifyTopicSubscriptionChange(userID)

	// Fire the "deleted" lifecycle hook (in-process for local sources)
	callWidgetLifecycle(ctx, widgetType, "deleted", userID, config, nil, nil)
	recordWidgetChange(ctx, userID, widgetType, "removed")

	// Invalidate dashboard cache so next poll gets fresh data
	platform.InvalidateDashboardCache(userID)
	// Total/enabled counts in the overview are now stale.
	platform.InvalidateOverviewCache(ctx, userID)

	return c.JSON(fiber.Map{"status": "ok", "message": "Channel removed"})
}

// PruneWidgetsForTier disables (never deletes) a user's newest enabled
// widgets until the count fits the tier's slot cap — the downgrade
// safety net of the widget/slot model. Oldest widgets survive
// (created_at ASC); rows stay in user_widgets so the user can
// re-enable them after re-upgrading. Intended to be called from the
// Stripe webhook whenever a subscription change demotes the user to a
// lower tier. Local utility widgets live client-side and are enforced
// by the desktop cap-gate, not here.
//
// Failures are logged and returned. A webhook ignores the error (its
// primary job, role assignment and the DB status update, must complete);
// the trial expiry pass returns it so the next pass retries.
func PruneWidgetsForTier(ctx context.Context, logtoSub, tier string) error {
	return PruneWidgetsForTierWith(ctx, platform.DBPool, logtoSub, tier)
}

// PruneWidgetsForTierWith is PruneWidgetsForTier on the caller's
// connection: a billing lock holder passes the connection holding the lock,
// so it never waits on a second pooled one.
func PruneWidgetsForTierWith(ctx context.Context, q platform.Querier, logtoSub, tier string) error {
	if MaxWidgetsForTier(tier) == nil {
		return nil // unlimited slots — nothing to prune
	}
	e, err := platform.UserEntitlementWith(ctx, q, logtoSub)
	if err != nil {
		return fmt.Errorf("read widget limit: %w", err)
	}
	widgets, err := platform.GetUserWidgetsWith(ctx, q, logtoSub) // ordered created_at ASC
	if err != nil {
		log.Printf("[Prune] Failed to list widgets for %s: %v", logtoSub, err)
		return fmt.Errorf("list widgets: %w", err)
	}
	_, pruned := partitionWidgetsForCap(widgets, e.FreeWidgetLimit)
	if len(pruned) == 0 {
		return nil
	}

	var firstErr error
	for _, ch := range pruned {
		_, err := q.Exec(ctx, `
			UPDATE user_widgets SET enabled = false, updated_at = now()
			WHERE logto_sub = $1 AND widget_type = $2
		`, logtoSub, ch.WidgetType)
		if err != nil {
			log.Printf("[Prune] Failed to disable %s/%s: %v", logtoSub, ch.WidgetType, err)
			if firstErr == nil {
				firstErr = fmt.Errorf("disable %s: %w", ch.WidgetType, err)
			}
			continue
		}
		log.Printf("[Prune] Disabled %s/%s: tier %s allows %d widget slots", logtoSub, ch.WidgetType, tier, e.FreeWidgetLimit)
	}

	// Rebuild SSE topics on every replica holding a connection for this
	// user (Redis control message, ADR-0001), then refresh cached views.
	events.NotifyTopicSubscriptionChange(logtoSub)
	platform.InvalidateDashboardCache(logtoSub)
	platform.InvalidateOverviewCache(ctx, logtoSub)
	return firstErr
}

// partitionWidgetsForCap splits a created_at-ascending widget list into
// the enabled widgets that fit the slot cap (oldest first) and the
// enabled overflow to disable. Disabled rows pass through untouched. A
// retired widget type (not in the catalog, SCROLLR-245) never counts
// against the cap and is left alone — it is not a slot to reclaim.
func partitionWidgetsForCap(widgets []platform.Widget, max int) (kept, pruned []platform.Widget) {
	for _, ch := range widgets {
		if !ch.Enabled || !platform.IsKnownWidgetType(ch.WidgetType) || platform.IsFreeSlotWidgetType(ch.WidgetType) {
			continue
		}
		if len(kept) < max {
			kept = append(kept, ch)
		} else {
			pruned = append(pruned, ch)
		}
	}
	return kept, pruned
}

type keepWidgetsResponse struct {
	platform.FoundingEntitlement
	Kept     []string `json:"kept"`
	Disabled []string `json:"disabled"`
}

var errMissingWidget = errors.New("One or more selected widgets are not on your account")

// KeepWidgets applies the entire selection or leaves all rows unchanged.
func KeepWidgets(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{Status: "unauthorized", Error: "Authentication required"})
	}
	var req struct {
		Keep []string `json:"keep"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: "Invalid request body"})
	}
	var keep []string
	seen := make(map[string]bool)
	for _, raw := range req.Keep {
		id := strings.TrimSpace(raw)
		if seen[id] {
			continue
		}
		seen[id] = true
		keep = append(keep, id)
	}
	if len(keep) == 0 || (len(keep) == 1 && keep[0] == "") {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: "Select at least 1 widget to keep active"})
	}

	for _, id := range keep {
		if !platform.IsKnownWidgetType(id) || platform.IsUtilityWidgetType(id) {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: "Select a valid server-side widget"})
		}
	}

	ctx, cancel := context.WithTimeout(c.UserContext(), 10*time.Second)
	defer cancel()
	tier := platform.TierFromRoles(platform.GetUserRoles(c))
	var result keepWidgetsResponse
	err := pgx.BeginFunc(ctx, platform.DBPool, func(tx pgx.Tx) error {
		var err error
		result, err = keepWidgets(ctx, tx, userID, tier, keep)
		return err
	})
	if err != nil {
		var limit *TierLimitError
		switch {
		case errors.As(err, &limit):
			return c.Status(fiber.StatusForbidden).JSON(tierLimitErrorResponse(limit))
		case errors.Is(err, errMissingWidget):
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: err.Error()})
		default:
			log.Printf("[Widgets] keep failed: %v", err)
			return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{Status: "error", Error: "Failed to update widgets"})
		}
	}
	if platform.Rdb != nil {
		events.NotifyTopicSubscriptionChange(userID)
		platform.InvalidateDashboardCache(userID)
		platform.InvalidateOverviewCache(c.UserContext(), userID)
	}
	return c.JSON(result)
}

func keepWidgets(ctx context.Context, tx pgx.Tx, userID, tier string, keep []string) (keepWidgetsResponse, error) {
	result := keepWidgetsResponse{Kept: keep, Disabled: []string{}}
	if err := lockWidgetSlots(ctx, tx, userID); err != nil {
		return result, err
	}
	e, err := platform.UserEntitlementWith(ctx, tx, userID)
	if err != nil {
		return result, err
	}
	result.FoundingEntitlement = e
	count := 0
	for _, id := range keep {
		if !platform.IsFreeSlotWidgetType(id) {
			count++
		}
	}
	if MaxWidgetsForTier(tier) != nil && count > e.FreeWidgetLimit {
		return result, &TierLimitError{Tier: tier, Field: "widgets", Limit: e.FreeWidgetLimit, Got: count}
	}

	// Every selected type is unique. A short update means at least one
	// selection was missing, so roll back before disabling anything else.
	tag, err := tx.Exec(ctx, `UPDATE user_widgets SET enabled = true, updated_at = now()
		WHERE logto_sub = $1 AND widget_type = ANY($2::text[])`, userID, keep)
	if err != nil {
		return result, err
	}
	if tag.RowsAffected() != int64(len(keep)) {
		return result, errMissingWidget
	}
	exempt := slices.Clone(keep)
	for _, def := range platform.Catalog() {
		if def.FreeSlot {
			exempt = append(exempt, def.ID)
		}
	}
	rows, err := tx.Query(ctx, `UPDATE user_widgets SET enabled = false, updated_at = now()
		WHERE logto_sub = $1 AND enabled = true AND widget_type <> ALL($2::text[]) RETURNING widget_type`, userID, exempt)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return result, err
		}
		result.Disabled = append(result.Disabled, id)
	}
	slices.Sort(result.Disabled)
	return result, rows.Err()
}
