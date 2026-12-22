Runtime Specifications

- Node.js: 24 or newer (the bot runs its TypeScript source directly; the call worker runs on the same Node)
- Python 3: only for the call worker's patch script
- Bun: installs the call worker dependencies (the worker itself runs on Node)
- ffmpeg: required in PATH
- yt-dlp: required in PATH (youtube-dlp also supported)

Bot dependency installation

- `npm ci` (with npm `ignore-scripts=true`, also `npm rebuild @matrix-org/matrix-sdk-crypto-nodejs --ignore-scripts=false`)
- `@vector-im/matrix-bot-sdk` 0.12.0, `@matrix-org/matrix-sdk-crypto-nodejs` 0.7.0 (exact versions in `package-lock.json`)

Node worker dependency installation

- `bun install --cwd call_worker --frozen-lockfile`
