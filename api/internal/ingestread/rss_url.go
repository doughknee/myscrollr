package ingestread

import (
	"encoding/json"
	"fmt"
	"net/netip"
	"net/url"
	"strings"
)

var blockedFeedNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("224.0.0.0/3"),
	netip.MustParsePrefix("168.63.129.16/32"), netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

// isNumericOrHexIPLabel reports whether a hostname label looks like a decimal,
// octal, or hexadecimal IPv4 component (e.g. "0x7f", "0177", "1").
func isNumericOrHexIPLabel(label string) bool {
	if label == "" {
		return false
	}
	if strings.HasPrefix(label, "0x") {
		if len(label) == 2 {
			return false
		}
		for i := 2; i < len(label); i++ {
			c := label[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return false
			}
		}
		return true
	}
	for i := 0; i < len(label); i++ {
		if label[i] < '0' || label[i] > '9' {
			return false
		}
	}
	return true
}

func isObfuscatedIPv4Host(host string) bool {
	parts := strings.Split(host, ".")
	if len(parts) == 0 || len(parts) > 4 {
		return false
	}
	for _, p := range parts {
		if !isNumericOrHexIPLabel(p) {
			return false
		}
	}
	return true
}

func validateFeedURL(raw string) error {
	if len(raw) > 4096 {
		return fmt.Errorf("RSS feed URL is too long")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Opaque != "" {
		return fmt.Errorf("RSS feeds require a public HTTP(S) URL without credentials")
	}
	if port := u.Port(); port != "" && port != "80" && port != "443" {
		return fmt.Errorf("RSS feeds must use default HTTP(S) ports (80 or 443)")
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" || ip.Is4In6() || (ip.Is6() && !netip.MustParsePrefix("2000::/3").Contains(ip)) {
			return fmt.Errorf("RSS feed destination must be public")
		}
		for _, network := range blockedFeedNetworks {
			if network.Contains(ip) {
				return fmt.Errorf("RSS feed destination must be public")
			}
		}
		return nil
	}
	if !strings.Contains(host, ".") || !strings.ContainsAny(host, "abcdefghijklmnopqrstuvwxyz") || isObfuscatedIPv4Host(host) {
		return fmt.Errorf("RSS feed destination must be a public hostname")
	}
	for _, suffix := range []string{"localhost", "local", "localdomain", "lan", "home.arpa", "internal", "svc", "cluster.local", "corp"} {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return fmt.Errorf("RSS feed destination must be public")
		}
	}
	return nil
}

// ValidateRSSConfig rejects unsafe input before storage. The fetcher additionally
// checks resolved socket addresses and redirects at connection time (DNS can change).
func ValidateRSSConfig(config map[string]interface{}) error {
	encoded, err := json.Marshal(config)
	if err != nil {
		return fmt.Errorf("Invalid RSS feed configuration")
	}
	var parsed struct {
		Feeds []struct {
			URL  string `json:"url"`
			Name string `json:"name"`
		} `json:"feeds"`
	}
	if err := json.Unmarshal(encoded, &parsed); err != nil {
		return fmt.Errorf("Invalid RSS feed configuration")
	}
	if len(parsed.Feeds) > MaxCustomFeeds {
		return fmt.Errorf("A widget can contain up to %d feeds", MaxCustomFeeds)
	}
	for _, feed := range parsed.Feeds {
		if len(feed.Name) > 512 {
			return fmt.Errorf("RSS feed name is too long")
		}
		if err := validateFeedURL(feed.URL); err != nil {
			return err
		}
	}
	return nil
}
