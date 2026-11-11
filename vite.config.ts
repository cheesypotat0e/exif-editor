import { createReadStream } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { CODEC_ASSETS } from "./scripts/codec-assets.mjs";

const proxyConfig = {
  "/api/proxy/apple": {
    target: "https://developer.apple.com",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api\/proxy\/apple/, "/news/releases/"),
    headers: {
      "User-Agent": "exif-editor/0.1",
    },
  },
  "/api/proxy/samsung": {
    target: "https://doc.samsungmobile.com",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api\/proxy\/samsung/, "/SM-S928B/029279240224/eng.html"),
    headers: {
      "User-Agent": "exif-editor/0.1",
    },
  },
  "/api/proxy/google": {
    target: "https://play.google.com",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api\/proxy\/google/, "/store/apps/details?id=com.google.android.GoogleCamera&hl=en"),
    headers: {
      "User-Agent": "Mozilla/5.0",
    },
  },
};

/** In dev, serve the HEIC codec files from node_modules at the URLs the production build uses. */
function serveHeicCodecs(): Plugin {
  return {
    name: "serve-heic-codecs",
    configureServer(server) {
      server.middlewares.use("/codecs", (request, response, next) => {
        const name = (request.url ?? "").split("?")[0].replace(/^\//, "");
        const asset = CODEC_ASSETS.find((candidate) => candidate.url === name);
        if (!asset) {
          next();
          return;
        }
        response.setHeader(
          "Content-Type",
          name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/plain; charset=utf-8",
        );
        createReadStream(asset.file).pipe(response);
      });
    },
  };
}

export default defineConfig({
  plugins: [viteSingleFile(), serveHeicCodecs()],
  server: {
    proxy: proxyConfig,
  },
  preview: {
    proxy: proxyConfig,
  },
});
