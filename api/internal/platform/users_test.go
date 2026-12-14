package platform

import (
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v2"
)

func TestTierFromRoles(t *testing.T) {
	for _, tc := range []struct {
		roles []string
		want  string
	}{
		{[]string{"uplink_ultimate", "super_user"}, "super_user"},
		{[]string{"super_user", "uplink_ultimate"}, "super_user"},
		{[]string{"uplink_ultimate", "uplink_pro", "uplink"}, "uplink_ultimate"},
		{[]string{"uplink", "uplink_pro", "uplink_ultimate"}, "uplink_ultimate"},
		{[]string{"uplink_pro", "uplink"}, "uplink_pro"},
		{[]string{"unknown", "uplink"}, "uplink"},
		{[]string{"unknown"}, "free"},
		{nil, "free"},
	} {
		if got := TierFromRoles(tc.roles); got != tc.want {
			t.Errorf("TierFromRoles(%q) = %q, want %q", tc.roles, got, tc.want)
		}
	}
}

// SCROLLR-459 / UW-7: no name resolves to a profile, real or invented, and the
// answer is the same for all of them.
func TestProfileByUsernameIsNotFoundForEveryName(t *testing.T) {
	app := fiber.New()
	app.Get("/users/:username", GetProfileByUsername)
	for _, name := range []string{"zzz_does_not_exist_12345", "me", "admin"} {
		resp, err := app.Test(httptest.NewRequest("GET", "/users/"+name, nil))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 404 {
			t.Fatalf("/users/%s: status %d, want 404", name, resp.StatusCode)
		}
	}
}
