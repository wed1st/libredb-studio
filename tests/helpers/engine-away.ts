/**
 * Two engines of installed packages as `GET /api/engines` names them in `unavailable`: one whose package was not loaded
 * and one that opens at the next start, for the tests of the places that list or pick a connection of one.
 */
import type { ClientCatalog, EngineAway } from "@/lib/catalog/client-catalog";

export const AWAY: EngineAway = {
  id: "acmeaway",
  name: "Acme Away",
  products: [],
  codes: ["not-loaded"],
  why: "not-loaded",
};
export const SOON: EngineAway = { id: "acmesoon", name: "Acme Soon", products: [], codes: ["waits"], why: "waits" };

/** What everybody reads of a connection of each, and what an administrator reads of the first. */
export const AWAY_FACT = "The provider package for Acme Away was not loaded when Studio started.";
export const AWAY_SENTENCE = `${AWAY_FACT} An administrator finds the reason under Admin, Engines.`;
export const SOON_SENTENCE = "Acme Soon is installed. It opens when Studio restarts.";

/** The titles of the notice and of the page that refuse each. */
export const AWAY_TITLE = "Provider package not loaded";
export const SOON_TITLE = "Opens after the restart";

/** `catalog` as a server answers it that has both. */
export function withAway(catalog: ClientCatalog): ClientCatalog {
  return { ...catalog, unavailable: [...catalog.unavailable, AWAY, SOON] };
}
