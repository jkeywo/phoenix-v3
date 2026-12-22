import { randomBytes, randomInt } from "node:crypto";
import { games, launchProfiles } from "./game-profiles.mjs";

export { games };

const alphabet = "ABCDEFGHKLMNPQRSTUVWXYZ123456789";
const joinCodePattern = new RegExp(`^[${alphabet}]{6}$`);
export function normalizeLobbyCode(value) {
    const code = typeof value === "string" ? value.trim().toUpperCase() : "";
    return joinCodePattern.test(code) ? code : null;
}

const sessionLifetime = 24 * 60 * 60 * 1000;
const presenceTimeout = 4500;
const maxLobbies = 1000;
const maxPlayers = 24;
// Matches PhoenixBridge::MaxScenarioSnapshotBytes. The outer request may
// escape each byte of raw mission JSON once, plus the lobby metadata fields.
const maxSnapshotBytes = 8 * 1024 * 1024;
const maxLobbyRequestBytes = 4096;
const maxCreateBytes = 2 * maxSnapshotBytes + maxLobbyRequestBytes;
// Keep the aggregate retained-snapshot allowance from the 1 MiB limit.
const maxRetainedSnapshotBytes = maxLobbies * 1024 * 1024;

class LobbyError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function createLobbyApi({ createRoom, issueStation, issueGm, closeRoom = () => {}, hostOnline = () => true, now = Date.now, stationCatalog = {} }) {
    const lobbies = new Map();
    const crewFor = (players, ship) => players.flatMap(player =>
        [...player.seats.values()].filter(seat => seat.ship === ship));

    // Slot zero belongs to the scenario and never grants a vessel controller.
    const scenarioStations = { gm: { name: "Game Master", maximumStars: 1 } };
    function canStaffScenario(lobby, player) {
        return games[lobby.game].gmStation && player.host === 1 && Array.isArray(player.monitors);
    }

    function ownedKey(body, player) {
        // An unaddressed action is unambiguous only for a single station.
        if (body.station === undefined && body.ship === undefined && player.seats.size === 1)
            return player.seats.keys().next().value;
        const ship = body.ship ?? (player.host || 1);
        if (![0, 1, 2].includes(ship) || typeof body.station !== "string")
            throw new LobbyError(409, "Choose a station.");
        return ship + ":" + body.station;
    }

    function stationsFor(lobby, ship) {
        if (ship === 0) return scenarioStations;
        const design = lobby.designs?.[ship - 1];
        return lobby.designStations?.[design] ?? (ship === 2 && lobby.secondStations || lobby.stations);
    }

    function removePlayer(lobby, id, player) {
        lobby.players.delete(id);
        if (player.host || player.seats.size) lobby.startsAt = undefined;
        if (player.host === 2) {
            for (const remaining of lobby.players.values()) {
                for (const [key, seat] of remaining.seats) {
                    if (seat.ship === 2) remaining.seats.delete(key);
                }
            }
        }
    }

    function expirePlayers(lobby, time) {
        if (lobby.started) return;
        for (const [id, player] of lobby.players) {
            if (time - player.lastSeen >= presenceTimeout) {
                removePlayer(lobby, id, player);
            }
        }
    }

    function isPlaying(player) {
        return !player.host || player.playing || player.seats.size > 0;
    }

    function isReady(player) {
        if (player.gm) return player.gmReady;
        return player.seats.size > 0 && [...player.seats.values()].every(seat => seat.ready);
    }

    function maintain(lobby, time) {
        if (lobby.started) return;
        const players = [...lobby.players.values()];
        const hosts = players.filter(player => player.host).sort((a, b) => a.host - b.host);

        const ready = hosts.some(host => host.host === 1) &&
            (!lobby.requiresSecond || hosts.length === 2) &&
            players.every(p => lobby.requireAllReady ? !isPlaying(p) || isReady(p) : !p.seats.size || isReady(p)) &&
            hosts.every(host => crewFor(players, host.host).length || host.observing);
        if (!ready) lobby.startsAt = undefined;
        else if (lobby.startsAt === undefined) lobby.startsAt = time + 5000;
        else if (time >= lobby.startsAt) {
            lobby.roster = hosts.map(host => host.host);
            lobby.session = createRoom(lobby.expires, lobby.roster);
            for (const player of players) {
                if (player.host) player.connection = lobby.session.hosts?.find(host => host.peer === player.host) ?? lobby.session.host;
                else if (player.gm) player.connection = issueGm(lobby.session.room);
                else if (player.seats.size) {
                    const seat = player.seats.values().next().value;
                    player.connection = issueStation(lobby.session.room, seat.station, seat.rating, seat.ship);
                }
            }
            lobby.started = true;
            lobby.joinOpen = true;
            lobby.revision = 1;
            lobby.applied = new Map();
            lobby.startsAt = undefined;
        }
    }

    function addPlayer(lobby, host, name, time, monitors) {
        const id = randomBytes(24).toString("base64url");
        const player = { host, name, lastSeen: time, seats: new Map(), observing: false, desktop: !!monitors, monitors: host ? monitors : undefined };
        lobby.players.set(id, player);
        return [id, player];
    }

    function view(lobby, player, time) {
        const players = [...lobby.players.values()];
        const ships = [1, ...(players.some(entry => entry.host === 2) || lobby.requiresSecond ? [2] : [])];
        const slots = player.host ? [player.host] : [...ships];
        if (canStaffScenario(lobby, player)) slots.unshift(0);
        const participants = lobby.requireAllReady ? players.filter(isPlaying) : players;
        const seat = [...player.seats.values()].find(row => row.ship);
        const waitingForHost = lobby.started && !player.host && !player.gm && Boolean(player.connection && seat) &&
            (!hostOnline(lobby.session.room, seat.ship) || (player.pendingRevision &&
                lobby.roster.some(slot => (lobby.applied.get(slot) ?? 0) < player.pendingRevision)));
        const designLabel = id => games[lobby.game].designLabels?.[id] ?? id;
        return {
            code: lobby.code, game: lobby.game, fit: lobby.fit,
            fleet: ships.length > 1, connectedPlayers: participants.length,
            ...(lobby.requireAllReady ? {
                playing: Boolean(player.playing),
                choosingPlayers: participants.filter(p => !p.gm && !p.seats.size).length,
                emptyShips: ships.filter(ship => players.some(p => p.host === ship && !p.observing) &&
                    !crewFor(players, ship).length),
                shipDesign: player.host ? designLabel(lobby.designs?.[player.host - 1]) : undefined,
            } : {}),
            ...(lobby.designs ? {
                ships: ships.map(ship => ({
                    ship, design: lobby.designs[ship - 1],
                    hosted: players.some(entry => entry.host === ship),
                })),
            } : {}),
            readyPlayers: participants.filter(p => (lobby.requireAllReady || p.seats.size) ? isReady(p) : p.observing).length,
            ...(lobby.designs && player.host && !lobby.saved ? {
                designChoices: lobby.designChoices[player.host - 1].map(designLabel),
                selectedDesign: designLabel(lobby.designs[player.host - 1]),
            } : {}),
            host: Boolean(player.host), hostShip: player.host || null, station: seat?.station ?? null,
            ship: seat?.ship ?? null, rating: seat?.rating ?? 3, monitors: player.monitors,
            late: Boolean(player.late), canFollow: Boolean(!lobby.started && issueGm && !player.seats.size && !player.host && !players.some(other => other.gm)),
            following: Boolean(player.gm), gmStation: Boolean(games[lobby.game].gmStation),
            canHostShip: Boolean(!lobby.started && !player.gm && lobby.secondShip && (!lobby.saved || lobby.requiresSecond) &&
                !player.host && !players.some(entry => entry.host === 2)),
            missingHost: lobby.requiresSecond && !players.some(entry => entry.host === 2),
            ready: isReady(player), observing: player.observing, started: lobby.started,
            waitingForHost,
            canObserve: Boolean(player.host && !crewFor(players, player.host).length),
            countdown: lobby.startsAt === undefined ? null : Math.max(0, Math.ceil((lobby.startsAt - time) / 1000)),
            stations: slots.flatMap(ship => Object.entries(stationsFor(lobby, ship)).map(([id, definition]) => {
                const name = definition.name ?? definition;
                const maximumStars = definition.maximumStars ?? 3;
                const key = `${ship}:${id}`;
                const owner = players.find(entry => entry.seats.has(key));
                const assignment = owner?.seats.get(key);
                return { id, name, ship, maximumStars, mine: owner === player, occupant: player.late && assignment?.away ? null : owner?.name ?? null, rating: assignment?.rating ?? null,
                    ready: assignment?.ready ?? false,
                    ...(owner === player ? { order: [...player.seats.keys()].indexOf(key),
                        roster: lobby.designs?.[ship - 1] ?? lobby.fit } : {}), monitor: owner === player ? assignment?.monitor ?? null : undefined };
            })),
            launch: waitingForHost || (!player.host && !player.gm && !seat) ? undefined : player.connection && {
                room: lobby.session.room, ...player.connection, host: Boolean(player.host || player.gm), roster: lobby.roster,
                ...(lobby.designs ? { designs: lobby.roster.map(slot => lobby.designs[slot - 1]) } : {}),
                ...(players.some(other => other.gm) && (player.host || player.gm) ? { gmPeer: 99 } : {}),
                ship: player.gm ? 0 : player.host || seat?.ship, station: seat?.station ?? null, rating: seat?.rating ?? null,
                saved: lobby.saved, snapshot: player.host || player.gm ? lobby.snapshot : undefined,
                displays: [...player.seats.values()].filter(seat => seat.monitor)
                    .map(({ station, monitor }) => ({ station, monitor })),
                crew: player.host || player.gm ? players.flatMap(entry => [...entry.seats.values()].filter(row => row.ship).map(assignment => ({
                    peer: entry.connection.peer, station: assignment.station, rating: assignment.rating,
                    ...(lobby.roster.length > 1 ? { ship: assignment.ship } : {}),
                }))) : undefined,
            },
        };
    }

    function dispatch(action, body, time) {
        if (action === "create") {
            for (const [code, lobby] of lobbies) {
                if (time >= lobby.expires || (!lobby.started && time - lobby.created >= presenceTimeout &&
                    ![...lobby.players.values()].some(player => player.host && time - player.lastSeen < presenceTimeout))) {
                    lobbies.delete(code);
                }
            }
            if (lobbies.size >= maxLobbies) throw new LobbyError(503, "The lobby service is full.");
            const game = typeof body.game === "string" && Object.hasOwn(games, body.game) && games[body.game];
            const fit = body.fit === undefined && game?.fits && Object.hasOwn(game.fits, "") ? "" : body.fit;
            if (!game || (game.fits && (typeof fit !== "string" || !Object.hasOwn(game.fits, fit)))) {
                throw new LobbyError(400, "Select a supported game and ship fit.");
            }
            let code;
            do {
                code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
            } while (lobbies.has(code));
            const secondShipFits = launchProfiles[body.game].secondShipFits;
            const secondShip = game.secondShip && (!secondShipFits || secondShipFits.includes(fit));
            const snapshotBytes = typeof body.snapshot === "string" ? Buffer.byteLength(body.snapshot) : 0;
            if (body.snapshot !== undefined && (!secondShip || snapshotBytes === 0 ||
                snapshotBytes > maxSnapshotBytes || body.snapshot.includes("\0") || body.saved !== true)) {
                throw new LobbyError(400, "Invalid shared save.");
            }
            if (snapshotBytes) {
                let retainedBytes = snapshotBytes;
                for (const lobby of lobbies.values()) retainedBytes += lobby.snapshotBytes;
                if (retainedBytes > maxRetainedSnapshotBytes)
                    throw new LobbyError(503, "The lobby service is full.");
            }
            if (body.twoShips && !body.snapshot)
                throw new LobbyError(400, "A two-ship lobby needs the shared starting save.");
            const lobby = {
                code, game: body.game, fit: game.fits ? fit : null, created: time,
                expires: time + sessionLifetime, players: new Map(), started: false, nextPlayer: 1,
                requireAllReady: game.requireAllReady === true,
                saved: body.saved === true, snapshot: body.snapshot, snapshotBytes, secondShip, requiresSecond: secondShip && body.twoShips === true,
                stations: stationCatalog[body.game]?.[fit] ?? stationCatalog[body.game]?.default ?? game.stationCatalog?.[fit] ?? game.stations,
                secondStations: game.secondStationCatalog?.[fit],
                designChoices: game.hostDesigns?.[fit],
                designStations: stationCatalog[body.game]?.[fit] ? undefined : game.designStations,
                designs: game.hostDesigns?.[fit]?.map(choices => choices[0]),
            };
            if (body.design !== undefined) {
                if (lobby.saved || !lobby.designChoices?.[0]?.includes(body.design))
                    throw new LobbyError(400, "Choose an available starting ship for this mission.");
                lobby.designs[0] = body.design;
            }
            if (lobby.designs && lobby.saved) {
                // Single-host saves stay on the host. Only the validated design list travels to the lobby.
                let designs = body.hostDesigns;
                if (body.snapshot) {
                    try { designs = JSON.parse(body.snapshot).hostDesigns ?? designs; }
                    catch { throw new LobbyError(400, "Invalid shared save."); }
                }
                if (designs !== undefined) {
                    if (!Array.isArray(designs) || designs.length !== (lobby.requiresSecond ? 2 : 1) ||
                        !designs.every((design, index) => lobby.designChoices[index].includes(design))) {
                        throw new LobbyError(400, "Saved ship selection is unavailable.");
                    }
                    designs.forEach((design, index) => { lobby.designs[index] = design; });
                }
            }
            const [participant, host] = addPlayer(lobby, 1, "Host", time, body.monitors === true ? [] : undefined);
            lobbies.set(code, lobby);
            return { participant, state: view(lobby, host, time) };
        }

        const code = normalizeLobbyCode(body.code);
        if (!code) {
            throw new LobbyError(400, "Enter a six-character join code.");
        }
        const lobby = lobbies.get(code);
        if (!lobby || time >= lobby.expires) throw new LobbyError(404, "Join code is invalid or expired.");
        expirePlayers(lobby, time);
        if (!lobby.started && ![...lobby.players.values()].some(entry => entry.host === 1)) {
            lobbies.delete(code);
            throw new LobbyError(410, "The host left the lobby.");
        }
        // Apply a leave, unready or selection before evaluating the deadline.
        // Presence expiry and start still use the same authoritative clock.
        if (action === "join") maintain(lobby, time);
        if (action === "join") {
            if (lobby.game !== body.game) throw new LobbyError(409, `This code is for ${games[lobby.game].title}.`);
            if (lobby.started && !lobby.joinOpen) throw new LobbyError(409, "Joining is closed.");
            if (lobby.started) {
                for (const [id, member] of lobby.players) {
                    if (!member.host && !member.gm && !member.seats.size && time - member.lastSeen > 30000) lobby.players.delete(id);
                }
            }
            if (lobby.players.size >= maxPlayers) throw new LobbyError(409, "This lobby is full.");
            const [participant, player] = addPlayer(lobby, 0, `Player ${lobby.nextPlayer++}`, time, body.monitors === true ? [] : undefined);
            if (lobby.requireAllReady) lobby.startsAt = undefined;
            player.late = lobby.started;
            return { participant, state: view(lobby, player, time) };
        }

        const player = lobby.players.get(body.participant);
        if (!player) {
            throw new LobbyError(410, "Your lobby connection expired. Return to the main menu to rejoin.");
        }
        player.lastSeen = time;
        if (lobby.started && action === "live" && player.connection) {
            if (lobby.ended) return { ended: true };
            if (!player.host && !player.gm && !player.seats.size) {
                player.late = true;
                return { displaced: true, joinOpen: lobby.joinOpen, state: view(lobby, player, time) };
            }
            if (body.end === true || body.joinOpen !== undefined) {
                if (!player.host) throw new LobbyError(403, "Only a host can manage the mission.");
                if (body.end === true) {
                    lobby.ended = true;
                    lobby.joinOpen = false;
                    closeRoom(lobby.session.room);
                    return { ended: true };
                }
                if (typeof body.joinOpen !== "boolean") throw new LobbyError(400, "Expected a joining choice.");
                lobby.joinOpen = body.joinOpen;
            }
            if (body.away !== undefined) {
                const seat = player.seats.get(ownedKey(body, player));
                if (!seat || !seat.ship || typeof body.away !== "boolean")
                    throw new LobbyError(409, "You no longer hold that station.");
                seat.away = body.away;
            }
            if (player.host && body.applied === lobby.revision) lobby.applied.set(player.host, lobby.revision);
            return {
                joinOpen: lobby.joinOpen, revision: lobby.revision,
                crew: (player.host || player.gm) && body.applied !== lobby.revision ? [...lobby.players.values()].flatMap(entry =>
                    [...entry.seats.values()].filter(row => row.ship).map(({ ship, station, rating }) =>
                        ({ ship, station, rating, peer: entry.connection.peer }))) : undefined,
            };
        }
        if (lobby.ended) throw new LobbyError(410, "The mission has ended.");
        if (lobby.started && !player.host && !player.gm && !player.connection && !player.seats.size) {
            player.late = true;
        }
        if (action === "status") {
            maintain(lobby, time);
            return { state: view(lobby, player, time) };
        }
        if (lobby.started && !(player.late && !player.seats.size &&
            (action === "leave" || (action === "select" && lobby.joinOpen)))) {
            throw new LobbyError(409, "Joining is closed or you already have a station.");
        }

        switch (action) {
            case "play":
                if (!lobby.requireAllReady || !player.host || typeof body.playing !== "boolean")
                    throw new LobbyError(409, "Only a viewscreen can switch to station selection.");
                player.playing = body.playing;
                break;
            case "change-ship":
                if (!lobby.requireAllReady || player.host)
                    throw new LobbyError(409, "Only a guest can change ships.");
                player.seats.clear();
                player.gm = false;
                player.gmReady = false;
                lobby.startsAt = undefined;
                break;
            case "follow":
                if (!issueGm || player.host || player.seats.size || [...lobby.players.values()].some(other => other.gm && other !== player))
                    throw new LobbyError(409, "The shipless GM role is unavailable.");
                player.gm = !player.gm;
                player.gmReady = false;
                break;
            case "design": {
                const choices = lobby.designChoices?.[player.host - 1];
                const design = choices?.find(id => id === body.design ||
                    (typeof body.design === "string" && games[lobby.game].designLabels?.[id] === body.design));
                if (lobby.saved || !design) throw new LobbyError(409, "Choose a ship available at this start.");
                if (lobby.designs[player.host - 1] !== design) {
                    lobby.designs[player.host - 1] = design;
                    lobby.startsAt = undefined;
                    for (const member of lobby.players.values()) {
                        if (member.host === player.host || [...member.seats.values()].some(seat => seat.ship === player.host)) {
                            member.observing = false;
                            const available = stationsFor(lobby, player.host);
                            for (const [key, seat] of member.seats) {
                                if (seat.ship !== player.host) continue;
                                if (!Object.hasOwn(available, seat.station)) member.seats.delete(key);
                                else {
                                    seat.rating = Math.min(seat.rating, available[seat.station].maximumStars ?? 3);
                                    seat.ready = false;
                                }
                            }
                        }
                    }
                }
                break;
            }
            case "host-ship":
                if (!lobby.secondShip || player.host || player.gm || [...lobby.players.values()].some(entry => entry.host === 2)) {
                    throw new LobbyError(409, "The second ship is unavailable.");
                }
                if (lobby.saved && !lobby.requiresSecond)
                    throw new LobbyError(409, "This saved mission has one ship.");
                if (body.design !== undefined) {
                    if (lobby.saved || !lobby.designChoices?.[1]?.includes(body.design))
                        throw new LobbyError(409, "Choose an available design for the second ship.");
                    lobby.designs[1] = body.design;
                }
                player.host = 2;
                player.playing = false;
                if (player.desktop) player.monitors = [];
                player.seats.clear();
                lobby.startsAt = undefined;
                break;
            case "monitors": {
                if (!player.monitors || !Array.isArray(body.monitors) || !body.monitors.length ||
                    body.monitors.length > 32 || new Set(body.monitors).size !== body.monitors.length ||
                    !body.monitors.every(id => typeof id === "string" && /^[0-9a-f]{40}$/.test(id))) {
                    throw new LobbyError(400, "Invalid display list.");
                }
                const primary = player.monitors[0];
                player.monitors = body.monitors;
                for (const seat of player.seats.values()) {
                    const changedRole = primary && primary !== body.monitors[0] &&
                        (seat.monitor === primary || seat.monitor === body.monitors[0]);
                    if (!body.monitors.includes(seat.monitor) || changedRole) {
                        seat.monitor = null;
                        seat.ready = false;
                        lobby.startsAt = undefined;
                    }
                }
                break;
            }
            case "select": {
                if (player.gm) throw new LobbyError(409, "Leave the GM role before claiming a station.");
                const { station, rating, monitor } = body;
                const ship = body.ship ?? 1;
                const key = `${ship}:${station}`;
                const scenario = ship === 0 && canStaffScenario(lobby, player);
                const roster = stationsFor(lobby, ship);
                if (typeof station !== "string" || !Object.hasOwn(roster, station) || ![1, 2, 3].includes(rating)
                    || rating > (roster[station].maximumStars ?? 3)) {
                    throw new LobbyError(400, "Choose a station and one of its available ratings.");
                }
                if (!scenario && (![1, 2].includes(ship) || ![...lobby.players.values()].some(entry => entry.host === ship) ||
                    (player.host && player.host !== ship))) throw new LobbyError(409, "That ship is unavailable.");
                const owner = [...lobby.players.values()].find(entry => entry !== player && entry.seats.has(key));
                if (owner && !(lobby.started && owner.seats.get(key).away)) {
                    throw new LobbyError(409, "That station is occupied.");
                }
                const localDisplay = player.monitors;
                if (!localDisplay && monitor != null) throw new LobbyError(409, "Only a desktop host can assign displays.");
                if (localDisplay && ship && [...player.seats.values()].some(seat => seat.ship && seat.ship !== ship)) {
                    throw new LobbyError(409, "Release your stations before choosing another ship.");
                }
                if (localDisplay && (!localDisplay.includes(monitor) || [...player.seats.entries()].filter(
                    ([other, seat]) => other !== key && seat.monitor === monitor).length >= (localDisplay[0] === monitor ? 2 : 3))) {
                    throw new LobbyError(409, "Choose a display with an available station position.");
                }
                if (localDisplay && [...player.seats.entries()].some(([other, seat]) =>
                    other !== key && seat.monitor === monitor && (!ship || !seat.ship))) {
                    throw new LobbyError(409, "Choose a dedicated display for Game Master.");
                }
                if (lobby.started) {
                    const connection = issueStation(lobby.session.room, station, rating, ship);
                    owner?.seats.delete(key);
                    player.connection = connection;
                    player.pendingRevision = ++lobby.revision;
                    player.seats.set(key, { ship, station, rating, ready: true, monitor: null });
                    break;
                }
                const previous = player.seats.get(key);
                if (!previous || rating !== previous.rating || (localDisplay && monitor !== previous.monitor)) {
                    if (!localDisplay) player.seats.clear();
                    player.seats.set(key, { ship, station, rating, ready: false, monitor: localDisplay ? monitor : null });
                    lobby.startsAt = undefined;
                    for (const entry of lobby.players.values()) if (entry.host === ship) entry.observing = false;
                }
                break;
            }
            case "observe":
            case "ready": {
                if (typeof body.ready !== "boolean") throw new LobbyError(400, "Expected a readiness choice.");
                if (action === "ready" && lobby.requireAllReady && player.gm) {
                    player.gmReady = body.ready;
                    break;
                }
                if (action === "observe" || (!lobby.requireAllReady && !player.seats.size &&
                    body.station === undefined && body.ship === undefined)) {
                    if (!player.host || crewFor([...lobby.players.values()], player.host).length)
                        throw new LobbyError(409, "AI launch requires an empty ship.");
                    player.observing = body.ready;
                    if (lobby.requireAllReady && body.ready && !player.seats.size) player.playing = false;
                    break;
                }
                const seat = player.seats.get(ownedKey(body, player));
                if (!seat || (body.ready && player.monitors && !seat.monitor))
                    throw new LobbyError(409, "Select a station and display before getting ready.");
                seat.ready = body.ready;
                break;
            }
            case "release":
                if (!player.seats.delete(ownedKey(body, player))) throw new LobbyError(409, "You do not hold that station.");
                lobby.startsAt = undefined;
                break;
            case "leave":
                if (player.host === 1) lobbies.delete(code);
                else {
                    removePlayer(lobby, body.participant, player);
                    if (lobby.requireAllReady) maintain(lobby, time);
                }
                return {};
            default:
                throw new LobbyError(404, "Unknown lobby action.");
        }
        maintain(lobby, time);
        return { state: view(lobby, player, time) };
    }

    return async (request, response) => {
        function reply(status, body) {
            const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
            if (status === 413) headers.Connection = "close";
            response.writeHead(status, headers);
            response.end(JSON.stringify(body));
        }
        if (request.method !== "POST") return reply(405, { error: "Use POST for lobby requests." });
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
            return reply(415, { error: "Send lobby requests as JSON." });
        }
        try {
            const action = new URL(request.url, "http://localhost").pathname.slice("/api/lobbies/".length);
            const limit = action === "create" ? maxCreateBytes : maxLobbyRequestBytes;
            const chunks = [];
            let length = 0;
            for await (const chunk of request.iterator({ destroyOnReturn: false })) {
                length += chunk.length;
                if (length > limit) throw new LobbyError(413, "Lobby request is too large.");
                chunks.push(chunk);
            }
            let text;
            try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)); }
            catch { throw new SyntaxError(); }
            const body = JSON.parse(text);
            if (!body || typeof body !== "object" || Array.isArray(body)) throw new SyntaxError();
            reply(200, dispatch(action, body, now()));
        } catch (error) {
            if (error instanceof LobbyError) reply(error.status, { error: error.message });
            else if (error instanceof SyntaxError) reply(400, { error: "Invalid lobby request." });
            else reply(500, { error: "The lobby service could not complete that request." });
        }
    };
}
