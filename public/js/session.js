import { Emitter, randHex, fmtBytes, isTouch } from "./util.js";

// ---- shared transfer store -------------------------------------------------
export const bus = new Emitter();
export const transfers = new Map();
export const config = { maxFileBytes: 2048 * 1024 * 1024, deleteDelaySec: 90 };
export const settings = { forceCloud: false };

export function mkTransfer(o) {
  const t = { progress: 0, state: "waiting", via: null, createdAt: Date.now(), ...o };
  transfers.set(t.tid, t);
  bus.emit("transfer", t);
  return t;
}
export function upd(t, patch) {
  Object.assign(t, patch);
  bus.emit("transfer", t);
}
export function removeTransfer(tid) {
  transfers.delete(tid);
  bus.emit("transfer-removed", tid);
}

// ---- constants -------------------------------------------------------------
const ICE = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];
const CHUNK = 64 * 1024;
const READ = 1024 * 1024;
const HIGH = 4 * 1024 * 1024;
const LOW = 1024 * 1024;
const DIRECT_DL_BYTES = 300 * 1024 * 1024; // above this, iOS streams via the browser instead of a Blob
const P2P_TIMEOUT = 8000;
const MAX_TEXT = 20000;

const isId = (s) => typeof s === "string" && /^[a-f0-9]{32}$/.test(s);
const isBid = (s) => typeof s === "string" && /^[a-f0-9]{12}$/.test(s);

// ---- http helpers ----------------------------------------------------------
async function jfetch(url, opt = {}) {
  const r = await fetch(url, { headers: { "content-type": "application/json" }, ...opt });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j.error === "too_large" ? `Maksimal ${fmtBytes(j.max)} per file lewat cloud` : j.message || j.error || `HTTP ${r.status}`;
    throw new Error(msg);
  }
  return j;
}

function putPart(url, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url);
    x.upload.onprogress = (e) => onProgress(e.loaded);
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) {
        try {
          resolve(JSON.parse(x.responseText));
        } catch (e) {
          reject(e);
        }
      } else reject(new Error(`Upload gagal (${x.status})`));
    };
    x.onerror = () => reject(new Error("Koneksi terputus saat upload"));
    x.send(blob);
  });
}

async function putPartRetry(url, blob, onProgress) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      return await putPart(url, blob, onProgress);
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw last;
}

async function fetchBlob(url, type, onProgress) {
  const r = await fetch(url);
  if (r.status === 410) throw new Error("File sudah dihapus dari server");
  if (!r.ok) throw new Error(`Unduh gagal (${r.status})`);
  const total = Number(r.headers.get("content-length")) || 0;
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (total) onProgress(got / total);
  }
  return new Blob(chunks, { type });
}

export function directDownload(url, name = "") {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
}

export async function saveBlob(blob, name) {
  const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
  if (isTouch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if (e.name === "AbortError") return;
    }
  }
  const url = URL.createObjectURL(blob);
  directDownload(url, name);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---- session ---------------------------------------------------------------
export class Session extends Emitter {
  constructor(mode, identity) {
    super();
    this.mode = mode; // "local" | "code"
    this.identity = identity; // { name, device }
    this.peers = new Map();
    this.state = "idle"; // idle | connecting | waiting | online | error
    this.params = {};
    this.wantOpen = false;
    this.fatal = null;
    this.retry = 0;
    this.lastRx = 0;
    this.pending = new Map(); // bid -> resolver for accept/decline (sender)
    this.inb = new Map(); // bid -> incoming batch
    this.conns = new Map(); // bid -> RTCPeerConnection bundle
    this.acks = new Map(); // tid -> resolver (sender, P2P)
  }

  setState(s) {
    this.state = s;
    this.emit("state", s);
  }

  // ----- socket lifecycle -----
  connect(params = {}) {
    this.params = { ...params };
    this.wantOpen = true;
    this.fatal = null;
    this.retry = 0;
    this.open();
  }

  close() {
    this.wantOpen = false;
    this.fatal = null;
    clearTimeout(this.rt);
    clearInterval(this.pingIv);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000);
    } catch {}
    this.peers.clear();
    for (const bid of [...this.conns.keys()]) this.closeConn(bid);
    this.setState("idle");
    this.emit("peers");
  }

  open() {
    clearTimeout(this.rt);
    const qs = new URLSearchParams({ mode: this.mode, name: this.identity.name, device: this.identity.device, ...this.params });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?${qs}`);
    this.ws = ws;
    if (this.state !== "online" && this.state !== "waiting") this.setState("connecting");

    ws.onopen = () => {
      this.retry = 0;
      this.lastRx = Date.now();
      clearInterval(this.pingIv);
      this.pingIv = setInterval(() => ws.readyState === 1 && ws.send("ping"), 25_000);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.lastRx = Date.now();
      if (e.data === "pong") return;
      try {
        this.onMsg(JSON.parse(e.data));
      } catch (err) {
        console.error(err);
      }
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pingIv);
      this.peers.clear();
      this.emit("peers");
      if (e.code === 4001) this.fatal = "replaced";
      if (this.fatal || !this.wantOpen) {
        if (this.fatal && this.state !== "error") {
          this.setState("error");
          this.emit("error", this.fatal);
        }
        return;
      }
      this.setState("connecting");
      this.rt = setTimeout(() => this.open(), Math.min(500 * 2 ** this.retry++, 8000));
    };
  }

  // Called when the app returns to the foreground: iOS silently kills sockets.
  probe() {
    if (!this.wantOpen || this.fatal) return;
    if (!this.ws || this.ws.readyState > 1) return this.open();
    const ws = this.ws;
    const t0 = Date.now();
    try {
      ws.send("ping");
    } catch {}
    setTimeout(() => {
      if (this.ws === ws && this.lastRx < t0) {
        this.ws = null;
        try {
          ws.close();
        } catch {}
        this.peers.clear();
        this.emit("peers");
        this.open();
      }
    }, 2500);
  }

  onMsg(m) {
    switch (m.t) {
      case "hello":
        this.id = m.id;
        this.role = m.role;
        if (m.token) this.params.key = m.token;
        this.peers = new Map(m.peers.map((p) => [p.id, p]));
        this.setState("online");
        this.emit("peers");
        break;
      case "waiting":
        this.setState("waiting");
        break;
      case "denied":
        this.fatal = "denied";
        this.setState("error");
        this.emit("error", "denied");
        break;
      case "error":
        this.fatal = m.code;
        this.setState("error");
        this.emit("error", m.code);
        break;
      case "peer-join":
      case "peer-update":
        this.peers.set(m.peer.id, m.peer);
        this.emit("peers");
        break;
      case "peer-leave":
        this.peers.delete(m.id);
        this.onPeerGone(m.id);
        this.emit("peers");
        break;
      case "join-request":
        this.emit("join-request", m.peer);
        break;
      case "request-done":
        this.emit("request-done", m.id);
        break;
      case "msg":
        this.onData(m.from, m.data);
        break;
    }
  }

  send(obj) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj));
  }
  signal(to, data) {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify({ t: "msg", to, data }));
    return true;
  }
  approve(id) {
    this.send({ t: "approve", id });
  }
  deny(id) {
    this.send({ t: "deny", id });
  }
  rename(name) {
    this.send({ t: "rename", name });
  }

  onPeerGone(id) {
    for (const t of transfers.values()) {
      if (t.peerId !== id || t.session !== this) continue;
      if (["waiting", "offered"].includes(t.state) || (t.state === "transferring" && t.via === "p2p")) {
        upd(t, { state: "failed", error: "Perangkat terputus" });
      }
    }
    for (const [bid, p] of this.pending) if (p.peerId === id) p.resolve({ ok: false, gone: true });
  }

  // ----- incoming protocol -----
  onData(from, d) {
    if (!d || typeof d !== "object") return;
    switch (d.k) {
      case "offer":
        return this.onOffer(from, d);
      case "accept":
      case "decline": {
        const p = this.pending.get(d.bid);
        if (p && p.peerId === from) p.resolve({ ok: d.k === "accept", cloud: !!d.cloud });
        return;
      }
      case "text": {
        const peer = this.peers.get(from);
        if (!peer || typeof d.text !== "string" || !d.text.trim()) return;
        mkTransfer({ tid: "t-" + randHex(6), kind: "text", dir: "in", session: this, peerId: from, peerName: peer.name, name: "Teks", text: d.text.slice(0, MAX_TEXT), size: 0, state: "received" });
        return;
      }
      case "rtc":
        return this.onRtc(from, d);
      case "relay":
        return this.onRelay(from, d);
      case "got": {
        const t = transfers.get(d.tid);
        if (t && t.dir === "out" && t.peerId === from && t.state === "sent") upd(t, { state: "done", progress: 1 });
        return;
      }
    }
  }

  onOffer(from, d) {
    const peer = this.peers.get(from);
    if (!peer || !isBid(d.bid) || !Array.isArray(d.files) || !d.files.length || this.inb.has(d.bid)) return;
    const ts = d.files.slice(0, 50).map((f, i) =>
      mkTransfer({
        tid: `${d.bid}-${i}`,
        bid: d.bid,
        dir: "in",
        session: this,
        peerId: from,
        peerName: peer.name,
        name: String(f.name || `file-${i}`).slice(0, 200),
        size: Number(f.size) || 0,
        type: String(f.type || "application/octet-stream"),
        state: "offered",
      })
    );
    this.inb.set(d.bid, { bid: d.bid, peerId: from, tids: ts.map((t) => t.tid), accepted: false });
    this.emit("offer", { bid: d.bid, peer, transfers: ts });
  }

  accept(bid) {
    const b = this.inb.get(bid);
    if (!b) return;
    b.accepted = true;
    b.tids.forEach((tid) => upd(transfers.get(tid), { state: "waiting" }));
    this.signal(b.peerId, { k: "accept", bid, cloud: settings.forceCloud });
  }

  decline(bid) {
    const b = this.inb.get(bid);
    if (!b) return;
    this.signal(b.peerId, { k: "decline", bid });
    b.tids.forEach((tid) => removeTransfer(tid));
    this.inb.delete(bid);
  }

  // ----- sending -----
  sendText(peerId, text) {
    const peer = this.peers.get(peerId);
    text = String(text).slice(0, MAX_TEXT);
    if (!peer || !text.trim()) return false;
    if (!this.signal(peerId, { k: "text", text })) return false;
    mkTransfer({ tid: "t-" + randHex(6), kind: "text", dir: "out", session: this, peerId, peerName: peer.name, name: "Teks", text, size: 0, state: "done" });
    return true;
  }
  async sendFiles(peerId, fileList) {
    const files = [...fileList].filter((f) => f.size > 0);
    const peer = this.peers.get(peerId);
    if (!peer || !files.length) return;
    const bid = randHex(6);
    const ts = files.map((f, i) =>
      mkTransfer({
        tid: `${bid}-${i}`,
        bid,
        dir: "out",
        session: this,
        peerId,
        peerName: peer.name,
        file: f,
        name: f.name || `file-${i}`,
        size: f.size,
        type: f.type || "application/octet-stream",
        state: "waiting",
      })
    );

    const answer = new Promise((resolve) => {
      this.pending.set(bid, { peerId, resolve });
      setTimeout(() => resolve({ ok: false, timeout: true }), 120_000);
    });
    this.signal(peerId, { k: "offer", bid, files: ts.map((t) => ({ name: t.name, size: t.size, type: t.type })) });
    const r = await answer;
    this.pending.delete(bid);
    if (!r.ok) {
      const msg = r.timeout ? "Tidak ada respons" : r.gone ? "Perangkat terputus" : "Ditolak penerima";
      ts.forEach((t) => upd(t, { state: r.gone || r.timeout ? "failed" : "declined", error: msg }));
      return;
    }

    let ch = null;
    if (!(settings.forceCloud || r.cloud)) ch = await this.openChannel(peerId, bid).catch(() => null);

    for (const t of ts) {
      if (t.state === "failed") continue;
      try {
        let done = false;
        if (ch && ch.readyState === "open") {
          try {
            await this.sendP2P(ch, t);
            done = true;
          } catch {
            ch = null; // fall back to the cloud relay for this and the next files
          }
        }
        if (!done) await this.sendRelay(peerId, t);
      } catch (e) {
        upd(t, { state: "failed", error: e.message || "Gagal mengirim" });
      }
    }
    setTimeout(() => this.closeConn(bid), 3000);
  }

  // --- WebRTC (direct, no storage) ---
  openChannel(peerId, bid) {
    return new Promise((resolve, reject) => {
      const pc = new RTCPeerConnection({ iceServers: ICE });
      const dc = pc.createDataChannel("f", { ordered: true });
      dc.binaryType = "arraybuffer";
      dc.bufferedAmountLowThreshold = LOW;
      const c = { pc, dc, peerId, q: Promise.resolve() };
      this.conns.set(bid, c);
      const timer = setTimeout(() => reject(new Error("p2p timeout")), P2P_TIMEOUT);
      dc.onopen = () => {
        clearTimeout(timer);
        resolve(dc);
      };
      dc.onmessage = (e) => {
        if (typeof e.data !== "string") return;
        try {
          const m = JSON.parse(e.data);
          if (m.type === "ack") this.acks.get(m.tid)?.();
        } catch {}
      };
      pc.onicecandidate = (e) => e.candidate && this.signal(peerId, { k: "rtc", bid, ice: e.candidate });
      pc.onconnectionstatechange = () => pc.connectionState === "failed" && reject(new Error("p2p failed"));
      pc.createOffer()
        .then((o) => pc.setLocalDescription(o))
        .then(() => this.signal(peerId, { k: "rtc", bid, desc: pc.localDescription }))
        .catch(reject);
    }).catch((e) => {
      this.closeConn(bid);
      throw e;
    });
  }

  onRtc(from, d) {
    if (!isBid(d.bid)) return;
    let c = this.conns.get(d.bid);
    if (!c) {
      // Receiving side: only for batches we accepted.
      const b = this.inb.get(d.bid);
      if (!b || b.peerId !== from || !b.accepted || !d.desc) return;
      const pc = new RTCPeerConnection({ iceServers: ICE });
      c = { pc, peerId: from, q: Promise.resolve() };
      this.conns.set(d.bid, c);
      pc.onicecandidate = (e) => e.candidate && this.signal(from, { k: "rtc", bid: d.bid, ice: e.candidate });
      pc.ondatachannel = (e) => {
        c.dc = e.channel;
        c.dc.binaryType = "arraybuffer";
        this.bindReceiver(c.dc, b);
      };
    }
    if (c.peerId !== from) return;
    c.q = c.q
      .then(async () => {
        if (d.desc) {
          await c.pc.setRemoteDescription(d.desc);
          if (d.desc.type === "offer") {
            const a = await c.pc.createAnswer();
            await c.pc.setLocalDescription(a);
            this.signal(from, { k: "rtc", bid: d.bid, desc: c.pc.localDescription });
          }
        } else if (d.ice) {
          await c.pc.addIceCandidate(d.ice).catch(() => {});
        }
      })
      .catch(() => {});
  }

  closeConn(bid) {
    const c = this.conns.get(bid);
    if (!c) return;
    this.conns.delete(bid);
    try {
      c.dc?.close();
      c.pc.close();
    } catch {}
  }

  async sendP2P(ch, t) {
    upd(t, { via: "p2p", state: "transferring", progress: 0 });
    const ack = new Promise((res) => this.acks.set(t.tid, res));
    ch.send(JSON.stringify({ type: "start", tid: t.tid, size: t.size }));
    let sent = 0;
    for (let off = 0; off < t.size; off += READ) {
      const buf = await t.file.slice(off, off + READ).arrayBuffer();
      for (let o = 0; o < buf.byteLength; o += CHUNK) {
        while (ch.bufferedAmount > HIGH) {
          if (ch.readyState !== "open") throw new Error("Koneksi terputus");
          await new Promise((res) => {
            const to = setTimeout(res, 200);
            ch.onbufferedamountlow = () => {
              clearTimeout(to);
              res();
            };
          });
        }
        if (ch.readyState !== "open") throw new Error("Koneksi terputus");
        ch.send(new Uint8Array(buf, o, Math.min(CHUNK, buf.byteLength - o)));
        sent += Math.min(CHUNK, buf.byteLength - o);
      }
      t.progress = sent / t.size;
      bus.emit("transfer", t);
    }
    ch.send(JSON.stringify({ type: "end", tid: t.tid }));
    const ok = await Promise.race([ack.then(() => true), new Promise((r) => setTimeout(() => r(false), 60_000))]);
    this.acks.delete(t.tid);
    if (!ok) throw new Error("Tidak ada konfirmasi dari penerima");
    upd(t, { state: "done", progress: 1 });
  }

  bindReceiver(dc, b) {
    let cur = null;
    dc.onmessage = (e) => {
      if (typeof e.data === "string") {
        let m;
        try {
          m = JSON.parse(e.data);
        } catch {
          return;
        }
        const t = transfers.get(m.tid);
        if (!t || !b.tids.includes(m.tid)) return;
        if (m.type === "start") {
          cur = { t, chunks: [], got: 0 };
          upd(t, { via: "p2p", state: "transferring", progress: 0 });
        } else if (m.type === "end" && cur?.t === t) {
          const blob = new Blob(cur.chunks, { type: t.type });
          cur = null;
          dc.send(JSON.stringify({ type: "ack", tid: t.tid }));
          this.onReceived(t, blob);
        }
      } else if (cur) {
        cur.chunks.push(e.data);
        cur.got += e.data.byteLength;
        cur.t.progress = cur.t.size ? Math.min(1, cur.got / cur.t.size) : 0;
        bus.emit("transfer", cur.t);
      }
    };
    dc.onclose = () => {
      if (cur && cur.t.state === "transferring") {
        // The sender may continue through the cloud relay; keep the card but reset it.
        upd(cur.t, { state: "waiting", progress: 0 });
        cur = null;
      }
      setTimeout(() => this.closeConn(b.bid), 1000);
    };
  }

  onReceived(t, blob) {
    upd(t, { blob, progress: 1, state: "received" });
    if (!isTouch) {
      saveBlob(blob, t.name);
      upd(t, { state: "done" });
    }
  }

  // --- Cloud relay (temporary storage) ---
  async sendRelay(peerId, t) {
    upd(t, { via: "cloud", state: "uploading", progress: 0, error: null });
    if (t.size > config.maxFileBytes) throw new Error(`Maksimal ${fmtBytes(config.maxFileBytes)} per file lewat cloud`);
    const r = await jfetch("/api/files", { method: "POST", body: JSON.stringify({ name: t.name, size: t.size, type: t.type }) });
    const q = `uploadId=${encodeURIComponent(r.uploadId)}`;
    const n = Math.ceil(t.size / r.partSize);
    const parts = [];
    for (let i = 0; i < n; i++) {
      const blob = t.file.slice(i * r.partSize, (i + 1) * r.partSize);
      const part = await putPartRetry(`/api/files/${r.id}/parts/${i + 1}?${q}`, blob, (loaded) => {
        t.progress = Math.min(1, (i * r.partSize + loaded) / t.size);
        bus.emit("transfer", t);
      });
      parts.push(part);
    }
    await jfetch(`/api/files/${r.id}/complete?${q}`, { method: "POST", body: JSON.stringify({ parts }) });
    t.fileId = r.id;
    if (!this.signal(peerId, { k: "relay", tid: t.tid, id: r.id })) {
      fetch(`/api/files/${r.id}`, { method: "DELETE" }).catch(() => {});
      throw new Error("Perangkat tujuan terputus");
    }
    upd(t, { state: "sent", progress: 1 });
  }

  onRelay(from, d) {
    const t = transfers.get(d.tid);
    if (!t || t.dir !== "in" || t.peerId !== from || !isId(d.id)) return;
    upd(t, { fileId: d.id, via: "cloud", progress: 0, state: "ready", error: null });
    if (!isTouch || t.size <= DIRECT_DL_BYTES) this.download(t, !isTouch ? "direct" : "blob");
  }

  async download(t, mode) {
    const url = `/api/files/${t.fileId}/download`;
    if (!mode) mode = isTouch && t.size <= DIRECT_DL_BYTES ? "blob" : "direct";
    try {
      if (mode === "direct") {
        directDownload(url, t.name);
        upd(t, { state: "done", progress: 1 });
        this.signal(t.peerId, { k: "got", tid: t.tid });
        return;
      }
      upd(t, { state: "downloading", progress: 0 });
      const blob = await fetchBlob(url, t.type, (p) => {
        t.progress = p;
        bus.emit("transfer", t);
      });
      this.signal(t.peerId, { k: "got", tid: t.tid });
      this.onReceived(t, blob);
    } catch (e) {
      upd(t, { state: "ready", error: e.message });
    }
  }
}
