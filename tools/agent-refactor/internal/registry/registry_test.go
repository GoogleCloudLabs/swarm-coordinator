package registry_test

import (
	"testing"

	"github.com/GoogleCloudLabs/swarm-coordinator/tools/agent-refactor/internal/registry"
)

func TestRegistriesInitializeCleanly(t *testing.T) {
	if got := registry.Analyzers(); got == nil {
		t.Fatalf("expected non-nil analyzer list")
	}
	if got := registry.Emitters(); got == nil {
		t.Fatalf("expected non-nil emitter list")
	}
	if got := registry.Commands(); got == nil {
		t.Fatalf("expected non-nil command list")
	}
}
