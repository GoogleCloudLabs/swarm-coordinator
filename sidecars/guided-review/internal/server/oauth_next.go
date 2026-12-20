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

// AGENT_UNIT: oauth-next | Safe same-origin OAuth return-path sanitization and signed state payload helpers.
package server

import (
	"encoding/base64"
	"net/http"
	"net/url"
	"path"
	"strings"
	"unicode"
)

const (
	defaultOAuthNext = "/"
	maxOAuthNextLen  = 2048
)

// SanitizeOAuthNext validates raw as a safe same-origin relative path (with optional query/hash).
// Any unsafe, external, malformed, control-char, or /auth/ target defaults safely to "/".
func SanitizeOAuthNext(raw string) string {
	if raw == "" || len(raw) > maxOAuthNextLen {
		return defaultOAuthNext
	}
	if !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") {
		return defaultOAuthNext
	}
	if strings.ContainsRune(raw, '\\') || hasControlRune(raw) {
		return defaultOAuthNext
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "" || parsed.Host != "" || parsed.Opaque != "" || parsed.User != nil {
		return defaultOAuthNext
	}
	if !strings.HasPrefix(parsed.Path, "/") || strings.HasPrefix(parsed.Path, "//") {
		return defaultOAuthNext
	}
	if strings.ContainsRune(parsed.Path, '\\') || hasControlRune(parsed.Path) || hasControlRune(parsed.Fragment) {
		return defaultOAuthNext
	}
	if isAuthPath(parsed.Path) || isAuthPath(path.Clean(parsed.Path)) {
		return defaultOAuthNext
	}
	out := parsed.String()
	if !strings.HasPrefix(out, "/") || strings.HasPrefix(out, "//") {
		return defaultOAuthNext
	}
	return out
}

func hasControlRune(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func isAuthPath(p string) bool {
	lower := strings.ToLower(p)
	return lower == "/auth" || strings.HasPrefix(lower, "/auth/")
}

func encodeOAuthStatePayload(state, next string) string {
	safeNext := SanitizeOAuthNext(next)
	encodedNext := base64.RawURLEncoding.EncodeToString([]byte(safeNext))
	return state + "." + encodedNext
}

func splitSignedOAuthState(cookieVal string) (state, encodedNext, payload, mac string, ok bool) {
	idx := strings.LastIndexByte(cookieVal, '.')
	if idx <= 0 || idx == len(cookieVal)-1 {
		return "", "", "", "", false
	}
	payload, mac = cookieVal[:idx], cookieVal[idx+1:]
	state, encodedNext, ok = strings.Cut(payload, ".")
	if !ok || state == "" || encodedNext == "" || strings.ContainsRune(encodedNext, '.') {
		return "", "", "", "", false
	}
	return state, encodedNext, payload, mac, true
}

func decodeOAuthNext(encoded string) (string, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return "", false
	}
	return SanitizeOAuthNext(string(raw)), true
}

func verifyCallbackState(secret string, r *http.Request) (string, bool) {
	stateCookie, err := r.Cookie(stateCookieName)
	if err != nil {
		return "", false
	}
	return verifyOAuthState(secret, stateCookie.Value, r.URL.Query().Get("state"))
}
