import {
  allowedHosts,
  type Endpoint,
  endpoint,
  ModuleKitError,
  onShutdown,
  serveOptions,
  withHealth,
} from "@lazurio/module-kit";
import type { MissionControlStore } from "../data/store.ts";
import { DEFAULT_LOCALE, type Locale } from "../i18n/locale.ts";
import { accessOf, LISTENER } from "./access.ts";
import { createAgentTools } from "./agent-tools.ts";
import { createApi } from "./api.ts";
import { clientDirectory, createStaticHandler } from "./static.ts";

export const HEALTH_PATH = "/healthz";
/**
 * Lazurio's own paths (`/.lazurio/shell.json` with the person's language).
 * Where Lazurio serves them on the App's origin, a request never reaches the
 * App; where it does not, the App answers 404 rather than its page, so the
 * client knows at once that Lazurio said nothing.
 */
const LAZURIO_PATHS = "/.lazurio/";
const notLazurio = () => new Response("Not found", { status: 404 });

/**
 * Starts the one server process of the App over a store: the API, the health
 * path and the client. Where it listens comes only from Lazurio (Module
 * Standard, "Host and port"): the unix socket on an Application host, host and
 * port in an Environment; without them the process exits 2.
 */
export async function serve(
  createStore: () => MissionControlStore,
  label: string,
  options: {
    locale?: Locale;
    /** Only the demo, whose data live in memory, admits and writes without Lazurio. */
    access?: (request: Request) => { admitted: boolean; mayWrite: boolean };
  } = {},
) {
  let app: Endpoint;
  try {
    app = endpoint(LISTENER);
  } catch (error) {
    if (!(error instanceof ModuleKitError)) throw error;
    console.error(`Start through Lazurio lifecycle: ${error.message}`);
    process.exit(2);
  }

  const store = createStore();
  const hosts = new Set(allowedHosts(LISTENER));
  const origins = new Set<string>();
  // A loopback page reaches the App only on a port; on an Application host's
  // socket its own origin is the external one alone.
  if (app.port !== null)
    for (const host of hosts) {
      origins.add(`http://${host.includes(":") ? `[${host}]` : host}:${app.port}`);
    }
  if (app.externalOrigin) origins.add(app.externalOrigin);
  const api = createApi(store, {
    allowedOrigins: origins,
    access: options.access ?? ((request) => accessOf(request)),
    ...(options.locale ? { locale: options.locale } : {}),
  });
  // The tools for agents call the same API (`agent-tools.ts`), offered on
  // `/mcp` and to the page on `/api/agent-tools`.
  const [ownOrigin] = origins;
  const tools = createAgentTools({
    api,
    origin: app.externalOrigin ?? ownOrigin ?? "http://127.0.0.1",
    locale: options.locale ?? DEFAULT_LOCALE,
  });

  const hostAllowed = (req: Request) => {
    const header = req.headers.get("host") ?? "";
    const hostname = header.startsWith("[")
      ? header.slice(1, header.indexOf("]"))
      : header.split(":")[0];
    return hostname !== undefined && hosts.has(hostname);
  };

  const production = process.env.NODE_ENV === "production";
  const serveClient = production ? createStaticHandler(clientDirectory()) : null;
  const handle = withHealth(
    async (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === "/mcp") return tools.handleMcp(req);
      const toolPage = await tools.handlePage(req);
      if (toolPage) return toolPage;
      if (url.pathname.startsWith("/api/")) return api(req);
      if (url.pathname.startsWith(LAZURIO_PATHS)) return notLazurio();
      if (serveClient && (req.method === "GET" || req.method === "HEAD")) {
        return serveClient(url.pathname);
      }
      return new Response("Not found", { status: 404 });
    },
    HEALTH_PATH,
    async () => (await store.available()).ok,
  );
  const guarded = (req: Request) =>
    hostAllowed(req) ? handle(req) : new Response("Forbidden host", { status: 403 });

  // A development run bundles the client itself (Bun's HTML import with hot
  // reload), a production run serves the client build: one process either way.
  // On an Application host the App listens on its unix socket, where Bun has
  // no idle timeout to turn off; elsewhere on host and port.
  const where = serveOptions(LISTENER);
  const server =
    "unix" in where
      ? Bun.serve({ ...where, fetch: guarded })
      : production
        ? Bun.serve({ ...where, idleTimeout: 0, fetch: guarded })
        : Bun.serve({
            ...where,
            idleTimeout: 0,
            development: { hmr: true, console: false },
            routes: {
              "/api/*": guarded,
              "/mcp": guarded,
              "/.lazurio/*": guarded,
              [HEALTH_PATH]: guarded,
              "/*": (await import("../ui/index.html")).default,
            },
            fetch: guarded,
          });

  console.log(`Mission Control ${label} serves ${app.socket ?? server.url.href}`);

  // SIGTERM from Lazurio: stop the data sync, close every connection, exit 0.
  onShutdown(async () => {
    store.close();
    await server.stop(true);
  });
}
