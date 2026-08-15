# Bridge Server Security Configuration

The public edge accepts Bridge agents only on the raw path `/ws/bridge` with a WebSocket upgrade. It removes the internal administration and mint-principal headers before forwarding any client request.

Token creation uses a credential shared only by the Next.js process and the Bridge hub. Configure the same `LUMEN_BRIDGE_ADMIN_TOKEN` value for both services. The value must contain at least 32 bytes. If it is absent, the hub returns `503` for token creation; if a shorter value is configured, the hub refuses to start.

The Next.js route derives the mint principal from the client address and supplies both reserved headers to the localhost hub. Direct callers of the hub must provide the administration header and a stable principal header themselves. Neither header belongs in browser code or public proxy configuration.

The hub applies these limits:

| Variable | Default | Effect |
| --- | ---: | --- |
| `LUMEN_BRIDGE_TOKEN_MINT_MAX` | `10` | Creates allowed per principal and window |
| `LUMEN_BRIDGE_TOKEN_MINT_WINDOW_MS` | `3600000` | Rate-limit window in milliseconds |
| `LUMEN_BRIDGE_TOKEN_REGISTRY_MAX` | `1000` | Maximum persisted token entries |

All token-list responses contain redacted metadata. A successful token-create response returns the new plaintext token once so the Bridge agent can be configured.

Run the self-contained security suite with `npm test` from the `bridge-server` directory. Set `CADDY_BIN` to a Caddy executable to include the live ingress matcher and header-stripping checks.
