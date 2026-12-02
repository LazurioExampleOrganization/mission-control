import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import packageJson from "../package.json";

// The start contract of the Module Standard: Lazurio runs the `dev` script
// with only bun on PATH and the listener environment; without it the App
// refuses to start, with it the health path answers directly and deeply (503
// until the App's data are open, 200 once they are; Module Standard,
// Applications of an Organization), a foreign Host is refused and SIGTERM ends
// the App with exit 0.
const app = resolve(import.meta.dir, "..");
const runtime = packageJson.lazurio.runtime;
const [entrypoint] = runtime.listeners;
if (!entrypoint) throw new Error("lazurio.runtime declares no listener");
const variable = `LAZURIO_RUNTIME_LISTENER_${entrypoint.id.toUpperCase().replaceAll("-", "_")}`;
const baseEnv = { HOME: process.env.HOME ?? "", PATH: dirname(process.execPath) };
const startTimeoutMs = 60_000;

describe("start contract", () => {
  test("refuses to start without the listener environment", () => {
    const run = Bun.spawnSync([process.execPath, "run", runtime.dev_script], {
      cwd: app,
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain(`${variable}_HOST`);
  });

  test(
    "answers health deeply (503 without its data), refuses a foreign Host and exits 0 on SIGTERM",
    async () => {
      const port = await freePort();
      const server = Bun.spawn([process.execPath, "run", runtime.dev_script], {
        cwd: app,
        env: { ...baseEnv, [`${variable}_HOST`]: "127.0.0.1", [`${variable}_PORT`]: `${port}` },
        stdout: "ignore",
        stderr: "inherit",
      });
      try {
        const url = `http://127.0.0.1:${port}${entrypoint.health.path}`;
        // Without a data checkout the health is not ready: 503, never a 200
        // that would let the host route people to an App without its data.
        const health = await firstResponse(url, startTimeoutMs);
        expect(health.status).toBe(503);
        const foreign = await fetch(url, {
          headers: { host: "foreign.invalid" },
          redirect: "manual",
        });
        expect(foreign.status).toBe(403);
        // Without a data checkout the App runs and says so, quietly.
        const status = await fetch(`http://127.0.0.1:${port}/api/status`);
        expect(await status.json()).toMatchObject({ ok: false, locale: null });
        // Lazurio's own paths are not the App's: where Lazurio does not answer
        // them, the App says so instead of serving its page.
        const shell = await fetch(`http://127.0.0.1:${port}/.lazurio/shell.json`);
        expect(shell.status).toBe(404);
      } finally {
        server.kill("SIGTERM");
      }
      const exitCode = await server.exited;
      // Windows has no SIGTERM; the platform terminates the process instead.
      if (process.platform !== "win32") expect(exitCode).toBe(0);
    },
    startTimeoutMs + 30_000,
  );

  // An Application host names only the App's unix socket and its external
  // origin, never a host and port (Module Standard, "Host and port").
  test.skipIf(process.platform === "win32")(
    "listens on the unix socket an Application host names, and only there",
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "mission-control-socket-"));
      const socket = join(directory, "app.sock");
      const server = Bun.spawn([process.execPath, "run", runtime.dev_script], {
        cwd: app,
        env: {
          ...baseEnv,
          [`${variable}_SOCKET`]: socket,
          [`${variable}_EXTERNAL_ORIGIN`]: "https://mission-control.example.invalid",
        },
        stdout: "ignore",
        stderr: "inherit",
      });
      try {
        const ask = (host: string) =>
          fetch(`http://localhost${entrypoint.health.path}`, {
            unix: socket,
            headers: { host },
            redirect: "manual",
          } as RequestInit);
        const deadline = Date.now() + startTimeoutMs;
        let health: Response | null = null;
        while (health === null && Date.now() < deadline) {
          health = await ask("mission-control.example.invalid").catch(() => null);
          if (health === null) await Bun.sleep(200);
        }
        expect(health?.status).toBe(503);
        expect((await ask("foreign.invalid")).status).toBe(403);
      } finally {
        server.kill("SIGTERM");
      }
      expect(await server.exited).toBe(0);
      rmSync(directory, { recursive: true, force: true });
    },
    startTimeoutMs + 30_000,
  );
});

async function firstResponse(url: string, timeoutMs: number): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(url, { redirect: "manual" }).catch(() => null);
    if (response) return response;
    await Bun.sleep(200);
  }
  throw new Error(`${url} did not answer within ${timeoutMs} ms`);
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        address && typeof address === "object"
          ? resolvePort(address.port)
          : reject(new Error("no free port")),
      );
    });
  });
}
