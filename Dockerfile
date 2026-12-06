FROM oven/bun:1-alpine AS web
WORKDIR /app/web
COPY web/package.json web/bun.lock* ./
RUN bun install --frozen-lockfile || bun install
COPY web ./
RUN bun run build

FROM rust:1-bookworm AS backend
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=backend /app/target/release/maison-telemetry /usr/local/bin/maison-telemetry
COPY --from=web /app/dist /app/dist
ENV PORT=8789
ENV MAISON_DATA_DIR=/data
ENV MAISON_DIST_DIR=/app/dist
VOLUME ["/data"]
EXPOSE 8789
CMD ["/usr/local/bin/maison-telemetry"]
