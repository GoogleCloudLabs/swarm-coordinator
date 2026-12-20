package registry_test

import (
	"net/http"
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/registry"
)

func TestRegistryInitializesCleanly(t *testing.T) {
	if got := registry.Providers(); got == nil {
		t.Fatalf("expected non-nil provider list")
	}
	mux := http.NewServeMux()
	registry.MountRoutes(mux)
}
