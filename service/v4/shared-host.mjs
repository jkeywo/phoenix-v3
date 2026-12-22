// Mount Phoenix V4 on V3's HTTP server without opening another listening port.
import { createService, gamePackagePaths } from "./server.mjs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { normalizeLobbyCode } from "./lobby.mjs";

const pages = new URL("https://jkeywo.github.io/project-phoenix-v4/");

export function createV4Mount({
	host,
	root = fileURLToPath(new URL("./public", import.meta.url)),
	token = process.env.PHOENIX_V4_HOST_KEY || "",
} = {}) {
	const app = createService({
		host,
		root,
		token,
		basePath: "/v4",
		gamePackages: gamePackagePaths(resolve(root, "game-builds")),
	});
	return {
		request(req, res) {
			if (req.url === "/v4") {
				res.writeHead(308, { Location: "/v4/" }).end();
				return true;
			}
			if (!req.url?.startsWith("/v4/")) return false;
			req.url = req.url.slice(3);
			if (req.url.startsWith("/play/all-stations-engage")) {
				const link = new URL(req.url, pages);
				if (/^\/play\/all-stations-engage\/?$/.test(link.pathname)) {
					const code = normalizeLobbyCode(link.searchParams.get("join"));
					const target = new URL(pages);
					if (code) target.searchParams.set("args", `-BridgeInvite=${code}`);
					res.writeHead(302, { Location: target.href, "Cache-Control": "no-store" }).end();
					return true;
				}
			}
			if (req.url.startsWith("/ase/")) {
				req.url = req.url.slice(4);
				const lobby = req.url.startsWith("/api/lobbies/");
				const qr =
					req.url.startsWith("/qr?") &&
					new URLSearchParams(req.url.slice(4)).get("game") === "all-stations-engage";
				if (!lobby && !qr) {
					res.writeHead(404).end();
					return true;
				}
				req.engage = true;
				res.setHeader("Vary", "Origin");
				if (req.headers.origin === pages.origin) {
					res.setHeader("Access-Control-Allow-Origin", pages.origin);
					if (req.method === "OPTIONS") {
						res.writeHead(204, {
							"Access-Control-Allow-Methods": lobby ? "POST" : "GET",
							"Access-Control-Allow-Headers": "Content-Type",
							"Access-Control-Max-Age": "600",
						}).end();
						return true;
					}
				}
			}
			app.server.emit("request", req, res);
			return true;
		},
		upgrade(req, socket, head) {
			if (!req.url?.startsWith("/v4/")) return false;
			req.url = req.url === "/v4/ase/peer" ? "/peer" : req.url.slice(3);
			app.server.emit("upgrade", req, socket, head);
			return true;
		},
		close: app.close,
	};
}
