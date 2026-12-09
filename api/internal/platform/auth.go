package platform

import (
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/MicahParks/keyfunc/v2"
	"github.com/getsentry/sentry-go"
	sentryfiber "github.com/getsentry/sentry-go/fiber"
	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
)

var (
	jwks                       *keyfunc.JWKS
	ErrAccountBlocked          = errors.New("account access disabled")
	ErrAccountCheckUnavailable = errors.New("account verification temporarily unavailable")
	// Wired by core to avoid an accounts -> platform import cycle. Fail closed before setup.
	CheckAccountAccess = func(string) error { return ErrAccountCheckUnavailable }
)

// InitAuth initialises the JWKS keyfunc for JWT validation.
//
// LOGTO_JWKS_URL is required outside development. Failing fast matters in a
// deploy: warn-and-continue meant authenticated routes silently 401'd with
// "JWKS not initialized", which reads to an operator like a broken user
// rather than a broken deploy.
//
// Development is the documented exception. There is no local Logto, so
// `make setup` lets you leave the tenant blank and docs/LOCAL_SETUP.md
// promises the stack still boots and serves public data — you just can't
// sign in. Fataling here broke that promise and blocked local dev outright.
func InitAuth() {
	jwksURL := os.Getenv("LOGTO_JWKS_URL")
	if jwksURL == "" {
		// Deliberately not envOr's "default to development": an unset
		// ENVIRONMENT in a deploy must fail closed, not silently drop auth.
		if os.Getenv("ENVIRONMENT") == "development" {
			log.Print("[Auth] LOGTO_JWKS_URL unset; sign-in disabled, public data still served")
			return
		}
		log.Fatal("[Auth] LOGTO_JWKS_URL is required")
	}
	if os.Getenv("ENVIRONMENT") != "development" {
		if strings.TrimSpace(os.Getenv("LOGTO_URL")) == "" {
			log.Fatal("[Auth] LOGTO_URL is required")
		}
		if strings.TrimSpace(os.Getenv("API_URL")) == "" {
			log.Fatal("[Auth] API_URL is required")
		}
	}

	log.Printf("[Auth] Initializing with JWKS: %s", jwksURL)
	var err error
	jwks, err = keyfunc.Get(jwksURL, keyfunc.Options{
		RefreshErrorHandler: func(err error) {
			log.Printf("[Auth] JWKS refresh error: %s", err.Error())
		},
		RefreshInterval:   JWKSRefreshInterval,
		RefreshRateLimit:  JWKSRefreshRateLimit,
		RefreshTimeout:    JWKSRefreshTimeout,
		RefreshUnknownKID: true,
	})
	if err != nil {
		log.Fatalf("[Auth] Failed to create JWKS from %s: %s", jwksURL, err.Error())
	}
	log.Printf("[Auth] Initialized Logto JWKS from %s", jwksURL)
}

// ValidateToken validates a JWT token string and returns the subject (user ID)
// and the full claims map.
func ValidateToken(tokenString string) (sub string, claims jwt.MapClaims, err error) {
	if jwks == nil {
		return "", nil, fmt.Errorf("JWKS not initialized")
	}

	expectedIssuer := strings.TrimSpace(os.Getenv("LOGTO_URL"))
	expectedAudience := strings.TrimSpace(os.Getenv("API_URL"))
	if expectedIssuer == "" || expectedAudience == "" {
		return "", nil, fmt.Errorf("auth issuer/audience not configured")
	}

	token, err := jwt.Parse(
		tokenString,
		jwks.Keyfunc,
		jwt.WithValidMethods([]string{"ES256", "ES384", "ES512", "RS256", "RS384", "RS512"}),
		jwt.WithIssuer(expectedIssuer),
		jwt.WithAudience(expectedAudience),
		jwt.WithExpirationRequired(),
	)
	if err != nil {
		return "", nil, fmt.Errorf("JWT parse failed: %w", err)
	}

	if !token.Valid {
		return "", nil, fmt.Errorf("token is not valid")
	}

	mapClaims, ok := token.Claims.(jwt.MapClaims)
	if !ok {
		return "", nil, fmt.Errorf("invalid token claims")
	}

	sub, ok = mapClaims["sub"].(string)
	if !ok || strings.TrimSpace(sub) == "" {
		return "", nil, fmt.Errorf("token missing 'sub' claim")
	}

	if err := CheckAccountAccess(sub); err != nil {
		return "", nil, err
	}

	return sub, mapClaims, nil
}

// ErrUnauthenticated signals that ValidateAuth rejected the request and has
// ALREADY written the 401 response. Callers must stop processing and return
// nil so the written response stands — returning this error instead sends
// Fiber's default error shape (still fails closed, but with the wrong body).
var ErrUnauthenticated = errors.New("unauthenticated")

// ValidateAuth extracts and validates the JWT from the request, setting
// user_id and user_roles in c.Locals. It does NOT call c.Next(), making it
// safe to use inline (e.g. from the dynamic proxy) without advancing
// Fiber's handler chain.
//
// Returns nil ONLY when authentication succeeded. On failure it writes the
// 401 response and returns ErrUnauthenticated. (It previously returned the
// result of c.JSON — nil on a successful write — so `err != nil` callers
// treated a rendered 401 as auth success and kept going: the dynamic proxy
// forwarded unauthenticated requests to channels, whose upstream response
// then overwrote the 401. That fail-open made every Auth:true channel route
// effectively public.)
func ValidateAuth(c *fiber.Ctx) error {
	tokenString := ""
	authHeader := c.Get("Authorization")

	if authHeader != "" {
		parts := strings.Split(authHeader, " ")
		if len(parts) == 2 && strings.ToLower(parts[0]) == "bearer" {
			tokenString = parts[1]
		}
	}

	if tokenString == "" {
		_ = c.Status(fiber.StatusUnauthorized).JSON(ErrorResponse{
			Status: "unauthorized",
			Error:  "Missing authentication",
		})
		return ErrUnauthenticated
	}

	sub, claims, err := ValidateToken(tokenString)
	if err != nil {
		if errors.Is(err, ErrAccountBlocked) {
			_ = c.Status(fiber.StatusForbidden).JSON(ErrorResponse{Status: "forbidden", Error: "Account access is suspended or unavailable."})
			return ErrUnauthenticated
		}
		if errors.Is(err, ErrAccountCheckUnavailable) {
			c.Set("Retry-After", "5")
			_ = c.Status(fiber.StatusServiceUnavailable).JSON(ErrorResponse{Status: "unavailable", Error: "Account verification temporarily unavailable. Please retry."})
			return ErrUnauthenticated
		}
		log.Printf("[Auth Error] %v", err)
		_ = c.Status(fiber.StatusUnauthorized).JSON(ErrorResponse{
			Status: "unauthorized",
			Error:  "Invalid or expired token",
		})
		return ErrUnauthenticated
	}

	c.Locals("user_id", sub)
	if expires, err := claims.GetExpirationTime(); err == nil && expires != nil {
		c.Locals("auth_expires_at", expires.Time)
	}

	// Attach an anonymous user ID to the Sentry hub for this request.
	// The hash is irreversible (SHA-256 of sub + SENTRY_USER_SALT, first
	// 8 bytes). NEVER attach the raw Logto sub, email, or username.
	if hub := sentryfiber.GetHubFromContext(c); hub != nil {
		if hashed := HashUserSub(sub); hashed != "" {
			hub.Scope().SetUser(sentry.User{ID: hashed})
		}
	}

	// Extract roles injected by Logto Custom JWT (e.g. ["uplink"])
	var roles []string
	if rawRoles, ok := claims["roles"]; ok {
		if roleSlice, ok := rawRoles.([]interface{}); ok {
			for _, r := range roleSlice {
				if s, ok := r.(string); ok {
					roles = append(roles, s)
				}
			}
		}
	}
	c.Locals("user_roles", roles)

	// Extract email from JWT claims (Logto includes it when "email" scope is requested)
	if email, ok := claims["email"].(string); ok {
		c.Locals("user_email", email)
	}

	// Extract name + username (custom claims wired via Logto Custom JWT).
	// The overview endpoint surfaces these to the client; a missing claim
	// must coerce to empty string so callers can rely on .(string) reads.
	if name, ok := claims["name"].(string); ok {
		c.Locals("user_name", name)
	} else {
		c.Locals("user_name", "")
	}
	if username, ok := claims["username"].(string); ok {
		c.Locals("user_username", username)
	} else {
		c.Locals("user_username", "")
	}

	return nil
}

// AuthExpiresAt is copied before an SSE writer outlives the request context.
func AuthExpiresAt(c *fiber.Ctx) time.Time {
	expires, _ := c.Locals("auth_expires_at").(time.Time)
	return expires
}

// LogtoAuth is the Fiber middleware that validates the Logto JWT and advances
// to the next handler. For inline auth checks (e.g. from the dynamic proxy),
// use ValidateAuth instead.
func LogtoAuth(c *fiber.Ctx) error {
	if err := ValidateAuth(c); err != nil {
		// ValidateAuth already wrote the 401 — do NOT advance the chain
		// (protected handlers must never execute unauthenticated), and
		// return nil so the written response stands.
		return nil
	}
	return c.Next()
}
