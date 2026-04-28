# bbs-web

Browser BBS client with a Node.js Socket.IO-to-telnet proxy.

## Requirements

- Node.js 20 or newer
- npm 10 or newer
- Optional, only when ZMODEM file transfer is enabled:
  - `lrzsz`

## Install

```sh
npm ci
npm run build
```

## Run

```sh
BBS_ADDR=127.0.0.1 \
BBS_PORT=2323 \
WEB_HOST=0.0.0.0 \
WEB_PORT=8080 \
npm start
```

Open `http://<host>:8080`.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `BBS_ADDR` | `bbs.olddos.kr` | Target BBS host |
| `BBS_PORT` | `9000` | Target BBS telnet port |
| `WEB_HOST` | `0.0.0.0` | Web server bind address |
| `WEB_PORT` | `8080` | Web server port |
| `BBS_ENABLE_FILE_TRANSFER` | disabled | Set to `1` to enable ZMODEM upload/download |
| `BBS_FILE_CACHE_DIR` | `frontend/build/file-cache` | File transfer cache directory |
| `BBS_MAX_UPLOAD_BYTES` | `52428800` | Maximum upload size in bytes |

File transfer is disabled by default for live deployments. If enabled, install
`lrzsz` and keep the service behind trusted access controls. Upload filenames
are intentionally limited to printable ASCII names.

## Development

Terminal one:

```sh
BBS_ADDR=127.0.0.1 BBS_PORT=2323 WEB_HOST=127.0.0.1 WEB_PORT=8080 npm run dev:server
```

Terminal two:

```sh
npm run dev:frontend
```

The Vite dev server listens on `0.0.0.0:5173` and proxies `/socket.io` and
`/upload` to `http://127.0.0.1:8080`. Override the proxy with
`VITE_PROXY_TARGET=http://host:port`.

## Health Check

```sh
curl http://127.0.0.1:8080/healthz
```

## Raspberry Pi systemd Example

Copy `deploy/bbs-web.env.example` to `/etc/bbs-web.env`, adjust it for the
target BBS, then adapt `deploy/bbs-web.service.example` for your install path.
