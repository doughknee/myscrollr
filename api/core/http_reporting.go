package core

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/getsentry/sentry-go"
	sentryfiber "github.com/getsentry/sentry-go/fiber"
	"github.com/gofiber/fiber/v2"
)

func reportHTTPFailures(c *fiber.Ctx) (err error) {
	hub := sentryfiber.GetHubFromContext(c)
	if hub == nil {
		hub = sentry.CurrentHub().Clone()
	}
	// sentryfiber copies the raw URL, headers and body into the request
	// scope. Remove them for both errors and sampled transactions.
	hub.Scope().SetRequest(nil)
	hub.Scope().SetRequestBody(nil)
	span := sentryfiber.GetSpanFromContext(c)
	if span != nil {
		span.Name = "unmatched"
		span.SetDynamicSamplingContext(sentry.DynamicSamplingContext{})
	}

	defer func() {
		// Recover inside sentryfiber so it never reports the raw panic value
		// as a second event. Fiber has no default panic recovery middleware.
		panicked := recover() != nil
		if panicked {
			err = fiber.ErrInternalServerError
		}
		method := strings.Clone(c.Method()) // Fiber reuses request buffers.
		route := "unmatched"
		// With no matched handler Fiber can synthesize a route from the URL.
		if r := c.Route(); r != nil && len(r.Handlers) > 0 && r.Path != "" {
			route = r.Path
		}
		if span != nil {
			span.Name, span.Source = method+" "+route, sentry.SourceRoute
		}
		status := c.Response().StatusCode()
		var fe *fiber.Error
		unhandled := err != nil && !errors.As(err, &fe)
		if fe != nil {
			status = fe.Code
		} else if unhandled && status < 400 {
			status = fiber.StatusInternalServerError
		}
		if err != nil {
			// sentryfiber finishes the transaction before Fiber runs its
			// default ErrorHandler. Don't let returned errors look like 200s.
			c.Status(status)
		}
		if status < 500 && !unhandled {
			return
		}

		code := strconv.Itoa(status)
		event := sentry.NewEvent()
		event.Level = sentry.LevelError
		event.Message = fmt.Sprintf("HTTP %d %s %s", status, method, route)
		event.Tags["http.method"] = method
		event.Tags["http.route"] = route
		event.Tags["http.status_code"] = code
		event.Fingerprint = []string{"http-5xx", method, route, code}
		if panicked {
			event.Exception = []sentry.Exception{{Type: "panic", Value: event.Message, Stacktrace: sentry.NewStacktrace()}}
		} else if err != nil {
			event.Tags["error.type"] = fmt.Sprintf("%T", err)
		}
		hub.CaptureEvent(event)
	}()
	return c.Next()
}
