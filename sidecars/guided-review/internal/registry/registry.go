// Package registry provides thread-safe init() auto-discovery for routes and providers.
package registry

import (
	"net/http"
	"slices"
	"strings"
	"sync"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

var (
	mu        sync.RWMutex
	providers = map[string]model.ReviewProvider{}
	routes    = map[string]model.RouteRegistrar{}
)

// RegisterProvider registers a ReviewProvider ("local", "github", etc.).
func RegisterProvider(p model.ReviewProvider) {
	mu.Lock()
	defer mu.Unlock()
	providers[strings.ToLower(p.Name())] = p
}

// ProviderByName looks up a registered ReviewProvider by name.
func ProviderByName(name string) (model.ReviewProvider, bool) {
	mu.RLock()
	defer mu.RUnlock()
	p, ok := providers[strings.ToLower(name)]
	return p, ok
}

// Providers returns sorted names of all registered ReviewProviders.
func Providers() []string {
	mu.RLock()
	defer mu.RUnlock()
	keys := make([]string, 0, len(providers))
	for k := range providers {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// RegisterRoute registers a named HTTP route registrar invoked during server setup.
func RegisterRoute(name string, fn model.RouteRegistrar) {
	mu.Lock()
	defer mu.Unlock()
	routes[strings.ToLower(name)] = fn
}

// MountRoutes mounts all auto-registered routes onto mux in deterministic name order.
func MountRoutes(mux *http.ServeMux) {
	mu.RLock()
	keys := make([]string, 0, len(routes))
	for k := range routes {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	registrars := make([]model.RouteRegistrar, 0, len(keys))
	for _, k := range keys {
		registrars = append(registrars, routes[k])
	}
	mu.RUnlock()
	for _, fn := range registrars {
		fn(mux)
	}
}
