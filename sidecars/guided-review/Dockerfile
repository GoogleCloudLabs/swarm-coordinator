# Stage 1: Build the React + Vite frontend bundle
FROM node:20-alpine AS frontend-builder
WORKDIR /src/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# Stage 2: Compile the pure-stdlib static Go backend binary
FROM golang:1.23-alpine AS backend-builder
WORKDIR /src
COPY go.mod ./
COPY cmd/ ./cmd/
COPY internal/ ./internal/
COPY frontend/embed.go ./frontend/embed.go
COPY --from=frontend-builder /src/frontend/dist ./frontend/dist
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /guided-review ./cmd/guided-review

# Stage 3: Minimal non-root runtime image for Cloud Run
FROM alpine:3.21 AS runtime
RUN apk add --no-cache ca-certificates git \
    && addgroup -S app \
    && adduser -S -G app app
WORKDIR /app
COPY --from=backend-builder --chown=app:app /guided-review /app/guided-review
COPY --from=frontend-builder --chown=app:app /src/frontend/dist /app/frontend/dist
USER app
ENV PORT=8080
EXPOSE 8080
CMD ["/bin/sh", "-c", "exec /app/guided-review -addr :${PORT:-8080}"]
