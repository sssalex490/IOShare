export class Emitter {
  #h = new Map();
  on(ev, fn) {
    if (!this.#h.has(ev)) this.#h.set(ev, new Set());
    this.#h.get(ev).add(fn);
    return () => this.#h.get(ev)?.delete(fn);
  }
  emit(ev, ...args) {
    this.#h.get(ev)?.forEach((fn) => {
      try {
        fn(...args);
      } catch (e) {
        console.error(e);
      }
    });
  }
}

export const randHex = (n = 8) =>
  [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

const ua = navigator.userAgent;
export const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isTouch = isIOS || /Android/i.test(ua) || matchMedia("(pointer: coarse)").matches;
export const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

export function deviceInfo() {
  if (/iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return { device: "tablet", label: "iPad" };
  if (/iPhone|iPod/.test(ua)) return { device: "phone", label: "iPhone" };
  if (/Android/.test(ua)) return { device: /Mobile/.test(ua) ? "phone" : "tablet", label: "Android" };
  if (/Windows/.test(ua)) return { device: "desktop", label: "Windows" };
  if (/Mac/.test(ua)) return { device: "desktop", label: "Mac" };
  if (/Linux|X11/.test(ua)) return { device: "desktop", label: "Linux" };
  return { device: "desktop", label: "Perangkat" };
}

const FRUITS = ["Mangga", "Apel", "Kiwi", "Jeruk", "Anggur", "Melon", "Pisang", "Nanas", "Pir", "Lemon", "Kelapa", "Manggis"];
export function defaultName() {
  const f = FRUITS[crypto.getRandomValues(new Uint8Array(1))[0] % FRUITS.length];
  return `${deviceInfo().label} ${f}`;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function store(key, value) {
  try {
    if (value === undefined) return JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    return null;
  }
}
