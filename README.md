# Spruthub MCP Server

Control Sprut.hub through MCP using either local stdio or stateless Streamable HTTP. Both transports expose the same tools.

## Installation

Requires Node.js 22.7.5 or later. Install a specific release and invoke its bin directly:

```sh
npm install --global spruthub-mcp-server@1.4.0
spruthub-mcp-server
```

For a source checkout, use `npm ci` followed by `npm start`. Supply credentials through the service environment or a secret store.

## Sprut.hub connection

| Variable | Meaning |
| --- | --- |
| `SPRUTHUB_WS_URL` | WebSocket URL of the hub. |
| `SPRUTHUB_TOKEN` | Local WebSocket token. With this set, cloud email and password are unnecessary. |
| `SPRUTHUB_SERIAL` | Optional in token mode. If omitted, discovered using `hub.list`. |
| `SPRUTHUB_EMAIL`, `SPRUTHUB_PASSWORD` | Cloud login credentials. Cloud login requires both and `SPRUTHUB_SERIAL`. |
| `SPRUTHUB_ENABLE_ADMIN` | Set to `true` to expose every method in the client schema, including administrative methods. |

The default allowlist covers `hub.list`, `accessory.list`, `accessory.search`, `characteristic.update`, `scenario.list`, `scenario.get`, `room.list` and `room.get`.

## stdio

Leave `MCP_TRANSPORT` unset or set it to `stdio`. Configure the MCP host to run `spruthub-mcp-server` with the hub variables above. The process writes JSON-RPC to stdout and diagnostics to stderr. Closing the pipe, SIGINT or SIGTERM closes the hub connection.

## Streamable HTTP

Set `MCP_TRANSPORT=http` and point the MCP client to `/mcp`. Send `Authorization: Bearer <token>` on every MCP request. `GET /health` returns 204 while the process is listening.

| Variable | Meaning |
| --- | --- |
| `MCP_HTTP_TOKEN` | A separate random bearer token of at least 32 characters, using the bearer token alphabet. |
| `MCP_HTTP_HOST` | Listen address. Default `127.0.0.1`. |
| `MCP_HTTP_PORT` | Listen port. Default `3000`. |
| `MCP_HTTP_ALLOWED_HOSTS` | Comma-separated hostnames without ports, required for a non-loopback bind. Default allows loopback names and addresses. Include the hostname forwarded by the proxy. |
| `MCP_HTTP_ALLOWED_ORIGINS` | Comma-separated exact Origin values, including scheme and port if present. By default all supplied origins are rejected. Requests without Origin are allowed. |

Use a private listener behind a TLS reverse proxy for remote clients. The endpoint limits bodies to 64 KiB, allows 120 MCP requests per minute per process (including failed authentication), and serves up to 16 MCP requests concurrently. The service shares one hub connection. SIGINT and SIGTERM stop HTTP and close that connection.

## Tools

- `spruthub_list_methods` lists enabled methods. It accepts an optional `category`.
- `spruthub_get_method_schema` shows the schema for an enabled `methodName`.
- `spruthub_call_method` takes `methodName` and optional `parameters`. Consult the method schema first. Hub rejections, validation failures and connection errors return MCP tool errors.

## Development

Run `npm ci`, `npm run lint` and `npm test -- --runInBand`. Integration tests launch the process with both transports and use a local WebSocket peer in place of a physical hub.
