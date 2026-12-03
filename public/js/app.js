import { icons } from "./icons.js";
import { Session, bus, transfers, config, settings, removeTransfer, saveBlob } from "./session.js";
import { deviceInfo, defaultName, fmtBytes, isIOS, isStandalone, randHex, store } from "./util.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------- identity & settings ----------
const identity = { name: store("name") || defaultName(), device: deviceInfo().device };
store("name", identity.name);
settings.forceCloud = !!store("cloud");

$$("[data-i]").forEach((el) => (el.innerHTML = icons[el.dataset.i]()));
$("#btn-settings").innerHTML = icons.gear();

fetch("/api/config")
  .then((r) => r.json())
  .then((c) => {
    Object.assign(config, c);
    $("#set-limits").textContent = `Langsung antar perangkat: tanpa batas ukuran. Lewat cloud: maks ${fmtBytes(c.maxFileBytes)} per file, dihapus ${c.deleteDelaySec} detik setelah diambil.`;
  })
  .catch(() => {});

// ---------- sessions ----------
const local = new Session("local", identity);
const code = new Session("code", identity);
let tab = "local";
let codeRole = null; // null | "host" | "guest"
let hostCode = null;

local.connect();

// ---------- helpers ----------
let toastTimer;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3200);
}

const current = () => (tab === "local" ? local : code);

function setTab(next) {
  tab = next;
  $(".seg").dataset.active = next;
  $$(".seg button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === next)));
  $("#view-local").hidden = next !== "local";
  $("#view-code").hidden = next !== "code";
  store("tab", next);
}
$$(".seg button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

// ---------- peers ----------
function renderPeers(session, el) {
  const frag = document.createDocumentFragment();
  for (const p of session.peers.values()) {
    const b = document.createElement("button");
    b.className = "peer";
    b.dataset.id = p.id;
    b.dataset.session = session.mode;
    const av = document.createElement("div");
    av.className = "avatar";
    av.innerHTML = (icons[p.device] || icons.desktop)();
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = p.name;
    const tap = document.createElement("div");
    tap.className = "tap";
    tap.textContent = "Ketuk untuk kirim";
    const tx = document.createElement("span");
    tx.className = "peer-text";
    tx.setAttribute("role", "button");
    tx.innerHTML = icons.text(14) + "Teks";
    b.append(av, name, tap, tx);
    frag.append(b);
  }
  el.replaceChildren(frag);
}

function renderLocal() {
  const n = local.peers.size;
  const st = local.state;
  const stage = $("#stage-local");
  stage.classList.toggle("has-peers", n > 0);
  stage.classList.toggle("idle", st === "error");
  if (st === "error") {
    $("#local-title").textContent = "Tidak terhubung";
    $("#local-sub").textContent = "Periksa koneksi internetmu lalu muat ulang halaman.";
  } else if (st === "connecting" && !n) {
    $("#local-title").textContent = "Menghubungkan…";
    $("#local-sub").textContent = "";
  } else if (n) {
    $("#local-title").textContent = "Pilih perangkat tujuan";
    $("#local-sub").textContent = `Terlihat sebagai “${identity.name}”`;
  } else {
    $("#local-title").textContent = "Mencari perangkat…";
    $("#local-sub").textContent = "Buka IOShare di perangkat lain yang tersambung ke jaringan Wi‑Fi yang sama.";
  }
  renderPeers(local, $("#peers-local"));
}
local.on("peers", renderLocal);
local.on("state", renderLocal);

function renderCode() {
  const active = !!codeRole;
  $("#code-idle").hidden = active;
  $("#code-active").hidden = !active;
  if (!active) return;
  $("#host-card").hidden = !(codeRole === "host" && hostCode);
  if (hostCode) $("#code-big").textContent = hostCode.split("").join(" ");

  const n = code.peers.size;
  let title, sub = "";
  if (code.state === "waiting") {
    title = "Menunggu persetujuan…";
    sub = "Minta pemilik kode menyetujui sambunganmu.";
  } else if (code.state === "connecting") {
    title = hostCode || codeRole === "guest" ? "Menghubungkan…" : "Membuat kode…";
  } else if (n) {
    title = "Pilih perangkat tujuan";
    sub = `Terlihat sebagai “${identity.name}”`;
  } else {
    title = codeRole === "host" ? "Menunggu perangkat…" : "Terhubung";
    sub = codeRole === "host" ? "" : "Menunggu perangkat lain…";
  }
  $("#code-title").textContent = title;
  $("#code-sub").textContent = sub;
  $("#code-status").classList.toggle("has-peers", n > 0);
  renderPeers(code, $("#peers-code"));
}
code.on("peers", renderCode);
code.on("state", renderCode);

// ---------- pairing by code ----------
const randCode = () => String(crypto.getRandomValues(new Uint16Array(1))[0] % 10000).padStart(4, "0");

function resetCode() {
  code.close();
  codeRole = null;
  hostCode = null;
  $("#code-input").value = "";
  $("#btn-join").disabled = true;
  renderCode();
}

async function startHost() {
  codeRole = "host";
  hostCode = null;
  renderCode();
  for (let i = 0; i < 20 && codeRole === "host"; i++) {
    const c = randCode();
    const key = randHex(16);
    const res = await new Promise((resolve) => {
      const offE = code.on("error", (e) => (offE(), offS(), resolve(e)));
      const offS = code.on("state", (s) => s === "online" && (offE(), offS(), resolve("ok")));
      code.connect({ code: c, role: "host", key });
    });
    if (codeRole !== "host") return;
    if (res === "ok") {
      hostCode = c;
      $("#qr").replaceChildren(qrImage(`${location.origin}/?c=${c}`));
      renderCode();
      return;
    }
    if (res !== "taken") break;
  }
  toast("Gagal membuat kode. Coba lagi.");
  resetCode();
}

function qrImage(text) {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const img = new Image();
  img.alt = "QR kode";
  img.src = q.createDataURL(8, 0);
  return img;
}

function joinCode(c) {
  if (!/^\d{4}$/.test(c)) return;
  if (codeRole) resetCode();
  setTab("code");
  codeRole = "guest";
  hostCode = null;
  code.connect({ code: c, role: "guest" });
  renderCode();
}

code.on("error", (e) => {
  if (codeRole === "host" && !hostCode) return; // handled by startHost retry loop
  const msg = {
    not_found: "Kode tidak ditemukan atau sudah kedaluwarsa",
    full: "Sesi ini sudah penuh",
    denied: "Sambungan ditolak",
    closed: "Sesi berakhir",
    replaced: "Sesi dibuka di tab lain",
    taken: "Kode sedang dipakai",
  }[e] || "Tidak bisa terhubung";
  toast(msg);
  resetCode();
});

$("#btn-host").addEventListener("click", startHost);
$("#btn-leave").addEventListener("click", resetCode);
$("#code-input").addEventListener("input", (e) => {
  e.target.value = e.target.value.replace(/\D/g, "").slice(0, 4);
  $("#btn-join").disabled = e.target.value.length !== 4;
});
$("#code-input").addEventListener("keydown", (e) => e.key === "Enter" && joinCode(e.target.value));
$("#btn-join").addEventListener("click", () => joinCode($("#code-input").value));

// ---------- host approves guests ----------
const joinQueue = [];
const joinDlg = $("#dlg-join");
let joinCurrent = null;
function nextJoin() {
  if (joinCurrent || !joinQueue.length) return;
  joinCurrent = joinQueue.shift();
  $("#join-icon").innerHTML = (icons[joinCurrent.device] || icons.desktop)();
  $("#join-title").textContent = joinCurrent.name;
  joinDlg.returnValue = "";
  joinDlg.showModal();
}
joinDlg.addEventListener("close", () => {
  if (joinCurrent && joinDlg.returnValue !== "stale") {
    joinDlg.returnValue === "allow" ? code.approve(joinCurrent.id) : code.deny(joinCurrent.id);
  }
  joinCurrent = null;
  nextJoin();
});
code.on("join-request", (peer) => {
  joinQueue.push(peer);
  nextJoin();
});
code.on("request-done", (id) => {
  const i = joinQueue.findIndex((p) => p.id === id);
  if (i >= 0) joinQueue.splice(i, 1);
  if (joinCurrent?.id === id) {
    joinDlg.returnValue = "stale";
    joinDlg.close("stale");
  }
});

// ---------- incoming offers ----------
const offerQueue = [];
const offerDlg = $("#dlg-offer");
let offerCurrent = null;
function nextOffer() {
  if (offerCurrent || !offerQueue.length) return;
  offerCurrent = offerQueue.shift();
  const { peer, transfers: ts } = offerCurrent;
  const total = ts.reduce((a, t) => a + t.size, 0);
  $("#offer-icon").innerHTML = (icons[peer.device] || icons.desktop)();
  $("#offer-title").textContent = `${peer.name} ingin mengirim`;
  $("#offer-sub").textContent = `${ts.length} file · ${fmtBytes(total)}`;
  const ul = $("#offer-files");
  ul.replaceChildren(
    ...ts.map((t) => {
      const li = document.createElement("li");
      const a = document.createElement("span");
      a.textContent = t.name;
      const b = document.createElement("span");
      b.textContent = fmtBytes(t.size);
      li.append(a, b);
      return li;
    })
  );
  offerDlg.returnValue = "";
  offerDlg.showModal();
}
offerDlg.addEventListener("close", () => {
  const o = offerCurrent;
  offerCurrent = null;
  if (o) offerDlg.returnValue === "accept" ? o.session.accept(o.bid) : o.session.decline(o.bid);
  nextOffer();
});
for (const s of [local, code]) {
  s.on("offer", (o) => {
    offerQueue.push({ ...o, session: s });
    nextOffer();
  });
}

// ---------- sending ----------
const fileInput = $("#file-input");
let target = null;
function pick(session, peerId) {
  target = { session, peerId };
  fileInput.value = "";
  fileInput.click();
}
fileInput.addEventListener("change", () => {
  if (target && fileInput.files.length) target.session.sendFiles(target.peerId, fileInput.files);
});
document.addEventListener("click", (e) => {
  const p = e.target.closest(".peer");
  if (p && e.target.closest(".peer-text")) return openText(p.dataset.session === "local" ? local : code, p.dataset.id, p.querySelector(".name").textContent);
  if (p) pick(p.dataset.session === "local" ? local : code, p.dataset.id);
});

// send text
const textDlg = $("#dlg-text");
let textTarget = null;
function openText(session, peerId, name) {
  textTarget = { session, peerId };
  $("#text-title").textContent = `Kirim teks ke ${name}`;
  $("#text-input").value = "";
  $("#text-send").disabled = true;
  textDlg.returnValue = "";
  textDlg.showModal();
  $("#text-input").focus();
}
$("#text-input").addEventListener("input", (e) => ($("#text-send").disabled = !e.target.value.trim()));
textDlg.addEventListener("close", () => {
  if (textDlg.returnValue !== "send" || !textTarget) return;
  if (!textTarget.session.sendText(textTarget.peerId, $("#text-input").value)) toast("Gagal mengirim teks");
});

// drag & drop (desktop)
const drop = $("#drop");
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  const s = current();
  if (s.peers.size === 1) {
    drop.textContent = `Lepas untuk kirim ke ${[...s.peers.values()][0].name}`;
    drop.hidden = false;
  }
});
addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  if (--dragDepth <= 0) {
    dragDepth = 0;
    drop.hidden = true;
  }
});
addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $$(".peer").forEach((p) => p.classList.toggle("over", p === e.target.closest(".peer")));
});
addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  drop.hidden = true;
  $$(".peer").forEach((p) => p.classList.remove("over"));
  const s = current();
  const peerEl = e.target.closest(".peer");
  if (peerEl) return s.sendFiles(peerEl.dataset.id, e.dataTransfer.files);
  if (s.peers.size === 1) return s.sendFiles([...s.peers.keys()][0], e.dataTransfer.files);
  toast(s.peers.size ? "Jatuhkan file di atas perangkat tujuan" : "Belum ada perangkat tujuan");
});

// ---------- transfer cards ----------
const list = $("#transfers");
const nodes = new Map();
const dirty = new Set();
let raf = 0;

bus.on("transfer", (t) => {
  dirty.add(t.tid);
  raf ||= requestAnimationFrame(() => {
    raf = 0;
    for (const id of dirty) {
      const t = transfers.get(id);
      if (t) renderTransfer(t);
    }
    dirty.clear();
  });
});
bus.on("transfer-removed", (tid) => {
  nodes.get(tid)?.remove();
  nodes.delete(tid);
});

const pct = (t) => `${Math.round(t.progress * 100)}%`;
function statusText(t) {
  const w = t.peerName;
  const sz = fmtBytes(t.size);
  switch (t.state) {
    case "waiting": return t.dir === "out" ? `${sz} · Menunggu ${w} menerima…` : `${sz} · Menunggu ${w}…`;
    case "transferring": return `${t.dir === "out" ? "Mengirim ke" : "Menerima dari"} ${w} · langsung · ${pct(t)}`;
    case "uploading": return `Mengunggah ke cloud · ${pct(t)}`;
    case "sent": return `${sz} · Di cloud, menunggu ${w} mengambil. Dihapus otomatis.`;
    case "ready": return t.error ? `${t.error}` : `${sz} · Dari ${w} · siap diunduh`;
    case "downloading": return `Mengunduh dari cloud · ${pct(t)}`;
    case "received": return `${sz} · Dari ${w} · siap disimpan`;
    case "done": return t.dir === "out" ? `${sz} · Terkirim ke ${w}` : `${sz} · Diterima dari ${w}`;
    case "failed": return t.error || "Gagal";
    case "declined": return `Ditolak oleh ${w}`;
    default: return "";
  }
}
const BAR = new Set(["transferring", "uploading", "downloading"]);
const END = new Set(["done", "failed", "declined"]);

function renderTransfer(t) {
  if (t.state === "offered") return;
  if (t.kind === "text") return renderText(t);
  let el = nodes.get(t.tid);
  if (!el) {
    el = document.createElement("div");
    el.className = "tcard";
    el.dataset.tid = t.tid;
    el.innerHTML = '<div class="ti"></div><div class="tn"></div><div class="ts"></div><div class="ta"></div><div class="bar"><div></div></div>';
    nodes.set(t.tid, el);
    list.prepend(el);
  }
  el.classList.toggle("done", t.state === "done");
  el.classList.toggle("failed", t.state === "failed" || t.state === "declined");
  const icon = t.state === "done" ? "check" : t.state === "failed" || t.state === "declined" ? "x" : t.via === "cloud" ? "cloud" : t.dir === "out" ? "up" : "down";
  const ti = el.querySelector(".ti");
  if (ti.dataset.i !== icon) {
    ti.dataset.i = icon;
    ti.innerHTML = icons[icon]();
  }
  el.querySelector(".tn").textContent = t.name;
  el.querySelector(".ts").textContent = statusText(t);
  const bar = el.querySelector(".bar");
  bar.hidden = !BAR.has(t.state);
  bar.firstChild.style.width = `${Math.round(t.progress * 100)}%`;

  const act = el.querySelector(".ta");
  const key = t.state + (t.blob ? "+b" : "");
  if (act.dataset.k !== key) {
    act.dataset.k = key;
    act.replaceChildren();
    const add = (label, a, cls = "sbtn") => {
      const b = document.createElement("button");
      b.className = cls;
      b.dataset.act = a;
      b.dataset.tid = t.tid;
      if (label instanceof Node) b.append(label);
      else b.textContent = label;
      act.append(b);
    };
    if (t.state === "ready") add("Unduh", "download");
    if (t.blob && (t.state === "received" || t.state === "done")) add(t.state === "received" ? "Simpan" : "Simpan lagi", "save");
    if (END.has(t.state) || t.state === "received") {
      const x = document.createElement("span");
      x.innerHTML = icons.x();
      add(x.firstChild, "remove", "xbtn");
    }
  }
}

function renderText(t) {
  let el = nodes.get(t.tid);
  if (!el) {
    el = document.createElement("div");
    el.className = "tcard text";
    el.innerHTML = '<div class="ti"></div><div class="tn"></div><div class="ts"></div><div class="ta"></div>';
    el.querySelector(".ti").innerHTML = icons.text();
    el.querySelector(".tn").textContent = t.dir === "in" ? `Teks dari ${t.peerName}` : `Teks terkirim ke ${t.peerName}`;
    el.querySelector(".ts").textContent = t.text;
    const act = el.querySelector(".ta");
    for (const [label, a, cls] of [["Salin", "copy", "sbtn"], [icons.x(), "remove", "xbtn"]]) {
      const b = document.createElement("button");
      b.className = cls;
      b.dataset.act = a;
      b.dataset.tid = t.tid;
      cls === "xbtn" ? (b.innerHTML = label) : (b.textContent = label);
      act.append(b);
    }
    nodes.set(t.tid, el);
    list.prepend(el);
  }
}

list.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) return;
  const t = transfers.get(b.dataset.tid);
  if (!t) return;
  if (b.dataset.act === "copy") {
    navigator.clipboard?.writeText(t.text).then(() => { b.textContent = "Tersalin"; setTimeout(() => (b.textContent = "Salin"), 1500); }, () => toast("Tidak bisa menyalin"));
  } else if (b.dataset.act === "remove") removeTransfer(t.tid);
  else if (b.dataset.act === "save") saveBlob(t.blob, t.name).then(() => t.state === "received" && (t.state = "done", bus.emit("transfer", t)));
  else if (b.dataset.act === "download") t.session.download(t);
});

// ---------- QR scanner ----------
const scanDlg = $("#dlg-scan");
let scanStream = null;
let scanning = false;

function codeFromText(text) {
  try {
    const c = new URL(text).searchParams.get("c");
    if (/^\d{4}$/.test(c || "")) return c;
  } catch {}
  return /^\d{4}$/.test(text.trim()) ? text.trim() : null;
}

function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "/vendor/jsQR.js";
    s.onload = res;
    s.onerror = rej;
    document.head.append(s);
  });
}

function stopScan() {
  scanning = false;
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
  if (scanDlg.open) scanDlg.close();
}

$("#btn-scan").addEventListener("click", async () => {
  if (!navigator.mediaDevices?.getUserMedia) return toast("Kamera butuh koneksi HTTPS");
  try {
    await loadJsQR();
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
  } catch {
    return toast("Tidak bisa mengakses kamera");
  }
  const video = $("#scan-video");
  video.srcObject = scanStream;
  scanDlg.showModal();
  await video.play().catch(() => {});
  scanning = true;
  const c = document.createElement("canvas");
  const x = c.getContext("2d", { willReadFrequently: true });
  const tick = () => {
    if (!scanning) return;
    if (video.readyState >= 2 && video.videoWidth) {
      const s = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
      c.width = Math.round(video.videoWidth * s);
      c.height = Math.round(video.videoHeight * s);
      x.drawImage(video, 0, 0, c.width, c.height);
      const img = x.getImageData(0, 0, c.width, c.height);
      const r = window.jsQR(img.data, c.width, c.height, { inversionAttempts: "dontInvert" });
      const found = r && codeFromText(r.data);
      if (found) {
        stopScan();
        joinCode(found);
        return;
      }
    }
    setTimeout(tick, 120);
  };
  tick();
});
$("#scan-close").addEventListener("click", stopScan);
scanDlg.addEventListener("close", () => {
  scanning = false;
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
});

// ---------- settings ----------
const setDlg = $("#dlg-settings");
$("#btn-settings").addEventListener("click", () => {
  $("#set-name").value = identity.name;
  $("#set-cloud").checked = settings.forceCloud;
  $("#install-tip").hidden = !(isIOS && !isStandalone());
  setDlg.showModal();
});
setDlg.addEventListener("close", () => {
  const name = $("#set-name").value.trim().slice(0, 32) || identity.name;
  if (name !== identity.name) {
    identity.name = name;
    store("name", name);
    local.rename(name);
    code.rename(name);
    renderLocal();
  }
  settings.forceCloud = $("#set-cloud").checked;
  store("cloud", settings.forceCloud);
});
// close sheets by tapping the backdrop
for (const d of $$("dialog.sheet")) {
  d.addEventListener("click", (e) => {
    if (e.target === d && d !== offerDlg && d !== joinDlg) d.close();
  });
}

// ---------- lifecycle ----------
const wake = () => {
  if (document.hidden) return;
  local.probe();
  code.probe();
};
document.addEventListener("visibilitychange", wake);
addEventListener("online", wake);
addEventListener("pageshow", wake);

// ---------- boot ----------
setTab(store("tab") === "code" ? "code" : "local");
renderLocal();
renderCode();

const deep = new URLSearchParams(location.search).get("c");
if (deep) {
  history.replaceState(null, "", location.pathname);
  joinCode(deep);
}

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
