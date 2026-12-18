package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
	"github.com/jackc/pgx/v5"
)

const preferenceColumns = `logto_sub, feed_mode, feed_position, feed_behavior, feed_enabled,
    enabled_sites, disabled_sites, subscription_tier, default_widgets_applied, updated_at,
    plan_cohort, free_widget_limit`

func scanPreferences(row pgx.Row) (*platform.UserPreferences, error) {
	var prefs platform.UserPreferences
	var enabledSites, disabledSites []byte
	var updatedAt time.Time
	if err := row.Scan(
		&prefs.LogtoSub, &prefs.FeedMode, &prefs.FeedPosition, &prefs.FeedBehavior,
		&prefs.FeedEnabled, &enabledSites, &disabledSites, &prefs.SubscriptionTier,
		&prefs.DefaultWidgetsApplied, &updatedAt, &prefs.PlanCohort, &prefs.FreeWidgetLimit,
	); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(enabledSites, &prefs.EnabledSites); err != nil {
		prefs.EnabledSites = []string{}
	}
	if err := json.Unmarshal(disabledSites, &prefs.DisabledSites); err != nil {
		prefs.DisabledSites = []string{}
	}
	prefs.UpdatedAt = updatedAt.Format(time.RFC3339)

	return &prefs, nil
}

// GetOrCreatePreferences fetches preferences for a user, creating defaults if none exist.
// If roles are provided, the subscription_tier is synced from JWT roles → DB.
func GetOrCreatePreferences(logtoSub string, roles ...[]string) (*platform.UserPreferences, error) {
	ctx := context.Background()
	prefs, err := scanPreferences(platform.DBPool.QueryRow(ctx,
		`SELECT `+preferenceColumns+` FROM user_preferences WHERE logto_sub = $1`, logtoSub))
	if errors.Is(err, pgx.ErrNoRows) {
		prefs, err = scanPreferences(platform.DBPool.QueryRow(ctx,
			`INSERT INTO user_preferences (logto_sub, free_widget_limit)
			 VALUES ($1, $2)
			 ON CONFLICT (logto_sub) DO UPDATE SET logto_sub = EXCLUDED.logto_sub
			 RETURNING `+preferenceColumns, logtoSub, platform.StandardFreeWidgetLimit()))
	}
	if err != nil {
		return nil, err
	}

	// Sync subscription tier from JWT roles if provided
	if len(roles) > 0 && roles[0] != nil {
		expectedTier := platform.TierFromRoles(roles[0])
		if prefs.SubscriptionTier != expectedTier {
			_, syncErr := platform.DBPool.Exec(context.Background(),
				`UPDATE user_preferences SET subscription_tier = $1 WHERE logto_sub = $2`,
				expectedTier, logtoSub,
			)
			if syncErr != nil {
				log.Printf("[Preferences] Failed to sync tier for %s: %v", logtoSub, syncErr)
			} else {
				log.Printf("[Preferences] Synced tier for %s: %s → %s", logtoSub, prefs.SubscriptionTier, expectedTier)
				prefs.SubscriptionTier = expectedTier
			}
		}
	}

	return prefs, nil
}

// HandleGetPreferences returns the current user's preferences.
func HandleGetPreferences(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Missing user identity",
		})
	}

	prefs, err := GetOrCreatePreferences(userID, platform.GetUserRoles(c))
	if err != nil {
		log.Printf("[Preferences] Error fetching preferences for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to fetch preferences",
		})
	}

	return c.JSON(prefs)
}

// HandleUpdatePreferences performs a partial update of the user's preferences.
func HandleUpdatePreferences(c *fiber.Ctx) error {
	userID := platform.GetUserID(c)
	if userID == "" {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Missing user identity",
		})
	}

	var body map[string]interface{}
	if err := c.BodyParser(&body); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Invalid JSON body",
		})
	}

	for _, field := range []string{"plan_cohort", "free_widget_limit", "canonical_email"} {
		if _, present := body[field]; present {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{Status: "error", Error: field + " is read-only"})
		}
	}

	if v, ok := body["feed_mode"]; ok {
		s, isStr := v.(string)
		if !isStr || (s != "comfort" && s != "compact") {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "feed_mode must be 'comfort' or 'compact'",
			})
		}
	}
	if v, ok := body["feed_position"]; ok {
		s, isStr := v.(string)
		if !isStr || (s != "top" && s != "bottom") {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "feed_position must be 'top' or 'bottom'",
			})
		}
	}
	if v, ok := body["feed_behavior"]; ok {
		s, isStr := v.(string)
		if !isStr || (s != "overlay" && s != "push") {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "feed_behavior must be 'overlay' or 'push'",
			})
		}
	}
	if v, ok := body["feed_enabled"]; ok {
		if _, isBool := v.(bool); !isBool {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "feed_enabled must be a boolean",
			})
		}
	}
	if v, ok := body["enabled_sites"]; ok {
		if _, isArr := v.([]interface{}); !isArr {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "enabled_sites must be a string array",
			})
		}
	}
	if v, ok := body["disabled_sites"]; ok {
		if _, isArr := v.([]interface{}); !isArr {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "disabled_sites must be a string array",
			})
		}
	}
	if v, ok := body["default_widgets_applied"]; ok {
		if _, isBool := v.(bool); !isBool {
			return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
				Status: "error",
				Error:  "default_widgets_applied must be a boolean",
			})
		}
	}

	query := `
		INSERT INTO user_preferences (logto_sub, feed_mode, feed_position, feed_behavior, feed_enabled, enabled_sites, disabled_sites, default_widgets_applied, free_widget_limit, updated_at)
		VALUES ($1,
			COALESCE($2, 'comfort'),
			COALESCE($3, 'bottom'),
			COALESCE($4, 'overlay'),
			COALESCE($5, true),
			COALESCE($6, '[]'::jsonb),
			COALESCE($7, '[]'::jsonb),
			COALESCE($8, false),
			$9,
			now()
		)
		ON CONFLICT (logto_sub) DO UPDATE SET
			feed_mode               = COALESCE($2, user_preferences.feed_mode),
			feed_position           = COALESCE($3, user_preferences.feed_position),
			feed_behavior           = COALESCE($4, user_preferences.feed_behavior),
			feed_enabled            = COALESCE($5, user_preferences.feed_enabled),
			enabled_sites           = COALESCE($6, user_preferences.enabled_sites),
			disabled_sites          = COALESCE($7, user_preferences.disabled_sites),
			default_widgets_applied = COALESCE($8, user_preferences.default_widgets_applied),
			updated_at              = now()
		RETURNING ` + preferenceColumns

	var feedMode, feedPosition, feedBehavior *string
	var feedEnabled, defaultWidgetsApplied *bool
	var enabledSitesJSON, disabledSitesJSON []byte

	if v, ok := body["feed_mode"].(string); ok {
		feedMode = &v
	}
	if v, ok := body["feed_position"].(string); ok {
		feedPosition = &v
	}
	if v, ok := body["feed_behavior"].(string); ok {
		feedBehavior = &v
	}
	if v, ok := body["feed_enabled"].(bool); ok {
		feedEnabled = &v
	}
	if v, ok := body["enabled_sites"]; ok {
		b, _ := json.Marshal(v)
		enabledSitesJSON = b
	}
	if v, ok := body["disabled_sites"]; ok {
		b, _ := json.Marshal(v)
		disabledSitesJSON = b
	}
	if v, ok := body["default_widgets_applied"].(bool); ok {
		defaultWidgetsApplied = &v
	}

	prefs, err := scanPreferences(platform.DBPool.QueryRow(c.UserContext(), query,
		userID, feedMode, feedPosition, feedBehavior, feedEnabled,
		enabledSitesJSON, disabledSitesJSON, defaultWidgetsApplied, platform.StandardFreeWidgetLimit(),
	))
	if err != nil {
		log.Printf("[Preferences] Error updating preferences for %s: %v", userID, err)
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Failed to update preferences",
		})
	}

	// Invalidate dashboard cache so next poll gets fresh preferences
	platform.InvalidateDashboardCache(userID)

	return c.JSON(prefs)
}
