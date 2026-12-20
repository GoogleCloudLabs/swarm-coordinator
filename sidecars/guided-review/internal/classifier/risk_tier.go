// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// AGENT_UNIT: Focus Code risk tier classifier assigning files to must_read, skim, generated, tests, or styles.
package classifier

import (
	"fmt"

	"github.com/GoogleCloudLabs/swarm-coordinator/sidecars/guided-review/internal/model"
)

const largeDiffThreshold = 200

// ClassifyOptions configures risk signals for Focus Code file classification.
type ClassifyOptions struct {
	HotspotPaths    map[string]bool
	ProtectedWiring []string
	SharedContracts []string
	SensitivePaths  []string
}

// ClassifyFile assigns a Focus Code risk tier and plain-English reasons to entry.
func ClassifyFile(entry *model.FileEntry, opts ClassifyOptions) {
	if entry == nil {
		return
	}
	entry.Reasons = nil
	p := normalizePath(entry.Path)

	// Strict Focus Code rule: generated/lockfiles, tests/fixtures, and styles/assets
	// never promote into must_read regardless of hotspots, contracts, or diff size.
	if isGeneratedOrLockfile(p) {
		entry.Tier = model.TierGenerated
		return
	}
	if isTestPath(p) {
		entry.Tier = model.TierTests
		return
	}
	if isStyleOrAsset(p) {
		entry.Tier = model.TierStyles
		return
	}

	var reasons []string
	if isHotspotPath(p, entry.Path, opts.HotspotPaths) {
		reasons = append(reasons, "Adversarial or review hotspot (verified code bug fix or wave fix comment).")
	}
	if isBuiltInSensitivePath(p) {
		reasons = append(reasons, "Touches security, auth, secrets, schema, or CI/infrastructure path.")
	} else if matchAnyPattern(p, opts.SensitivePaths) {
		reasons = append(reasons, "Matches custom sensitive path policy.")
	}
	if matchAnyPattern(p, opts.ProtectedWiring) {
		reasons = append(reasons, "Modifies protected central wiring file.")
	}
	if matchAnyPattern(p, opts.SharedContracts) {
		reasons = append(reasons, "Changes shared contract or dependency manifest used across modules.")
	}
	if isSourceFile(p) {
		tokens := pathTokens(p)
		if hasToken(tokens, concurrencyTokens) {
			reasons = append(reasons, "Touches concurrency, locking, queue, or async coordination logic.")
		}
		if hasToken(tokens, stateTransitionTokens) {
			reasons = append(reasons, "Modifies state transition or state machine logic.")
		}
		changed := max(0, entry.Additions) + max(0, entry.Deletions)
		if changed >= largeDiffThreshold {
			reasons = append(reasons, fmt.Sprintf("Large core logic diff (%d changed lines).", changed))
		}
	}

	if len(reasons) > 0 {
		entry.Tier = model.TierMustRead
		entry.Reasons = reasons
		return
	}
	entry.Tier = model.TierSkim
}

// ClassifyFiles returns a classified copy of files preserving input order.
func ClassifyFiles(files []model.FileEntry, opts ClassifyOptions) []model.FileEntry {
	out := make([]model.FileEntry, len(files))
	copy(out, files)
	for i := range out {
		ClassifyFile(&out[i], opts)
	}
	return out
}

func isHotspotPath(normPath, rawPath string, hotspots map[string]bool) bool {
	if normPath == "" || len(hotspots) == 0 {
		return false
	}
	if hotspots[normPath] || hotspots[rawPath] {
		return true
	}
	for k, active := range hotspots {
		if active && normalizePath(k) == normPath {
			return true
		}
	}
	return false
}
