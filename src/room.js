import { DurableObject } from "cloudflare:workers";

// A Room is a meeting point for devices.
//  - "local": every device behind the same public IP lands in the same room.
//  - "code":  a host opens a 4-digit room, guests join and the host approves them.
// The room only relays small JSON signalling messages (WebRTC offers, file offers...).
// Files never pass through here.

const MAX_PEERS = 8;
const HOST_GRACE_MS = 5 * 60_000; // keep a code alive this long after the host drops

const randId = () => [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
const clip = (s, n) => String(s ?? "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, n);
const DEVICES = new Set(["phone", "tablet", "desktop"]);

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- helpers ----------
  sockets() {
    return this.ctx.getWebSockets().map((ws) => ({ ws, att: ws.deserializeAttachment() || {} }));
  }
  approved() {
    return this.sockets().filter((s) => s.att.approved);
  }
  pub(att) {
    return { id: att.id, name: att.name, device: att.device };
  }
  send(ws, msg) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {}
  }
  refuse(code) {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.send(JSON.stringify({ t: "error", code }));
    server.close(4000, code);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- connect ----------
  async fetch(request) {
    const url = new URL(request.url);
    const kind = request.headers.get("x-room-kind");
    const att = {
      id: randId(),
      name: clip(url.searchParams.get("name"), 32) || "Device",
      device: DEVICES.has(url.searchParams.get("device")) ? url.searchParams.get("device") : "desktop",
      role: "peer",
      approved: true,
    };

    if (kind === "code") {
      const role = url.searchParams.get("role");
      const key = clip(url.searchParams.get("key"), 64);
      const storedKey = await this.ctx.storage.get("hostKey");

      if (role === "host") {
        if (storedKey && storedKey !== key) return this.refuse("taken");
        if (!storedKey) await this.ctx.storage.put("hostKey", key);
        // Reconnecting host replaces the stale socket.
        for (const s of this.sockets()) {
          if (s.att.role === "host") {
            try {
              s.ws.close(4001, "replaced");
            } catch {}
          }
        }
        await this.ctx.storage.deleteAlarm();
        att.role = "host";
      } else {
        if (!storedKey) return this.refuse("not_found");
        if (this.sockets().length >= MAX_PEERS) return this.refuse("full");
        att.role = "guest";
        // A guest the host already approved can reconnect (e.g. iOS suspended the app) with its token.
        const tokens = (await this.ctx.storage.get("tokens")) || [];
        if (key && tokens.includes(key)) {
          att.approved = true;
          att.token = key;
          for (const s of this.sockets()) {
            if (s.att.token === key) {
              try {
                s.ws.close(4001, "replaced");
              } catch {}
            }
          }
        } else {
          att.approved = false;
        }
      }
    } else if (this.sockets().length >= MAX_PEERS * 4) {
      return this.refuse("full");
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(att);

    if (att.approved) {
      this.hello(server, att);
      // Host (re)connecting: surface guests that are still waiting.
      if (att.role === "host") {
        for (const s of this.sockets()) {
          if (!s.att.approved) this.send(server, { t: "join-request", peer: this.pub(s.att) });
        }
      }
    } else {
      this.send(server, { t: "waiting", id: att.id });
      for (const s of this.sockets()) {
        if (s.att.role === "host") this.send(s.ws, { t: "join-request", peer: this.pub(att) });
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  hello(ws, att) {
    const peers = this.approved()
      .filter((s) => s.att.id !== att.id)
      .map((s) => this.pub(s.att));
    this.send(ws, { t: "hello", id: att.id, role: att.role, token: att.token, peers });
    for (const s of this.approved()) {
      if (s.att.id !== att.id) this.send(s.ws, { t: "peer-join", peer: this.pub(att) });
    }
  }

  // ---------- messages ----------
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 200_000) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment();
    if (!att) return;

    switch (msg.t) {
      case "msg": {
        if (!att.approved) return;
        const target = this.approved().find((s) => s.att.id === msg.to);
        if (target) this.send(target.ws, { t: "msg", from: att.id, data: msg.data });
        break;
      }
      case "rename": {
        att.name = clip(msg.name, 32) || att.name;
        ws.serializeAttachment(att);
        for (const s of this.approved()) if (s.att.id !== att.id) this.send(s.ws, { t: "peer-update", peer: this.pub(att) });
        break;
      }
      case "approve":
      case "deny": {
        if (att.role !== "host") return;
        const target = this.sockets().find((s) => s.att.id === msg.id && !s.att.approved);
        if (!target) return;
        if (msg.t === "approve") {
          const token = randId() + randId();
          const tokens = (await this.ctx.storage.get("tokens")) || [];
          await this.ctx.storage.put("tokens", [...tokens, token].slice(-32));
          target.att.token = token;
          target.att.approved = true;
          target.ws.serializeAttachment(target.att);
          this.hello(target.ws, target.att);
        } else {
          this.send(target.ws, { t: "denied" });
          target.ws.close(4003, "denied");
        }
        // Tell every host the request is settled.
        for (const s of this.sockets()) if (s.att.role === "host") this.send(s.ws, { t: "request-done", id: msg.id });
        break;
      }
    }
  }

  async webSocketClose(ws) {
    await this.onLeave(ws);
  }
  async webSocketError(ws) {
    await this.onLeave(ws);
  }

  async onLeave(ws) {
    const att = ws.deserializeAttachment();
    try {
      ws.close(1000);
    } catch {}
    if (!att) return;

    if (att.approved) {
      for (const s of this.approved()) {
        if (s.att.id !== att.id) this.send(s.ws, { t: "peer-leave", id: att.id });
      }
    } else {
      for (const s of this.sockets()) if (s.att.role === "host") this.send(s.ws, { t: "request-done", id: att.id });
    }

    if (att.role === "host") {
      // Is another host socket (reconnect) already there?
      const stillHost = this.sockets().some((s) => s.att.id !== att.id && s.att.role === "host");
      if (!stillHost) await this.ctx.storage.setAlarm(Date.now() + HOST_GRACE_MS);
    }
  }

  // Host has been gone for too long: dissolve the room and free the code.
  async alarm() {
    const hostBack = this.sockets().some((s) => s.att.role === "host");
    if (hostBack) return;
    for (const s of this.sockets()) {
      this.send(s.ws, { t: "error", code: "closed" });
      try {
        s.ws.close(4004, "closed");
      } catch {}
    }
    await this.ctx.storage.deleteAll();
  }
}
