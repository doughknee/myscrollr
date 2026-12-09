package events

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/ingestread"
	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/gofiber/fiber/v2"
)

const sequinWebhookTimeout = 10 * time.Second

// CDCRecord represents a single Change Data Capture record from Sequin.
type CDCRecord struct {
	Action   string                 `json:"action"`
	Record   map[string]interface{} `json:"record"`
	Changes  map[string]interface{} `json:"changes"`
	Metadata struct {
		TableSchema string `json:"table_schema"`
		TableName   string `json:"table_name"`
	} `json:"metadata"`
}

// HandleSequinWebhook processes incoming CDC events from Sequin.
func HandleSequinWebhook(c *fiber.Ctx) error {
	// Verify webhook secret (mandatory)
	secret := os.Getenv("SEQUIN_WEBHOOK_SECRET")
	if secret == "" {
		log.Println("[Sequin] SEQUIN_WEBHOOK_SECRET not set — rejecting request")
		return c.Status(fiber.StatusInternalServerError).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Webhook authentication not configured",
		})
	}
	if subtle.ConstantTimeCompare([]byte(c.Get("Authorization")), []byte("Bearer "+secret)) != 1 {
		return c.Status(fiber.StatusUnauthorized).JSON(platform.ErrorResponse{
			Status: "unauthorized",
			Error:  "Invalid webhook secret",
		})
	}

	records, err := parseCDCRecords(c.Body())
	if err != nil {
		log.Printf("[Sequin] Failed to parse CDC records: %v", err)
		return c.Status(fiber.StatusBadRequest).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Invalid CDC payload",
		})
	}

	// A failed publish answers 503 so Sequin redelivers the batch (a
	// swallowed failure used to lose the change for good, RB-7). Redelivery
	// is safe: a CDC record replaces the client's copy of the row, so a
	// repeat is a no-op. A record that can never be processed is logged and
	// skipped inside prepareCDCMessages, so it cannot loop.
	ctx, cancel := context.WithTimeout(context.Background(), sequinWebhookTimeout)
	defer cancel()

	msgs := prepareCDCMessages(ctx, records)
	if err := platform.PublishMessages(ctx, msgs); err != nil {
		log.Printf("[Sequin] Publish failed, asking Sequin to redeliver: %v", err)
		return c.Status(fiber.StatusServiceUnavailable).JSON(platform.ErrorResponse{
			Status: "error",
			Error:  "Event publish failed, retry",
		})
	}

	return c.JSON(fiber.Map{"status": "ok", "processed": len(records)})
}

func parseCDCRecords(body []byte) ([]CDCRecord, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("empty CDC payload")
	}

	// Single-pass envelope decode: handles both {"data": [...]} batches and
	// single CDCRecord objects without unmarshaling the body twice.
	var probe struct {
		Data []CDCRecord `json:"data"`
		CDCRecord
	}
	if err := json.Unmarshal(trimmed, &probe); err != nil {
		return nil, fmt.Errorf("unrecognized CDC payload format")
	}
	if len(probe.Data) > 0 {
		return probe.Data, nil
	}
	if probe.Metadata.TableName != "" {
		return []CDCRecord{probe.CDCRecord}, nil
	}
	return nil, fmt.Errorf("unrecognized CDC payload format")
}

type cdcEnvelope struct {
	Data [1]CDCRecord `json:"data"`
}

// prepareCDCMessages enriches and serializes every routable CDC record in the
// batch so HandleSequinWebhook can pipeline all Redis publishes in one round-trip.
func prepareCDCMessages(ctx context.Context, records []CDCRecord) []platform.PubMessage {
	msgs := make([]platform.PubMessage, 0, len(records))
	for _, rec := range records {
		table := rec.Metadata.TableName

		// Determine routing first so unroutable records skip enrichment and marshaling.
		topic := topicForRecord(table, rec.Record)
		if topic == "" {
			continue
		}

		// A games row is relayed as the desktop's whole picture of that game,
		// so it needs the standings the polled payload joins in (REL-235).
		if table == "games" {
			ingestread.AttachStandings(ctx, rec.Record)
		}

		payload, err := json.Marshal(cdcEnvelope{Data: [1]CDCRecord{rec}})
		if err != nil {
			log.Printf("[Sequin] Failed to marshal payload for table %s: %v", table, err)
			continue
		}
		msgs = append(msgs, platform.PubMessage{Channel: topic, Data: payload})
	}
	return msgs
}

// topicForRecord maps a CDC table + record to the correct topic channel.
// This replaces the HTTP call to channel APIs and the per-user PUBLISH loop.
func topicForRecord(table string, record map[string]interface{}) string {
	switch table {
	// Core-owned tables: route to specific user
	case "user_preferences", "user_widgets":
		sub, ok := record["logto_sub"].(string)
		if !ok || sub == "" {
			return ""
		}
		return platform.TopicPrefixCore + sub

	// Finance: route by symbol
	case "trades":
		symbol, ok := record["symbol"].(string)
		if !ok || symbol == "" {
			return ""
		}
		return platform.TopicPrefixFinance + symbol

	// Sports: route by league
	case "games":
		league, ok := record["league"].(string)
		if !ok || league == "" {
			return ""
		}
		return platform.TopicPrefixSports + league

	// RSS: route by feed URL (hashed)
	case "rss_items":
		feedURL, ok := record["feed_url"].(string)
		if !ok || feedURL == "" {
			return ""
		}
		return TopicForRSSFeed(feedURL)

	default:
		return ""
	}
}
