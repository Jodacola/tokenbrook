# Build context: repo root. Builds the Tokenbrook Vale server (pure Go, no CGO).
FROM golang:1.25-alpine AS build
WORKDIR /src
COPY server/go.mod server/go.sum ./server/
RUN cd server && go mod download
COPY server/ ./server/
RUN cd server && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/tokenbrook-server ./cmd/tokenbrook-server

FROM alpine:3.21
RUN addgroup -S tokenbrook && adduser -S -G tokenbrook tokenbrook \
    && mkdir -p /data && chown tokenbrook:tokenbrook /data
COPY --from=build /out/tokenbrook-server /usr/local/bin/
COPY web/ /app/web/
ENV PORT=8080 \
    STATIC=/app/web \
    DB_PATH=/data/tokenbrook.db \
    TTL_SECONDS=900
VOLUME /data
EXPOSE 8080
USER tokenbrook
ENTRYPOINT ["tokenbrook-server"]
