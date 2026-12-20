import profiles from "./game-maps.json" with { type: "json" };

const { launch, ...catalog } = profiles["all-stations-engage"];
export const games = { "all-stations-engage": catalog };
export const launchProfiles = { "all-stations-engage": launch };
