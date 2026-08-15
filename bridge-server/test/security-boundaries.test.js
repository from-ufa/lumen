"use strict";

/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { test } = require("node:test");
const WebSocket = require("ws");
const { BridgeRegistry } = require("../lib/registry");

const SERVER = path.resolve(__dirname, "../server.js");
const CADDYFILE = path.resolve(__dirname, "../../deploy/Caddyfile");
const ADMIN_CREDENTIAL_FIXTURE = "test-admin-token-0123456789abcdef";

function request(port, method, requestPath, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: {
          Accept: "application/json",
          ...(data
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(data),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // Keep non-JSON error bodies visible in assertion output.
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function rejectedUpgradeStatus(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "GET",
      path: requestPath,
      headers: { Connection: "Upgrade", Upgrade: "websocket" },
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, new Error(`Upgrade rejection timed out: ${requestPath}`));
    }, 2_000);
    req.once("response", (res) => {
      res.resume();
      finish(resolve, res.statusCode);
    });
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      finish(reject, new Error(`Upgrade unexpectedly opened: ${requestPath}`));
    });
    req.once("error", (err) => finish(reject, err));
    req.end();
  });
}

async function reservePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const address = socket.address();
  const port = address.port;
  await new Promise((resolve, reject) => socket.close((err) => (err ? reject(err) : resolve())));
  return port;
}

async function startServer(t, env = {}) {
  const port = await reservePort();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lumen-bridge-test-"));
  const storePath = path.join(tempDir, "tokens.json");
  const logs = [];
  const child = spawn(process.execPath, [SERVER], {
    cwd: path.dirname(SERVER),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      AUTO_REGISTER_TOKENS: "0",
      LUMEN_BRIDGE_TOKEN_STORE: storePath,
      ["LUMEN_BRIDGE_ADMIN_TOKEN"]: ADMIN_CREDENTIAL_FIXTURE,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => logs.push(chunk.toString("utf8")));

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        once(child, "exit"),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  let lastError;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`bridge-server exited early (${child.exitCode})\n${logs.join("")}`);
    }
    try {
      const health = await request(port, "GET", "/health");
      if (health.status === 200) return { child, logs, port, storePath };
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`bridge-server did not become ready: ${lastError}\n${logs.join("")}`);
}

async function createToken(port, principal, label = "test") {
  return request(port, "POST", "/tokens", {
    body: { label },
    headers: {
      "X-Lumen-Bridge-Admin": ADMIN_CREDENTIAL_FIXTURE,
      "X-Lumen-Mint-Principal": principal,
    },
  });
}

test("hub token minting requires the internal administration credential", async (t) => {
  const { port } = await startServer(t);
  const rejected = await request(port, "POST", "/tokens", {
    body: { label: "unauthorized" },
    headers: { "X-Lumen-Mint-Principal": "principal-unauthorized" },
  });

  assert.equal(rejected.status, 401);
  assert.equal(rejected.body.error, "admin_auth_required");
});

test("invalid administration auth does not consume a principal's mint quota", async (t) => {
  const { port } = await startServer(t, {
    LUMEN_BRIDGE_TOKEN_MINT_MAX: "1",
    LUMEN_BRIDGE_TOKEN_MINT_WINDOW_MS: "60000",
  });
  const headers = { "X-Lumen-Mint-Principal": "principal-auth-order" };
  const rejected = await request(port, "POST", "/tokens", {
    body: { label: "wrong-secret" },
    headers: { ...headers, "X-Lumen-Bridge-Admin": "wrong-token" },
  });
  assert.equal(rejected.status, 401);

  const accepted = await createToken(port, "principal-auth-order", "authorized");
  assert.equal(accepted.status, 201);
  assert.equal(
    (await createToken(port, "principal-auth-order", "over-limit")).status,
    429
  );
});

test("hub token minting fails closed when administration auth is unconfigured", async (t) => {
  const { port } = await startServer(t, { LUMEN_BRIDGE_ADMIN_TOKEN: "" });
  const rejected = await request(port, "POST", "/tokens", {
    body: { label: "misconfigured" },
    headers: {
      "X-Lumen-Bridge-Admin": "test-admin-token",
      "X-Lumen-Mint-Principal": "principal-misconfigured",
    },
  });

  assert.equal(rejected.status, 503);
  assert.equal(rejected.body.error, "admin_auth_unconfigured");
});

test("invalid security limits prevent the hub from starting", async (t) => {
  await assert.rejects(
    startServer(t, { LUMEN_BRIDGE_ADMIN_TOKEN: "too-short" }),
    /LUMEN_BRIDGE_ADMIN_TOKEN must contain at least 32 bytes/
  );
  await assert.rejects(
    startServer(t, { LUMEN_BRIDGE_TOKEN_MINT_MAX: "0" }),
    /LUMEN_BRIDGE_TOKEN_MINT_MAX must be a positive integer/
  );
  assert.throws(
    () => new BridgeRegistry({ persist: false, maxTokens: 0 }),
    /LUMEN_BRIDGE_TOKEN_REGISTRY_MAX must be a positive integer/
  );
});

test("full bridge secrets are never returned by the HTTP list route", async (t) => {
  const { port } = await startServer(t);
  const created = await createToken(port, "198.51.100.10");
  assert.equal(created.status, 201);

  const listed = await request(port, "GET", "/tokens?full=1", {
    headers: { "X-Lumen-Bridge-Admin": ADMIN_CREDENTIAL_FIXTURE },
  });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.mode, "redacted");
  assert.equal(listed.body.tokens.length, 1);
  assert.equal("token" in listed.body.tokens[0], false);
  assert.match(listed.body.tokens[0].tokenFp, /^[0-9a-f]{12}$/);
});

test("hub token minting is limited independently for each forwarded principal", async (t) => {
  const { port } = await startServer(t, {
    LUMEN_BRIDGE_TOKEN_MINT_MAX: "1",
    LUMEN_BRIDGE_TOKEN_MINT_WINDOW_MS: "60000",
    LUMEN_BRIDGE_TOKEN_REGISTRY_MAX: "10",
  });

  assert.equal((await createToken(port, "198.51.100.11", "first")).status, 201);
  const repeated = await createToken(port, "198.51.100.11", "second");
  assert.equal(repeated.status, 429);
  assert.equal(repeated.body.error, "rate_limited");

  assert.equal((await createToken(port, "198.51.100.12", "other")).status, 201);
});

test("hub socket rate identity ignores forwarded client headers", async (t) => {
  const { port } = await startServer(t, {
    LUMEN_BRIDGE_TOKEN_MINT_MAX: "1",
    LUMEN_BRIDGE_TOKEN_MINT_WINDOW_MS: "60000",
    LUMEN_BRIDGE_TOKEN_REGISTRY_MAX: "10",
  });
  const first = await request(port, "POST", "/tokens", {
    body: { label: "socket-first" },
    headers: {
      "X-Lumen-Bridge-Admin": ADMIN_CREDENTIAL_FIXTURE,
      "X-Forwarded-For": "198.51.100.40",
    },
  });
  assert.equal(first.status, 201);

  const rotated = await request(port, "POST", "/tokens", {
    body: { label: "socket-second" },
    headers: {
      "X-Lumen-Bridge-Admin": ADMIN_CREDENTIAL_FIXTURE,
      "X-Forwarded-For": "198.51.100.41",
    },
  });
  assert.equal(rotated.status, 429);
  assert.equal(rotated.body.error, "rate_limited");
});

test("registry capacity rejects a mint without rewriting persistent state", async (t) => {
  const { port, storePath } = await startServer(t, {
    LUMEN_BRIDGE_TOKEN_MINT_MAX: "10",
    LUMEN_BRIDGE_TOKEN_MINT_WINDOW_MS: "60000",
    LUMEN_BRIDGE_TOKEN_REGISTRY_MAX: "2",
  });

  assert.equal((await createToken(port, "198.51.100.20", "one")).status, 201);
  assert.equal((await createToken(port, "198.51.100.20", "two")).status, 201);
  const before = await fs.readFile(storePath, "utf8");

  const rejected = await createToken(port, "198.51.100.20", "three");
  assert.equal(rejected.status, 503);
  assert.equal(rejected.body.error, "token_registry_full");
  assert.equal(await fs.readFile(storePath, "utf8"), before);

  const health = await request(port, "GET", "/health");
  assert.equal(health.body.tokens, 2);
});

test("registry capacity also blocks automatic token registration", () => {
  const registry = new BridgeRegistry({ persist: false, maxTokens: 1 });
  const first = `lumen_${"a".repeat(32)}`;
  const second = `lumen_${"b".repeat(32)}`;
  const third = `lumen_${"c".repeat(32)}`;

  assert.ok(registry.addToken(first, "first"));
  assert.equal(registry.addToken(second, "second"), null);
  assert.equal(registry.ensureToken(third, { autoRegister: true }), null);
  assert.equal(registry.tokens.size, 1);
});

test("known Bridge preserves the allowed GET path and rejects other node paths", async (t) => {
  const { port } = await startServer(t);
  const created = await createToken(port, "198.51.100.30");
  assert.equal(created.status, 201);

  const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
  let bridgeRequests = 0;
  t.after(() => ws.terminate());

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("WebSocket hello timed out"));
    }, 2_000);
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(
        JSON.stringify({
          type: "hello",
          token: created.body.token,
          version: "security-regression",
          node: "offline-test",
        })
      );
    });
    ws.on("message", (raw) => {
      const message = JSON.parse(raw.toString("utf8"));
      if (message.type === "hello_ack") {
        clearTimeout(timer);
        assert.equal(message.ok, true);
        resolve();
        return;
      }
      if (message.type === "request") {
        bridgeRequests += 1;
        assert.equal(message.method, "GET");
        assert.equal(message.path, "/info");
        ws.send(
          JSON.stringify({
            type: "response",
            id: message.id,
            status: 200,
            contentType: "application/json",
            body: { fullHeight: 123, name: "offline-fixture" },
          })
        );
      }
    });
  });

  const allowed = await request(port, "GET", "/api/bridge/node/info", {
    headers: { "X-Lumen-Bridge-Token": created.body.token },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.fullHeight, 123);
  assert.equal(bridgeRequests, 1);

  const forbidden = await request(
    port,
    "GET",
    "/api/bridge/node/wallet/balances",
    { headers: { "X-Lumen-Bridge-Token": created.body.token } }
  );
  assert.equal(forbidden.status, 403);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(bridgeRequests, 1);
  ws.close();
});

test("Caddy exposes only the exact WebSocket ingress and denies the remaining prefix", async () => {
  const config = await fs.readFile(CADDYFILE, "utf8");
  const matcherStart = config.indexOf("@bridge_websocket {");
  const outer = config.indexOf("handle /ws/*", matcherStart);
  const matcher = config.slice(matcherStart, outer);

  assert.ok(matcherStart >= 0, "expected an explicit bridge WebSocket matcher");
  assert.ok(outer > matcherStart, "expected a closed /ws/* scope after the matcher");
  assert.match(
    matcher,
    /^\s*expression\s+`\{http\.request\.orig_uri\} == "\/ws\/bridge" \|\| \{http\.request\.orig_uri\}\.startsWith\("\/ws\/bridge\?"\)`\s*$/m
  );
  assert.match(matcher, /^\s*method\s+GET\s*$/m);
  assert.match(matcher, /^\s*header\s+Connection\s+\*Upgrade\*\s*$/m);
  assert.match(matcher, /^\s*header\s+Upgrade\s+websocket\s*$/m);
  assert.doesNotMatch(config, /handle_path\s+\/ws\/\*/);

  const proxy = config.indexOf("handle @bridge_websocket", outer);
  const deny = config.indexOf("respond 404", proxy);
  assert.ok(outer >= 0, "expected a closed /ws/* scope");
  assert.ok(proxy > outer, "expected a nested exact Bridge handler");
  assert.ok(deny > proxy, "expected a nested fail-closed fallback");
  assert.match(
    config.slice(proxy, deny),
    /header_up\s+-X-Lumen-Bridge-Admin/,
    "client requests must not forward the internal administration credential"
  );
  assert.match(
    config.slice(proxy, deny),
    /header_up\s+-X-Lumen-Mint-Principal/,
    "client requests must not forward an internal mint principal"
  );
  const uiProxy = config.indexOf("reverse_proxy 127.0.0.1:3000", deny);
  assert.ok(uiProxy > deny, "expected the UI fallback after the closed WebSocket scope");
  assert.match(config.slice(uiProxy), /header_up\s+-X-Lumen-Bridge-Admin/);
  assert.match(config.slice(uiProxy), /header_up\s+-X-Lumen-Mint-Principal/);
});

test(
  "Caddy runtime proxies only the exact Bridge upgrade and strips reserved headers",
  { skip: !process.env.CADDY_BIN },
  async () => {
    const upstreamRequests = [];
    const upstream = http.createServer((req, res) => {
      upstreamRequests.push({
        method: req.method,
        path: req.url,
        admin: req.headers["x-lumen-bridge-admin"],
        principal: req.headers["x-lumen-mint-principal"],
      });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ui-upstream");
    });
    const upstreamWs = new WebSocket.Server({ noServer: true });
    let upgradeRequest = null;
    upstream.on("upgrade", (req, socket, head) => {
      upgradeRequest = {
        path: req.url,
        admin: req.headers["x-lumen-bridge-admin"],
        principal: req.headers["x-lumen-mint-principal"],
      };
      upstreamWs.handleUpgrade(req, socket, head, (ws) => {
        upstreamWs.emit("connection", ws, req);
      });
    });
    upstreamWs.on("connection", (ws) => ws.send("bridge-ready"));

    await new Promise((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", resolve);
    });
    const upstreamPort = upstream.address().port;
    const edgePort = await reservePort();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "lumen-caddy-test-"));
    const configPath = path.join(tempDir, "Caddyfile");
    await fs.writeFile(
      configPath,
      `{
\tadmin off
\tauto_https off
}

http://127.0.0.1:${edgePort} {
\t@bridge_websocket {
\t\texpression \`{http.request.orig_uri} == "/ws/bridge" || {http.request.orig_uri}.startsWith("/ws/bridge?")\`
\t\tmethod GET
\t\theader Connection *Upgrade*
\t\theader Upgrade websocket
\t}

\thandle /ws/* {
\t\thandle @bridge_websocket {
\t\t\turi strip_prefix /ws
\t\t\treverse_proxy 127.0.0.1:${upstreamPort} {
\t\t\t\theader_up -X-Lumen-Bridge-Admin
\t\t\t\theader_up -X-Lumen-Mint-Principal
\t\t\t}
\t\t}

\t\thandle {
\t\t\trespond 404
\t\t}
\t}

\thandle {
\t\treverse_proxy 127.0.0.1:${upstreamPort} {
\t\t\theader_up -X-Lumen-Bridge-Admin
\t\t\theader_up -X-Lumen-Mint-Principal
\t\t}
\t}
}
`,
      "utf8"
    );

    const logs = [];
    const caddy = spawn(
      process.env.CADDY_BIN,
      ["run", "--config", configPath, "--adapter", "caddyfile"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    caddy.stdout.on("data", (chunk) => logs.push(chunk.toString("utf8")));
    caddy.stderr.on("data", (chunk) => logs.push(chunk.toString("utf8")));

    try {
      let ready = false;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (caddy.exitCode !== null) {
          throw new Error(`Caddy exited early (${caddy.exitCode})\n${logs.join("")}`);
        }
        try {
          ready = (await request(edgePort, "GET", "/")).status === 200;
        } catch {
          // Caddy has not bound the test listener yet.
        }
        if (ready) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(ready, true, `Caddy did not become ready\n${logs.join("")}`);
      upstreamRequests.length = 0;

      const ui = await request(edgePort, "GET", "/ui-probe", {
        headers: {
          "X-Lumen-Bridge-Admin": "client-controlled",
          "X-Lumen-Mint-Principal": "client-controlled",
        },
      });
      assert.equal(ui.status, 200);
      assert.deepEqual(upstreamRequests, [
        {
          method: "GET",
          path: "/ui-probe",
          admin: undefined,
          principal: undefined,
        },
      ]);
      upstreamRequests.length = 0;

      assert.equal((await request(edgePort, "GET", "/ws/bridge")).status, 404);
      assert.equal(
        (await request(edgePort, "POST", "/ws/bridge", { body: {} })).status,
        404
      );
      assert.equal((await request(edgePort, "GET", "/ws/tokens?full=1")).status, 404);
      assert.deepEqual(upstreamRequests, []);
      for (const variant of ["/WS/BRIDGE", "/ws//bridge", "/ws/./bridge", "/ws/%62ridge"]) {
        const status = await rejectedUpgradeStatus(edgePort, variant);
        assert.ok(status === 400 || status === 404, `${variant}: unexpected ${status}`);
      }
      assert.equal(upgradeRequest, null);

      const ws = new WebSocket(`ws://127.0.0.1:${edgePort}/ws/bridge`, {
        headers: {
          "X-Lumen-Bridge-Admin": "client-controlled",
          "X-Lumen-Mint-Principal": "client-controlled",
        },
      });
      const [message] = await Promise.race([
        once(ws, "message"),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("proxied WebSocket timed out")), 2_000)
        ),
      ]);
      assert.equal(message.toString("utf8"), "bridge-ready");
      assert.deepEqual(upgradeRequest, {
        path: "/bridge",
        admin: undefined,
        principal: undefined,
      });
      ws.close();
      await once(ws, "close");

      upgradeRequest = null;
      const queryWs = new WebSocket(
        `ws://127.0.0.1:${edgePort}/ws/bridge?token=fixture`
      );
      const [queryMessage] = await once(queryWs, "message");
      assert.equal(queryMessage.toString("utf8"), "bridge-ready");
      assert.deepEqual(upgradeRequest, {
        path: "/bridge?token=fixture",
        admin: undefined,
        principal: undefined,
      });
      queryWs.close();
      await once(queryWs, "close");
    } finally {
      if (caddy.exitCode === null) {
        caddy.kill("SIGTERM");
        await Promise.race([
          once(caddy, "exit"),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
      for (const ws of upstreamWs.clients) ws.terminate();
      upstreamWs.close();
      await new Promise((resolve) => upstream.close(resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
);
