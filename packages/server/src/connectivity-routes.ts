import { Hono, type Context } from "hono";
import { ConnectivityCooldownError, ConnectivityMonitor } from "./connectivity-monitor.js";

export function createConnectivityRoutes(monitor = new ConnectivityMonitor()) {
  const routes = new Hono();
  const respond = async (c: Context, refresh: boolean) => {
    c.header("Cache-Control", "no-store");
    try {
      return c.json(await monitor.get(refresh));
    } catch (error) {
      if (error instanceof ConnectivityCooldownError) {
        c.header("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
        return c.json({ error: error.message, code: "CONNECTIVITY_COOLDOWN", retryAfterMs: error.retryAfterMs }, 429);
      }
      return c.json({ error: "Connectivity check failed", code: "CONNECTIVITY_CHECK_FAILED" }, 503);
    }
  };
  routes.get("/", c => respond(c, false));
  routes.post("/refresh", c => respond(c, true));
  return routes;
}
