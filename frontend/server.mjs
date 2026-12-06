import http from "node:http";
import net from "node:net";
import next from "next";

const dev = process.argv.includes("--dev");
const hostname = process.env.BIND_HOST || "0.0.0.0";
const port = Number(process.env.PORT || 3000);
const backendTarget = new URL(
  process.env.ADK_BACKEND_URL || "http://127.0.0.1:8000",
);
const backendPort = Number(
  backendTarget.port || (backendTarget.protocol === "https:" ? 443 : 80),
);
const backendHost =
  backendTarget.hostname === "localhost" ? "127.0.0.1" : backendTarget.hostname;

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

function proxyHttpToBackend(req, res) {
  const proxyReq = http.request(
    {
      hostname: backendHost,
      port: backendPort,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        host: `${backendHost}:${backendPort}`,
      },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    },
  );
  proxyReq.on("error", (err) => {
    console.error("Backend proxy error:", err);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ detail: "ADK backend unavailable" }));
  });
  req.pipe(proxyReq, { end: true });
}

function buildUpgradeRequest(req, hostHeader) {
  const lines = [`${req.method || "GET"} ${req.url || "/"} HTTP/${req.httpVersion || "1.1"}`];
  const raw = req.rawHeaders || [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    const value = raw[i + 1];
    if (name.toLowerCase() === "host") {
      lines.push(`Host: ${hostHeader}`);
    } else {
      lines.push(`${name}: ${value}`);
    }
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
}

await app.prepare();
const upgrade = typeof app.getUpgradeHandler === "function" ? app.getUpgradeHandler() : null;

const server = http.createServer((req, res) => {
  if (req.url === "/health" || req.url?.startsWith("/api/cook-audio")) {
    proxyHttpToBackend(req, res);
    return;
  }
  void handle(req, res);
});

server.on("upgrade", (req, clientSocket, head) => {
  if (!req.url || !req.url.startsWith("/ws/")) {
    if (upgrade) {
      void upgrade(req, clientSocket, head);
    } else {
      clientSocket.destroy();
    }
    return;
  }

  const upstream = net.connect(backendPort, backendHost, () => {
    upstream.write(buildUpgradeRequest(req, `${backendHost}:${backendPort}`));
    if (head && head.length > 0) {
      upstream.write(head);
    }
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });

  const cleanup = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };

  upstream.on("error", cleanup);
  clientSocket.on("error", cleanup);
  upstream.on("end", () => {
    if (!clientSocket.destroyed) clientSocket.end();
  });
  clientSocket.on("end", () => {
    if (!upstream.destroyed) upstream.end();
  });
});

server.listen(port, hostname, () => {
  console.log(`> Ready on http://${hostname}:${port} (WS /ws/* -> ${backendHost}:${backendPort})`);
});
