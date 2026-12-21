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

// AGENT_UNIT: Per-user token-bucket rate limiter for hosted POST /api/review/ask.
package server

import (
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// qaRateLimitNow is the limiter clock; tests replace it to advance time without sleeping.
var qaRateLimitNow = time.Now

// qaBucketSweepAt bounds the bucket map: past this size, fully refilled buckets are dropped.
const qaBucketSweepAt = 4096

var (
	qaRateMu sync.Mutex
	// qaBuckets holds each user's theoretical arrival time (GCRA form of a token bucket).
	qaBuckets = map[string]time.Time{}
)

// takeQAToken spends one token from login's bucket of perMin tokens refilling at perMin per
// minute. When the bucket is empty it returns false and the wait until the next token.
func takeQAToken(login string, perMin int) (bool, time.Duration) {
	if perMin <= 0 {
		perMin = defaultQARateLimitPerMin
	}
	interval := time.Minute / time.Duration(perMin)
	burst := interval * time.Duration(perMin-1)
	key := strings.ToLower(strings.TrimSpace(login))
	now := qaRateLimitNow()

	qaRateMu.Lock()
	defer qaRateMu.Unlock()
	tat, ok := qaBuckets[key]
	if !ok && len(qaBuckets) >= qaBucketSweepAt {
		for k, v := range qaBuckets {
			if !v.After(now) {
				delete(qaBuckets, k)
			}
		}
	}
	if !ok || tat.Before(now) {
		tat = now
	}
	if wait := tat.Sub(now) - burst; wait > 0 {
		return false, wait
	}
	qaBuckets[key] = tat.Add(interval)
	return true, 0
}

// allowQARequest applies the per-user limit and writes 429 with Retry-After when exceeded.
func allowQARequest(w http.ResponseWriter, login string) bool {
	ok, wait := takeQAToken(login, GetOAuthConfig().QARateLimitPerMin)
	if ok {
		return true
	}
	secs := int((wait + time.Second - 1) / time.Second)
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	writeQAError(w, http.StatusTooManyRequests, "ask rate limit exceeded; retry later")
	return false
}
