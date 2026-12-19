// AGENT_UNIT: frontend-embed
package frontend

import "embed"

// DistFS embeds the built frontend/dist directory (or the tracked .gitkeep
// placeholder before Vite runs) so guided-review serves the SPA as a single binary.
//
//go:embed all:dist
var DistFS embed.FS
