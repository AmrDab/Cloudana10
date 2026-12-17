# Caddy with one DNS provider module, for ACME DNS-01 (the *.cloudana.run wildcard needs it; every other name uses it
# too, so a standby gets its certificates before DNS points at it). The module comes from compose (.env
# CADDY_DNS_MODULE); deploy/selfhost/README.md lists the tested ones:
#   github.com/caddy-dns/desec     (CADDY_DNS_PROVIDER=desec)
#   github.com/caddy-dns/hetzner   (CADDY_DNS_PROVIDER=hetzner)
ARG CADDY_VERSION=2.10
FROM caddy:${CADDY_VERSION}-builder AS builder
ARG CADDY_DNS_MODULE=github.com/caddy-dns/desec
RUN xcaddy build --with ${CADDY_DNS_MODULE}

FROM caddy:${CADDY_VERSION}
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
