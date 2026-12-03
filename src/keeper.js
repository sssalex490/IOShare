import { DurableObject } from "cloudflare:workers";

// One FileKeeper per uploaded file. It owns the deletion timer:
//  - init:  safety TTL if nobody ever downloads the file
//  - start: a download began, keep the file alive while it streams
//  - done:  download finished, delete after the configured delay
export class FileKeeper extends DurableObject {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};

    if (path === "/init") {
      await this.ctx.storage.put("id", body.id);
      await this.ctx.storage.setAlarm(Date.now() + body.ttlMs);
    } else if (path === "/start") {
      await this.ctx.storage.setAlarm(Date.now() + 30 * 60_000);
    } else if (path === "/done") {
      await this.ctx.storage.setAlarm(Date.now() + Math.max(0, body.delayMs ?? 90_000));
    }
    return new Response("ok");
  }

  async alarm() {
    const id = await this.ctx.storage.get("id");
    if (id) await this.env.FILES.delete(`f/${id}`);
    await this.ctx.storage.deleteAll();
  }
}
