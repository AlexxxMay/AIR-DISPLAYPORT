#!/usr/bin/env node
/**
 * Development-only preview server.
 *
 * Serves ui/dist/desktop with a mock of the Electron preload so the panel can
 * be inspected in any browser (and so the Android bundle can be smoke-tested)
 * without building Electron or owning a second device.
 *
 *   node scripts/dev/preview-server.mjs        # http://localhost:5173
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const dist = path.join(root, "ui", "dist", "desktop");
const PORT = Number(process.env.PORT ?? 5173);

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

http
  .createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    let file;
    if (url === "/" || url === "/index.html") {
      // Inject the mock bridge before the app bundle and drop the CSP so the
      // mock can be evaluated as an inline-ish script from the same origin.
      const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
      const withMock = html
        .replace('<meta http-equiv="Content-Security-Policy"', '<meta data-disabled-csp="')
        .replace(
          '<script src="./app.js"></script>',
          '<script src="./mock-air.js"></script>\n    <script src="./app.js"></script>',
        );
      res.writeHead(200, { "content-type": types[".html"], "cache-control": "no-store" });
      res.end(withMock);
      return;
    }
    file = url === "/mock-air.js" ? path.join(here, "mock-air.js") : path.join(dist, url);
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(200, {
        "content-type": types[path.extname(file)] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(data);
    });
  })
  .listen(PORT, "0.0.0.0", () => {
    console.log(`AIR-DISPLAYPORT preview: http://localhost:${PORT}`);
    console.log("mock bridge: 2 fake phones, working pairing code, fake 720p stream stats");
  });
