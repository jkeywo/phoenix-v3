import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { createSignallingServer } from "./server.mjs";

async function connect(url, hello) {
	const socket = new WebSocket(url);
	await once(socket, "open");
	const ready = once(socket, "message");
	socket.send(JSON.stringify(hello));
	return { socket, ready: JSON.parse((await ready)[0]) };
}
test("shared ingress preserves V3 and separates signed V4 sessions", { timeout: 10000 }, async () => {
	const app = createSignallingServer({
		host: "0.0.0.0",
		tlsProxy: true,
		port: 0,
	});
	const { port } = await app.listen();
	const url = `http://127.0.0.1:${port}`;
	try {
		assert.equal(await (await fetch(url + "/health")).text(), "Phoenix V3 signalling\n");
		assert.equal((await fetch(url + "/v4", { redirect: "manual" })).headers.get("location"), "/v4/");
		const page = await fetch(url + "/v4/");
		assert.equal(page.status, 200);
		assert.equal(page.headers.get("cross-origin-embedder-policy"), "require-corp");
		assert.match(await page.text(), /Phoenix V4 foundation prototype/);
		const a = await connect(url.replace("http", "ws") + "/phoenix", {
			schema: 1,
			op: "hello",
			room: "same-room",
			peer: "one",
		});
		const b = await connect(url.replace("http", "ws") + "/phoenix", {
			schema: 1,
			op: "hello",
			room: "same-room",
			peer: "two",
		});
		const received = once(b.socket, "message");
		a.socket.send(
			JSON.stringify({
				schema: 1,
				op: "relay",
				to: "two",
				data: "v3 preserved",
			}),
		);
		assert.equal(JSON.parse((await received)[0]).data, "v3 preserved");
		const session = await (
			await fetch(url + "/v4/api/sessions", {
				method: "POST",
				body: JSON.stringify({ hosts: [1, 2] }),
			})
		).json();
		const c = await connect(url.replace("http", "ws") + "/v4/peer", {
			type: "hello",
			room: session.room,
			peer: 1,
			port: 9001,
			token: session.hosts[0].token,
		});
		const d = await connect(url.replace("http", "ws") + "/v4/peer", {
			type: "hello",
			room: session.room,
			peer: 2,
			port: 9001,
			token: session.hosts[1].token,
		});
		assert.equal(c.ready.type, "ready");
		const packet = once(d.socket, "message");
		c.socket.send(JSON.stringify({ type: "packet", to: 2, port: 9001, payload: "YWJj" }));
		assert.equal(JSON.parse((await packet)[0]).from, 1);
		const health = await (await fetch(url + "/v4/health")).json();
		assert.equal(health.peers, 2);
		assert.equal((await fetch(url + "/v4/qr?code=" + session.room)).headers.get("content-type"), "image/svg+xml");
		const png = await fetch(url + "/v4/qr?code=" + session.room + "&format=png");
		assert.equal(png.headers.get("content-type"), "image/png");
		assert.deepEqual([...new Uint8Array(await png.arrayBuffer()).slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
		assert.equal((await fetch(url + "/v4/..%2Fpackage.json")).status, 404);
	} finally {
		await app.close();
	}
});

import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { brotliCompressSync } from "node:zlib";
import { reconstructWasm } from "./v4/wasm-reconstruct.mjs";
const sha = (data) => createHash("sha256").update(data).digest("hex");
async function fixture(root, name, base, old, target) {
 const path = join(root, name);
 await writeFile(path + ".recipe.json.br", brotliCompressSync(Buffer.from(JSON.stringify({schema:2,base,baseSha256:sha(old),targetSha256:sha(target),targetBytes:target.length,commands:[[0,target.length,0]]}))));
 await writeFile(path + ".difference.br", brotliCompressSync(Buffer.alloc(0)));
 await writeFile(path + ".extra.br", brotliCompressSync(target));
 return path;
}
test("cold delta install resolves later-sorting bases and rejects dependency cycles", async () => {
 const root = await mkdtemp(join(tmpdir(), "phoenix-delta-"));
 try {
  const first=Buffer.from("base"), second=Buffer.from("middle"), final=Buffer.from("final");
  await writeFile(join(root,"z.wasm.br"),brotliCompressSync(first));
  await fixture(root,"f.wasm","z.wasm",first,second);
  const path=await fixture(root,"e.wasm","f.wasm",second,final);
  assert.equal(await reconstructWasm(path,root),true);
  assert.deepEqual(await readFile(path),final);
  const cycle=await fixture(root,"a.wasm","b.wasm",first,second);
  await fixture(root,"b.wasm","a.wasm",second,first);
  await assert.rejects(reconstructWasm(cycle,root),/Cyclic/);
 } finally { await rm(root,{recursive:true,force:true}); }
});
test("All Stations Engage Pages clients can host, join and share an invite", async () => {
    const app = createSignallingServer({ host: "127.0.0.1", tlsProxy: true, port: 0 });
    const { port } = await app.listen();
    const base = `http://127.0.0.1:${port}/v4`;
    const origin = "https://jkeywo.github.io";
    const game = "all-stations-engage";
    const api = base + "/ase/api/lobbies/";
    const headers = { Origin: origin, "Content-Type": "application/json" };
    const post = async (action, payload) => {
        const r = await fetch(api + action, { method: "POST", headers, body: JSON.stringify(payload) });
        assert.equal(r.headers.get("access-control-allow-origin"), origin);
        assert.equal(r.status, 200);
        return r.json();
    };
    try {
        const catalog = await (await fetch(base + "/api/lobby-games")).json();
        assert.equal(catalog[game].title, "All Stations Engage");
        assert.equal(catalog[game].requireAllReady, true);
        const duel = await post("create", { game, fit: "test-duel", design: "cruiser" });
        assert.equal(duel.state.shipDesign, "Cruiser");
        assert.equal(duel.state.ships[0].design, "cruiser");
        assert.deepEqual(duel.state.designChoices, ["Cruiser", "Gunship"]);
        const gunship = await post("design", {
            code: duel.state.code, participant: duel.participant, design: "Gunship",
        });
        assert.equal(gunship.state.selectedDesign, "Gunship");
        assert.deepEqual(gunship.state.stations.filter(s => s.ship === 1).map(s => s.id),
            ["helm", "support", "navigation"]);
        const preflight = await fetch(api + "create", { method: "OPTIONS", headers });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get("access-control-allow-methods"), "POST");
        const other = await fetch(api + "create", { method: "OPTIONS", headers: { Origin: "https://other.example" } });
        assert.equal(other.headers.get("access-control-allow-origin"), null);
        assert.equal((await fetch(base + "/ase/api/sessions", { headers })).status, 404);
        const host = await post("create", { game, design: "gunship" });
        assert.equal(host.state.shipDesign, "Gunship");
        assert.equal(host.state.choosingPlayers, 0);
        assert.equal(host.state.playing, false);
        const { code } = host.state;
        const playing = await post("play", { code, participant: host.participant, playing: true });
        assert.equal(playing.state.playing, true);
        const guest = await post("join", { game, code });
        assert.equal(guest.state.choosingPlayers, 2);
        assert.equal(guest.state.connectedPlayers, 2);
        assert.equal(guest.state.host, false);
        const status = await post("status", { code, participant: host.participant });
        assert.equal(status.state.connectedPlayers, 2);
        const matrix = await fetch(base + `/ase/qr?game=${game}&format=matrix&code=${code}`, { headers });
        assert.equal(matrix.headers.get("access-control-allow-origin"), origin);
        assert.match(await matrix.text(), /^[01]+$/);
        const play = await fetch(base + `/play/${game}?join=${code}`, { redirect: "manual" });
        const target = new URL(play.headers.get("location"));
        assert.equal(target.origin + target.pathname, origin + "/project-phoenix-v4/");
        assert.equal(target.searchParams.get("args"), "-BridgeInvite=" + code);
        const pilot = { code: duel.state.code, participant: duel.participant };
        await post("select", { ...pilot, station: "helm", rating: 2 });
        let started = await post("ready", { ...pilot, ready: true });
        for (let poll = 0; !started.state.launch && poll < 7; ++poll) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            started = await post("status", pilot);
        }
        assert.deepEqual(started.state.launch.designs, ["gunship"]);
        const live = await post("live", pilot);
        assert.equal(live.crew[0].station, "helm");
        assert.equal((await post("live", { ...pilot, end: true })).ended, true);
    } finally {
        await app.close();
    }
});
