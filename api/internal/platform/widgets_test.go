package platform

import (
	"slices"
	"testing"
	"time"
)

// The catalog is the single authority clients render from (VISION §4.2), so
// a malformed entry is a client-wide bug. Check the invariants the client
// relies on: unique ids, a renderer key for every data widget, none for
// utilities, and identity fields actually filled in.
func TestCatalogIsWellFormed(t *testing.T) {
	seen := map[string]bool{}
	for i, w := range Catalog() {
		if w.ID == "" || w.Name == "" || w.Description == "" || w.Color == "" || w.Category == "" {
			t.Errorf("catalog[%d] (%q): identity field empty: %+v", i, w.ID, w)
		}
		// Slots are the only price lever, so every widget is available on
		// every plan — but the field must still be populated, since clients
		// gate the Add button on it.
		if w.RequiredTier == "" {
			t.Errorf("catalog %q: RequiredTier empty", w.ID)
		}
		if seen[w.ID] {
			t.Errorf("catalog: duplicate id %q", w.ID)
		}
		seen[w.ID] = true

		if w.Order != i {
			t.Errorf("catalog[%d] (%q): Order = %d, want %d", i, w.ID, w.Order, i)
		}

		// Source is the whole data/utility distinction: a data widget has
		// one (it is the renderer key AND the CDC route), a utility does
		// not. This used to switch on a separate `kind` field and assert
		// the two agreed; with `kind` gone there is nothing to disagree.
		if w.Source != "" {
			if got := DataSourceForWidget(w.ID); got != w.Source {
				t.Errorf("catalog %q: DataSourceForWidget = %q, want %q", w.ID, got, w.Source)
			}
			if IsUtilityWidgetType(w.ID) {
				t.Errorf("catalog %q: has source %q but reports as a utility", w.ID, w.Source)
			}
		} else if !IsUtilityWidgetType(w.ID) {
			t.Errorf("catalog %q: has no source but does not report as a utility", w.ID)
		}

		if !IsKnownWidgetType(w.ID) {
			t.Errorf("catalog %q: not accepted by IsKnownWidgetType", w.ID)
		}

		// AddedAt drives the "new" tag: a missing or malformed date is a
		// widget that can never be new, or a client-side parse error.
		if _, err := time.Parse("2006-01-02", w.AddedAt); err != nil {
			t.Errorf("catalog %q: AddedAt %q is not a YYYY-MM-DD date", w.ID, w.AddedAt)
		}
	}
}

func TestDataSourceForWidget(t *testing.T) {
	cases := []struct {
		widget string
		want   string
	}{
		// Featured widgets.
		{"sports_nfl", "sports"},
		{"sports_mlb", "sports"},
		{"finance_stocks", "finance"},
		{"finance_crypto", "finance"},
		{"news_bbc", "rss"},
		{"news_hackernews", "rss"},
		{"rss_custom", "rss"},
		// Dynamic via source prefix (an id the catalog doesn't enumerate).
		{"sports_premier_league", "sports"},
		{"finance_forex", "finance"},
		// The pre-split coarse types are gone (VISION §7.10): the catalog is
		// the authority and it has no "finance"/"sports"/"news" entry, so
		// they resolve to nothing and CreateWidget rejects them.
		{"finance", ""},
		{"sports", ""},
		{"rss", ""},
		{"news", ""},
		// Utilities have no data source.
		{"clock", ""},
		{"weather", ""},
		// Unknown / bare prefix.
		{"sports_", ""},
		{"totally_unknown", ""},
		{"", ""},
	}
	for _, c := range cases {
		if got := DataSourceForWidget(c.widget); got != c.want {
			t.Errorf("DataSourceForWidget(%q) = %q, want %q", c.widget, got, c.want)
		}
	}
}

// Hidden takes a widget off the add grid and nothing else. This pins which
// entries carry the flag, and that each still resolves by id: a hidden widget
// that stopped resolving would strand the rows and settings of everyone who
// already has it.
func TestHiddenWidgetsStayInTheCatalog(t *testing.T) {
	var got []string
	for _, def := range Catalog() {
		if def.Hidden {
			got = append(got, def.ID)
		}
	}
	want := []string{"rss_custom", "timer", "uptime", "github"}
	if !slices.Equal(got, want) {
		t.Errorf("Hidden widgets = %v, want %v", got, want)
	}
	for _, id := range want {
		if def, ok := WidgetByID(id); !ok || def.Name == "" || !IsKnownWidgetType(id) {
			t.Errorf("hidden widget %q no longer resolves by id", id)
		}
	}
}

func TestIsKnownWidgetType(t *testing.T) {
	known := []string{
		"sports_nfl", "finance_stocks", "finance_crypto",
		"news_bbc", "rss_custom",
		"clock", "github",
		"sports_premier_league", // dynamic league, resolved by prefix
	}
	for _, w := range known {
		if !IsKnownWidgetType(w) {
			t.Errorf("IsKnownWidgetType(%q) = false, want true", w)
		}
	}

	// Pre-split coarse types are no longer valid widget ids.
	unknown := []string{"sports_", "", "garbage", "finance_", "finance", "sports", "news"}
	for _, w := range unknown {
		if IsKnownWidgetType(w) {
			t.Errorf("IsKnownWidgetType(%q) = true, want false", w)
		}
	}
}
