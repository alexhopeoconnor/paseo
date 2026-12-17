import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";

const requireServer = createRequire(new URL("../packages/server/package.json", import.meta.url));

async function withServer(handler, run) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(undefined);
      });
    });
  }
}

test("the production MCP Node adapter preserves parsed JSON and request context", async () => {
  const express = requireServer("express");
  const { toNodeHandler } = requireServer("@modelcontextprotocol/node");
  const app = express();
  app.use(express.json());
  app.post("/mcp", (req, res) =>
    toNodeHandler({
      async fetch(request, context) {
        assert.equal(request.headers.get("x-test-marker"), "dependency-check");
        assert.deepEqual(context.parsedBody, { jsonrpc: "2.0", id: 1, method: "ping" });
        return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      },
    })(req, res, req.body),
  );
  await withServer(app, async (url) => {
    const response = await fetch(url + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-marker": "dependency-check" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: {} });
  });
});

test("the upgraded Hono listener retains ordinary HTTP request and response semantics", async () => {
  const { getRequestListener } = requireServer("@hono/node-server");
  await withServer(
    getRequestListener(
      async (request) =>
        Response.json({
          method: request.method,
          value: await request.json(),
        }),
      { overrideGlobalObjects: false },
    ),
    async (url) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "retained" }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { method: "POST", value: { value: "retained" } });
    },
  );
});

test("IPv4 and IPv6 rate-limit grouping remains compatible", () => {
  const { ipKeyGenerator } = requireServer("express-rate-limit");
  assert.equal(ipKeyGenerator("192.0.2.42"), "192.0.2.42");
  assert.equal(ipKeyGenerator("2001:db8:1:2::1", 64), "2001:db8:1:2::/64");
});

test("pretty log filtering copies values without modifying the logged object", () => {
  const filterLog = requireServer("pino-pretty/lib/utils/filter-log");
  const original = { pid: 42, nested: { text: "retained" }, message: "check" };
  const result = filterLog({ log: original, context: { ignoreKeys: new Set(["pid"]) } });
  assert.deepEqual(result, { nested: { text: "retained" }, message: "check" });
  result.nested.text = "changed";
  assert.equal(original.nested.text, "retained");
  assert.equal(original.pid, 42);
});

test("query parsing and formatting retain normal structured values", () => {
  const qs = requireServer("qs");
  const input = { filter: { host: "M515DA" }, tags: ["one", "two"] };
  assert.deepEqual(qs.parse(qs.stringify(input)), input);
});

test("the AI utility patch preserves its JSON parsing API", async () => {
  const { parseJSON } = requireServer("@ai-sdk/provider-utils");
  assert.deepEqual(await parseJSON({ text: '{"value":"retained"}' }), { value: "retained" });
});
