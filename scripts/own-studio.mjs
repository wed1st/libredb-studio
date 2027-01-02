/**
 * What a build of Studio knows of itself, for the provider installer: its version, the version of the provider SDK its
 * manifest validator is compiled from, and the provider catalog it comes with, so that it can judge a package it kept and
 * list the packages there are where no registry answers.
 *
 * `ownStudio` reads it from the repository at `root`: the version and both pins from package.json, the catalog's
 * integrity from bun.lock and its files from node_modules. Two callers: scripts/build-install-module.mjs writes the
 * answer into `dist/providers-install.mjs` as text, so no channel has one more file to carry, and
 * scripts/providers-install.ts reads it in a checkout. Plain JavaScript, since node runs that build.
 *
 * Nothing at run time proves the carried catalog, which is as trusted as the code around it. What proves it is
 * tests/unit/lib/provider-install/catalog-signature.test.ts over the installed package, whose version this module holds
 * to the pin. tests/unit/own-studio.test.ts holds the catalog to the bundled packages.
 */
import fs from "node:fs";
import path from "node:path";

const CATALOG = "@libredb/provider-catalog";
const SDK = "@libredb/provider-sdk";

/** The files of the catalog package the installer reads: which version, which packages, what each needs and which day. */
const CATALOG_FILES = /** @type {const} */ (["package.json", "catalog.json", "needs.json", "catalog.sigstore.json"]);

/** An exact version, `<major>.<minor>.<patch>` with an optional pre-release. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * @typedef {object} OwnStudio
 * @property {string} version this Studio's version
 * @property {string} sdk the version of its provider SDK
 * @property {{ version: string, integrity: string, files: Record<(typeof CATALOG_FILES)[number], string> }} catalog the
 *   provider catalog it comes with: its version, the sha512 of its archive and the files read of it, each as compact JSON
 */

/**
 * The version `pins` states for `name`, or an error for one that is no exact version.
 * @param {Record<string, string>} pins
 * @param {string} name
 */
function exactPin(pins, name) {
  const pin = pins[name];
  if (!EXACT_VERSION.test(pin)) {
    throw new Error(`package.json pins ${name} as ${JSON.stringify(pin)}, which is no exact version`);
  }
  return pin;
}

/**
 * The sha512 `bun.lock` holds for the catalog package at `version`.
 * @param {string} lock
 * @param {string} version
 */
function lockedIntegrity(lock, version) {
  const line = lock.split("\n").find((text) => text.trimStart().startsWith(`"${CATALOG}": ["${CATALOG}@${version}"`));
  const integrity = line?.match(/"(sha512-[A-Za-z0-9+/]{86}==)"/)?.[1];
  if (integrity === undefined) throw new Error(`bun.lock holds no integrity of ${CATALOG} ${version}: run bun install`);
  return integrity;
}

/**
 * This Studio's version, its provider SDK and its provider catalog, as the repository at `root` pins and installed them.
 * @param {string} root
 * @returns {OwnStudio}
 */
export function ownStudio(root) {
  const { version, dependencies, devDependencies } = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const sdk = exactPin(dependencies, SDK);
  const pinned = exactPin(devDependencies, CATALOG);
  /** @param {string} name */
  const read = (name) =>
    JSON.parse(fs.readFileSync(path.join(root, "node_modules", ...CATALOG.split("/"), name), "utf8"));
  const installed = read("package.json").version;
  if (installed !== pinned) {
    throw new Error(`${CATALOG} ${installed} is installed and package.json pins ${pinned}: run bun install`);
  }
  const integrity = lockedIntegrity(fs.readFileSync(path.join(root, "bun.lock"), "utf8"), pinned);
  const files = /** @type {OwnStudio["catalog"]["files"]} */ (
    Object.fromEntries(CATALOG_FILES.map((name) => [name, JSON.stringify(read(name))]))
  );
  return { version, sdk, catalog: { version: pinned, integrity, files } };
}
