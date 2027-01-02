/**
 * The engines of a kept provider package as its row in the server store holds them (`provider_packages`, docs/STORAGE.md):
 * `[{ "id", "name", "products" }]`, JSON text, for a page that names an engine whose package is not running. They are
 * taken from the package's own manifest, which the installer's report hands over, the name its `displayName` and the
 * products those of its `compatibility`, each once, in the manifest's order.
 * Pure: it reads no file and runs no package code.
 */
import { decodeJson } from "@/lib/provider-host/provider-artifact";
import { isJsonObject } from "./document-forms";

/** One engine of a kept package. */
export interface KeptEngine {
  readonly id: string;
  readonly name: string;
  readonly products: readonly string[];
}

const KEYS = "id,name,products";

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function isKeptEngine(value: unknown): value is KeptEngine {
  if (!isJsonObject(value) || Object.keys(value).join() !== KEYS) return false;
  return isText(value.id) && isText(value.name) && Array.isArray(value.products) && value.products.every(isText);
}

/** The engines `text` holds, at least one, or null for any other text. */
export function readKeptEngines(text: string): readonly KeptEngine[] | null {
  const engines = decodeJson(Buffer.from(text))?.value;
  return Array.isArray(engines) && engines.length > 0 && engines.every(isKeptEngine) ? engines : null;
}

/** The text for the package whose manifest is `manifest`, Base64 as the report holds it; null where that names none. */
export function keptEnginesText(manifest: string): string | null {
  const value = decodeJson(Buffer.from(manifest, "base64"))?.value;
  if (!isJsonObject(value) || !Array.isArray(value.engines) || !Array.isArray(value.compatibility)) return null;
  const entries = value.compatibility.filter(isJsonObject);
  const engines = value.engines.filter(isJsonObject).map(({ id, displayName }) => ({
    id,
    name: displayName,
    products: [...new Set(entries.filter(({ engine }) => engine === id).map(({ product }) => product))],
  }));
  const text = JSON.stringify(engines);
  return readKeptEngines(text) === null ? null : text;
}
