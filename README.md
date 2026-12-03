# IOShare

AirDrop-style file sharing that runs entirely in the browser. Send files between a desktop and an iPhone/iPad (installed as a PWA), or any other device with a modern browser.

- **Two ways to connect**
  - **Local network**: open IOShare on devices behind the same Wi‑Fi and they find each other automatically.
  - **Code & QR**: one device shows a 4-digit code (and a QR), the other types or scans it. The host approves every join request.
- **Files and text**: send any file, or a quick note, link or code, as text.
- **Direct first**: files go device-to-device over WebRTC (no size limit, nothing stored). If a direct link cannot be made, IOShare falls back to temporary cloud storage.
- **Auto-cleanup**: a cloud file is deleted ~90 seconds after it is downloaded (and after 60 minutes if nobody picks it up).
- **Free to host**: Cloudflare Workers + R2 + Durable Objects. No accounts, no database, no tracking.

Indonesian quick summary: kirim file antar perangkat seperti AirDrop, lewat jaringan lokal atau kode 4 digit / QR. Lihat bagian *Deploy* di bawah.

## How it works

```
 Device A ──┐                         ┌── Device B
            │  WebSocket (signalling) │
            └──────► Room (Durable Object) ◄──────┘
                      "local:<hash of public IP>"  or  "code:<4 digits>"

 1. A offers a file → B accepts
 2. A and B try a WebRTC data channel (STUN only)      → direct, unlimited size
 3. if that fails (or "always use cloud" is on):
      A uploads in 16 MiB parts → R2 bucket
      B downloads → FileKeeper (Durable Object) deletes it after the delay
```

| Piece | Where | Notes |
| --- | --- | --- |
| Static PWA | `public/` | Vanilla JS, no build step. |
| Signalling + pairing | `src/room.js` | Hibernating WebSocket Durable Object. Relays only small JSON messages. |
| Cloud relay | `src/index.js` | Multipart upload to R2, streaming download with Range support. |
| Delete timer | `src/keeper.js` | One Durable Object alarm per file. |

### Limits (all configurable in `wrangler.jsonc`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `MAX_FILE_MB` | 2048 | Largest file through the cloud relay. Direct transfers are unlimited. |
| `DELETE_DELAY_SEC` | 90 | Wait after a download finishes before deleting. |
| `UNRETRIEVED_TTL_MIN` | 60 | Safety net for files nobody downloads. |

R2's free tier includes 10 GB of storage and no egress fees, which is plenty because files only live for minutes.

## Deploy (free)

You need a Cloudflare account and Node.js 20+.

```bash
npm install
npx wrangler login
npx wrangler r2 bucket create ioshare-files
npm run deploy
```

Notes:

- Cloudflare asks for a payment method before enabling R2. Usage inside the free tier is not charged.
- Deploying gives you an `https://ioshare.<you>.workers.dev` URL. HTTPS is required for the QR scanner and for installing the PWA properly.
- **iPhone**: open the URL in Safari → Share → *Add to Home Screen*.

## Develop locally

```bash
npm install
npm run dev        # http://localhost:8787 (R2 and Durable Objects are simulated locally)
```

Open two tabs to try it. To test with a real phone on the same Wi‑Fi use `http://<your-pc-ip>:8787`; the camera and service worker need HTTPS, so use a tunnel (for example `cloudflared tunnel --url http://localhost:8787`) for those.

Regenerate icons after editing `public/icons/icon.svg`: `npm run icons`.

## Privacy and security notes

- Local discovery groups devices by their **public IP** (stored only as a truncated hash). Anyone behind the same IP can see your device name, for example on a campus network or mobile carrier NAT. Every incoming file still needs your explicit accept.
- 4-digit codes can be guessed, so a host must approve each guest. Only join requests you recognise should be allowed. Codes expire a few minutes after the host leaves.
- Cloud file links use 128-bit random ids and are removed shortly after the first complete download.
- Direct transfers are encrypted by WebRTC (DTLS). Cloud transfers use HTTPS but are not end-to-end encrypted.

## Known limitations

- iOS suspends PWAs in the background. Keep IOShare open on both devices while sending; it reconnects automatically when you return.
- iOS Safari holds received files in memory before saving, so very large direct transfers can fail on older phones. Files above 300 MB fetched through the cloud are handed to the browser's download manager instead.
- Only STUN is configured (no TURN). On strict networks a direct link may fail and IOShare uses the cloud fallback.
- If one device uses IPv6 and the other IPv4 to reach the internet, they may not see each other in *Local network* mode. Use *Code & QR* instead.

## License

MIT
