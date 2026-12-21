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

// AGENT_UNIT: AES-GCM session cookie encryption, CSRF state signing, and request session extraction.
package server

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const (
	sessionCookieName = "guided_review_session"
	stateCookieName   = "guided_review_oauth_state"
	stateCookieMaxAge = 600
	sessionMaxAge     = 86400 * 7
)

var errMissingSessionSecret = errors.New("session secret is required")

// SessionData holds the authenticated user's OAuth token and login name.
type SessionData struct {
	Token string   `json:"token"`
	Login string   `json:"login"`
	Orgs  []string `json:"orgs,omitempty"` // allowlisted orgs the user belonged to at login
}

func newSessionGCM(secret string) (cipher.AEAD, error) {
	if secret == "" {
		return nil, errMissingSessionSecret
	}
	key := sha256.Sum256([]byte(secret))
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func encryptSession(secret string, data SessionData) (string, error) {
	gcm, err := newSessionGCM(secret)
	if err != nil {
		return "", err
	}
	plaintext, err := json.Marshal(data)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, plaintext, nil)
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func decryptSession(secret, value string) (SessionData, bool) {
	gcm, err := newSessionGCM(secret)
	if value == "" || err != nil {
		return SessionData{}, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil || len(raw) < gcm.NonceSize()+gcm.Overhead() {
		return SessionData{}, false
	}
	n := gcm.NonceSize()
	plaintext, err := gcm.Open(nil, raw[:n], raw[n:], nil)
	if err != nil {
		return SessionData{}, false
	}
	var sess SessionData
	if err := json.Unmarshal(plaintext, &sess); err != nil || sess.Token == "" || sess.Login == "" {
		return SessionData{}, false
	}
	return sess, true
}

// ReadSessionFromRequest extracts and decrypts the authenticated session cookie from r.
func ReadSessionFromRequest(r *http.Request) (SessionData, bool) {
	if r == nil {
		return SessionData{}, false
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || cookie == nil || cookie.Value == "" {
		return SessionData{}, false
	}
	return decryptSession(GetOAuthConfig().SessionSecret, cookie.Value)
}

func generateOAuthState(secret, next string) (string, string, error) {
	if secret == "" {
		return "", "", errMissingSessionSecret
	}
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", "", err
	}
	state := base64.RawURLEncoding.EncodeToString(buf)
	payload := encodeOAuthStatePayload(state, next)
	return state, payload + "." + computeStateMAC(secret, payload), nil
}

func verifyOAuthState(secret, cookieVal, queryState string) (string, bool) {
	if secret == "" || cookieVal == "" || queryState == "" {
		return "", false
	}
	cookieState, encodedNext, payload, macStr, ok := splitSignedOAuthState(cookieVal)
	if !ok || !hmac.Equal([]byte(macStr), []byte(computeStateMAC(secret, payload))) {
		return "", false
	}
	if subtle.ConstantTimeCompare([]byte(cookieState), []byte(queryState)) != 1 {
		return "", false
	}
	return decodeOAuthNext(encodedNext)
}

func computeStateMAC(secret, state string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(state))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func isSecureRequest(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	first, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Proto"), ",")
	return strings.EqualFold(strings.TrimSpace(first), "https")
}

func setOAuthCookie(w http.ResponseWriter, name, value string, maxAge int, secure bool) {
	w.Header().Set("Cache-Control", "no-store")
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
	})
}
