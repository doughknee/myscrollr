package events

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/brandon-relentnet/myscrollr/api/internal/platform"
	"github.com/brandon-relentnet/myscrollr/api/internal/testsupport"
)

// The entitlement event goes out on the user's core topic, in the CDC
// envelope the desktop already parses, and the hub delivers it to that
// user's open streams (v1.9.0 live upgrade).
func TestPublishEntitlementChanged_ReachesUsersStream(t *testing.T) {
	_, cleanup := testsupport.MiniRedis(t)
	defer cleanup()
	h := swapHub(t)

	ctx := context.Background()
	sub := platform.Rdb.Subscribe(ctx, platform.TopicPrefixCore+"user-ent")
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatalf("establish subscription: %v", err)
	}

	PublishEntitlementChanged("user-ent")

	var msg string
	select {
	case m := <-sub.Channel():
		msg = m.Payload
	case <-time.After(2 * time.Second):
		t.Fatal("no entitlement message within 2s")
	}

	var env struct {
		Data []struct {
			Metadata struct {
				TableName string `json:"table_name"`
			} `json:"metadata"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(msg), &env); err != nil {
		t.Fatalf("payload is not JSON: %v", err)
	}
	if len(env.Data) != 1 || env.Data[0].Metadata.TableName != "entitlement" {
		t.Fatalf("payload = %s, want one record of table entitlement", msg)
	}

	// The listener routes the core topic to the user's dispatch queue.
	h.handleTopicMessage(platform.TopicPrefixCore+"user-ent", []byte(msg))
	select {
	case job := <-h.dispatchCh:
		if job.userID != "user-ent" || string(job.payload) != msg {
			t.Errorf("dispatch = %+v, want user-ent with the entitlement payload", job)
		}
	default:
		t.Fatal("entitlement message was not queued for the user")
	}
}

func TestPublishEntitlementChanged_NoRedisIsNoop(t *testing.T) {
	prev := platform.Rdb
	platform.Rdb = nil
	defer func() { platform.Rdb = prev }()
	PublishEntitlementChanged("user-ent") // must not panic
	PublishEntitlementChanged("")
}
