import { serve } from "@hono/node-server";
import { createTimerApp } from "./app.js";
import { TimerService } from "./service.js";

const gateway = process.env.GATEWAY_URL ?? "http://127.0.0.1:4000";
const internal = process.env.INTERNAL_TOKEN ?? "dev-internal-token";
const svc = new TimerService({
  dbPath: process.env.TIMER_DB ?? "./data/timer.sqlite",
  async deliver(ev) {
    const r = await fetch(`${gateway}/internal/events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${internal}` },
      body: JSON.stringify(ev),
    });
    if (!r.ok) throw new Error(`gateway ${r.status}`);
  },
});
svc.start(1000);
const port = Number(process.env.PORT ?? 4110);
serve({ fetch: createTimerApp(svc, { token: internal }).fetch, port }, (i) => console.log(`[timer-service] listening on :${i.port}`));
