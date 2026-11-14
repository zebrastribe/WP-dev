/**
 * Authentication proxy for ttyd (G09: credential not visible in ps).
 *
 * This proxy sits between the published terminal port and ttyd, which runs
 * on container-internal loopback without -c. The proxy:
 * 1. Enforces Basic auth with constant-time comparison
 * 2. Validates Origin header (CSRF protection)
 * 3. Strips any client-supplied auth header before forwarding
 * 4. Sets the trusted auth header for ttyd after successful auth
 * 5. Forwards HTTP and WebSocket connections to ttyd
 *
 * The credential never appears in any process argv (ps output).
 */

import http from "node:http";
import { hostIsLoopback } from "./loopback-host.mjs";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Load defaults from constants.json (single source of truth)
const __dirname = dirname(fileURLToPath(import.meta.url));
let defaultTerminalPort = 7681;
let defaultInternalPort = 17681;
try {
  const constants = JSON.parse(readFileSync(join(__dirname, "constants.json"), "utf8"));
  defaultTerminalPort = constants.terminal.defaultPort;
  defaultInternalPort = constants.terminal.defaultInternalPort;
} catch {
  // Use hardcoded fallbacks if constants.json unavailable
}

// Configuration from environment (overridable)
const LISTEN_PORT = Number(process.env.WPDEV_TERMINAL_PORT || defaultTerminalPort);
const TTYD_INTERNAL_PORT = Number(process.env.WPDEV_TTYD_INTERNAL_PORT || defaultInternalPort);
const AUTH = process.env.WPDEV_TERMINAL_AUTH || "";
const ALLOWED_ORIGINS = (process.env.WPDEV_TERMINAL_RUNNER_ORIGIN || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// Header name for ttyd's --auth-header (must match start-terminal-services.sh)
const TTYD_AUTH_HEADER = "X-WPDEV-Auth";
const TTYD_AUTH_VALUE = "authenticated";

if (!AUTH || AUTH === "wpdev:wpdev" || AUTH.includes("change-me")) {
  console.error("[ttyd-auth-proxy] WPDEV_TERMINAL_AUTH must be set to a non-default value");
  process.exit(1);
}

// Parse expected credential - split on FIRST colon only (password may contain colons)
const firstColonIdx = AUTH.indexOf(":");
if (firstColonIdx === -1) {
  console.error("[ttyd-auth-proxy] WPDEV_TERMINAL_AUTH must be in user:password format");
  process.exit(1);
}
const expectedUser = AUTH.slice(0, firstColonIdx);
const expectedPass = AUTH.slice(firstColonIdx + 1);
if (!expectedUser || !expectedPass) {
  console.error("[ttyd-auth-proxy] WPDEV_TERMINAL_AUTH must be in user:password format (both parts required)");
  process.exit(1);
}

/**
 * Constant-time comparison for credentials.
 * Uses SHA-256 hashing to ensure equal length before comparison.
 */
function safeCredentialCompare(provided, expected) {
  const providedHash = createHash("sha256").update(provided).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedHash, expectedHash);
}

/**
 * Validate Basic auth header.
 * Returns true if credentials match, false otherwise.
 */
function validateBasicAuth(authHeader) {
  if (!authHeader || !authHeader.startsWith("Basic ")) {
    return false;
  }

  try {
    const encoded = authHeader.slice(6);
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    if (colonIdx === -1) return false;

    const user = decoded.slice(0, colonIdx);
    const pass = decoded.slice(colonIdx + 1);

    return safeCredentialCompare(user, expectedUser) && safeCredentialCompare(pass, expectedPass);
  } catch {
    return false;
  }
}

/**
 * Check Origin header for CSRF protection (ttyd -O semantics + optional allowlist).
 *
 * Terminal opens in its own tab at http://127.0.0.1:<hostMappedPort>/, so the
 * browser WebSocket Origin is the *terminal* origin — not the WordPress admin
 * origin. Matching Origin.host to the request Host header covers that case
 * (host-mapped ports differ from the in-container listen port).
 *
 * WPDEV_TERMINAL_RUNNER_ORIGIN remains an optional allowlist (admin/CORS reuse).
 * Missing Origin is allowed for curl/non-browser clients (Basic auth still required).
 */
function validateOrigin(origin, requestHost) {
  if (!origin) {
    return true;
  }

  try {
    const url = new URL(origin);

    // Same-origin only when the browser is on this machine.
    // A rebinding name that matches Host and Origin is not loopback.
    if (requestHost && hostIsLoopback(requestHost) && hostIsLoopback(url.host)) {
      const hostOnly = String(requestHost).split(",")[0].trim();
      if (hostOnly && url.host.toLowerCase() === hostOnly.toLowerCase()) {
        return true;
      }
    }

    for (const allowed of ALLOWED_ORIGINS) {
      try {
        const allowedUrl = new URL(allowed);
        if (url.origin === allowedUrl.origin) {
          return true;
        }
      } catch {
        // Invalid allowed origin, skip
      }
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Send 401 Unauthorized response.
 */
function send401(res, message = "Unauthorized") {
  res.writeHead(401, {
    "WWW-Authenticate": 'Basic realm="wp-dev terminal"',
    "Content-Type": "text/plain",
  });
  res.end(message);
}

/**
 * Send 403 Forbidden response.
 */
function send403(res, message = "Forbidden") {
  res.writeHead(403, { "Content-Type": "text/plain" });
  res.end(message);
}

/**
 * Forward HTTP request to ttyd.
 */
function forwardHttpRequest(clientReq, clientRes) {
  const options = {
    hostname: "127.0.0.1",
    port: TTYD_INTERNAL_PORT,
    path: clientReq.url,
    method: clientReq.method,
    headers: { ...clientReq.headers },
  };

  // Remove any client-supplied auth header (security: prevent spoofing)
  delete options.headers[TTYD_AUTH_HEADER.toLowerCase()];
  delete options.headers[TTYD_AUTH_HEADER];

  // Remove the Authorization header (already validated, don't pass to ttyd)
  delete options.headers["authorization"];

  // Set the trusted auth header for ttyd
  options.headers[TTYD_AUTH_HEADER] = TTYD_AUTH_VALUE;

  // Fix host header for internal request
  options.headers["host"] = `127.0.0.1:${TTYD_INTERNAL_PORT}`;

  const proxyReq = http.request(options, (proxyRes) => {
    clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(clientRes);
  });

  proxyReq.on("error", (err) => {
    console.error(`[ttyd-auth-proxy] Proxy error: ${err.message}`);
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { "Content-Type": "text/plain" });
    }
    clientRes.end("Bad Gateway");
  });

  clientReq.pipe(proxyReq);
}

/**
 * Forward WebSocket upgrade to ttyd.
 */
function forwardWebSocketUpgrade(clientReq, clientSocket, head) {
  const options = {
    hostname: "127.0.0.1",
    port: TTYD_INTERNAL_PORT,
    path: clientReq.url,
    method: "GET",
    headers: { ...clientReq.headers },
  };

  // Remove any client-supplied auth header
  delete options.headers[TTYD_AUTH_HEADER.toLowerCase()];
  delete options.headers[TTYD_AUTH_HEADER];
  delete options.headers["authorization"];

  // Set the trusted auth header
  options.headers[TTYD_AUTH_HEADER] = TTYD_AUTH_VALUE;
  options.headers["host"] = `127.0.0.1:${TTYD_INTERNAL_PORT}`;

  const proxyReq = http.request(options);

  proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
    // Send the upgrade response to the client
    let response = `HTTP/1.1 101 Switching Protocols\r\n`;
    for (const [key, value] of Object.entries(proxyRes.headers)) {
      if (Array.isArray(value)) {
        for (const v of value) {
          response += `${key}: ${v}\r\n`;
        }
      } else {
        response += `${key}: ${value}\r\n`;
      }
    }
    response += "\r\n";

    clientSocket.write(response);
    if (proxyHead.length > 0) {
      clientSocket.write(proxyHead);
    }
    if (head.length > 0) {
      proxySocket.write(head);
    }

    // Pipe data both ways
    proxySocket.pipe(clientSocket);
    clientSocket.pipe(proxySocket);

    proxySocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => proxySocket.destroy());
  });

  proxyReq.on("error", (err) => {
    console.error(`[ttyd-auth-proxy] WebSocket proxy error: ${err.message}`);
    clientSocket.destroy();
  });

  proxyReq.end();
}

// Create the proxy server
const server = http.createServer((req, res) => {
  // Validate Origin for CSRF protection
  const origin = req.headers["origin"];
  if (!validateOrigin(origin, req.headers["host"])) {
    console.error(`[ttyd-auth-proxy] Origin rejected: ${origin} (Host: ${req.headers["host"]})`);
    return send403(res, "Origin not allowed");
  }

  // Validate Basic auth
  const authHeader = req.headers["authorization"];
  if (!validateBasicAuth(authHeader)) {
    return send401(res);
  }

  // Forward to ttyd
  forwardHttpRequest(req, res);
});

// Handle WebSocket upgrades
server.on("upgrade", (req, socket, head) => {
  // Validate Origin
  const origin = req.headers["origin"];
  if (!validateOrigin(origin, req.headers["host"])) {
    console.error(`[ttyd-auth-proxy] WebSocket Origin rejected: ${origin} (Host: ${req.headers["host"]})`);
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  // Validate Basic auth
  const authHeader = req.headers["authorization"];
  if (!validateBasicAuth(authHeader)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="wp-dev terminal"\r\n\r\n');
    socket.destroy();
    return;
  }

  // Forward to ttyd
  forwardWebSocketUpgrade(req, socket, head);
});

server.listen(LISTEN_PORT, "0.0.0.0", () => {
  console.log(`[ttyd-auth-proxy] Listening on 0.0.0.0:${LISTEN_PORT}, forwarding to ttyd at 127.0.0.1:${TTYD_INTERNAL_PORT}`);
});

server.on("error", (err) => {
  console.error(`[ttyd-auth-proxy] Server error: ${err.message}`);
  process.exit(1);
});
