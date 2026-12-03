import { Room } from "./room.js";
import { FileKeeper } from "./keeper.js";

export { Room, FileKeeper };

const PART_SIZE = 16 * 1024 * 1024; // 16 MiB per upload part (Worker body limit is 100 MB)

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const rand = (bytes = 16) => {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
};

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Devices on the same network share one public IP. IPv6 is reduced to its /64.
function networkKey(request) {
  const ip = request.headers.get("cf-connecting-ip") || "127.0.0.1";
  if (ip.includes(":")) return ip.split(":").slice(0, 4).join(":");
  return ip;
}

function safeName(name) {
  return String(name || "file").replace(/[\\/\0\r\n"]/g, "_").slice(0, 200) || "file";
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (pathname === "/ws") return await handleSocket(request, env, url);
      if (pathname === "/api/config") {
        return json({
          maxFileBytes: Number(env.MAX_FILE_MB || 2048) * 1024 * 1024,
          partSize: PART_SIZE,
          deleteDelaySec: Number(env.DELETE_DELAY_SEC || 90),
        });
      }
      if (pathname === "/api/files" && request.method === "POST") return await createUpload(request, env);

      const m = pathname.match(/^\/api\/files\/([a-f0-9]{32})(?:\/(parts\/(\d+)|complete|download))?$/);
      if (m) {
        const [, id, sub, partNo] = m;
        if (sub?.startsWith("parts") && request.method === "PUT") return await uploadPart(request, env, id, Number(partNo), url);
        if (sub === "complete" && request.method === "POST") return await completeUpload(request, env, id, url);
        if (sub === "download" && (request.method === "GET" || request.method === "HEAD")) return await download(request, env, id);
        if (!sub && request.method === "DELETE") return await removeNow(env, id);
      }
      return json({ error: "not_found" }, 404);
    } catch (err) {
      return json({ error: "server_error", message: String(err?.message || err) }, 500);
    }
  },
};

async function handleSocket(request, env, url) {
  if (request.headers.get("upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
  const mode = url.searchParams.get("mode");
  let roomName;
  if (mode === "local") {
    roomName = "local:" + (await sha256Hex(networkKey(request)));
  } else if (mode === "code") {
    const code = url.searchParams.get("code") || "";
    if (!/^\d{4}$/.test(code)) return new Response("Bad code", { status: 400 });
    roomName = "code:" + code;
  } else {
    return new Response("Bad mode", { status: 400 });
  }
  const stub = env.ROOM.get(env.ROOM.idFromName(roomName));
  const headers = new Headers(request.headers);
  headers.set("x-room-kind", mode);
  return stub.fetch(new Request(request, { headers }));
}

async function createUpload(request, env) {
  const body = await request.json().catch(() => ({}));
  const size = Number(body.size);
  const max = Number(env.MAX_FILE_MB || 2048) * 1024 * 1024;
  if (!Number.isFinite(size) || size <= 0) return json({ error: "bad_size" }, 400);
  if (size > max) return json({ error: "too_large", max }, 413);

  const id = rand(16);
  const upload = await env.FILES.createMultipartUpload(`f/${id}`, {
    httpMetadata: { contentType: String(body.type || "application/octet-stream") },
    customMetadata: { name: safeName(body.name), size: String(size) },
  });
  return json({ id, uploadId: upload.uploadId, partSize: PART_SIZE });
}

async function uploadPart(request, env, id, partNo, url) {
  const uploadId = url.searchParams.get("uploadId");
  if (!uploadId || !(partNo >= 1 && partNo <= 10000)) return json({ error: "bad_request" }, 400);
  const upload = env.FILES.resumeMultipartUpload(`f/${id}`, uploadId);
  const part = await upload.uploadPart(partNo, request.body);
  return json({ partNumber: part.partNumber, etag: part.etag });
}

async function completeUpload(request, env, id, url) {
  const uploadId = url.searchParams.get("uploadId");
  const { parts } = await request.json();
  if (!uploadId || !Array.isArray(parts) || !parts.length) return json({ error: "bad_request" }, 400);
  const upload = env.FILES.resumeMultipartUpload(`f/${id}`, uploadId);
  const obj = await upload.complete(parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
  // Start the "nobody picked it up" safety timer.
  const keeper = env.KEEPER.get(env.KEEPER.idFromName(id));
  await keeper.fetch("https://keeper/init", {
    method: "POST",
    body: JSON.stringify({ id, ttlMs: Number(env.UNRETRIEVED_TTL_MIN || 60) * 60_000 }),
  });
  return json({ id, size: obj.size });
}

async function download(request, env, id) {
  const key = `f/${id}`;
  const ranged = request.headers.has("range");
  const obj = await env.FILES.get(key, ranged ? { range: request.headers } : undefined);
  if (!obj) return json({ error: "gone" }, 410);

  const name = obj.customMetadata?.name || "file";
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "no-store");
  headers.set(
    "content-disposition",
    `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`
  );
  headers.set("access-control-expose-headers", "content-disposition, content-length");

  const keeper = env.KEEPER.get(env.KEEPER.idFromName(id));
  const total = obj.size;
  let status = 200;
  let sent = total;
  if (ranged && obj.range) {
    status = 206;
    const { offset = 0, length = total - offset } = obj.range;
    sent = length;
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${total}`);
  }
  headers.set("content-length", String(sent));
  if (request.method === "HEAD") return new Response(null, { status, headers });

  // Hold off deletion while the transfer is running (30 min guard).
  await keeper.fetch("https://keeper/start", { method: "POST" });

  const delay = Number(env.DELETE_DELAY_SEC || 90) * 1000;
  const reachesEnd = status === 200 || (obj.range.offset ?? 0) + sent >= total;
  const { readable, writable } = new TransformStream({
    flush() {
      // Fully streamed to the client -> schedule deletion after the delay.
      if (reachesEnd) return keeper.fetch("https://keeper/done", { method: "POST", body: JSON.stringify({ delayMs: delay }) });
    },
  });
  obj.body.pipeTo(writable).catch(() => {});
  return new Response(readable, { status, headers });
}

async function removeNow(env, id) {
  const keeper = env.KEEPER.get(env.KEEPER.idFromName(id));
  await keeper.fetch("https://keeper/done", { method: "POST", body: JSON.stringify({ delayMs: 0 }) });
  return json({ ok: true });
}
