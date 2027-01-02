/**
 * The signature a provider catalog carries in its own files (src/lib/provider-install/verify.ts), held here against the
 * published catalog the root package.json pins: its files as npm installed them, the pinned Sigstore roots, no network.
 * A raised pin runs every case over the new catalog, and the installer's module carries this very package
 * (scripts/own-studio.mjs), so the first case is what proves the catalog each build of Studio comes with.
 *
 * Each case changes one thing of the true package in memory. Where no signed counterexample can exist, since nobody but
 * the release workflow could sign one, the statement is changed after its signature was checked.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CATALOG_PREDICATE_TYPE,
  CATALOG_SIGNATURE_FILE,
  catalogStatementReason,
  pinnedTrustMaterial,
  provenanceDate,
  PROVENANCE_ISSUER,
  PROVENANCE_SUBJECT_ALTERNATIVE_NAME,
  signatureDate,
  SOURCE_REPOSITORY,
  timeOf,
  verifiedStatement,
  verifyCatalogSignature,
} from "@/lib/provider-install/verify";

const INSTALLED = path.dirname(fileURLToPath(import.meta.resolve("@libredb/provider-catalog/package.json")));
const FIXTURES = path.join(import.meta.dir, "..", "..", "..", "fixtures", "provider-install");
const TRUST = pinnedTrustMaterial();
const IN_TOTO = "application/vnd.in-toto+json";

/** Every file of the installed catalog package by its path, as a tarball's entries name them. */
function installedFiles(): Map<string, Uint8Array> {
  const names = (readdirSync(INSTALLED, { recursive: true }) as string[]).filter((name) =>
    statSync(path.join(INSTALLED, name)).isFile(),
  );
  return new Map(names.map((name) => [name.replaceAll("\\", "/"), readFileSync(path.join(INSTALLED, name))]));
}

const json = (bytes: Uint8Array | undefined) => JSON.parse(Buffer.from(bytes as Uint8Array).toString("utf8"));
const text = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const FILES = installedFiles();
const VERSION = json(FILES.get("package.json")).version as string;
const SEQUENCE = json(FILES.get("catalog.json")).sequence as number;

/** The refusal of the package with `changed` in place of its own files (null takes one away), at `version`. */
function refused(changed: Readonly<Record<string, Uint8Array | null>>, version = VERSION) {
  const files = new Map(FILES);
  for (const [name, bytes] of Object.entries(changed)) {
    if (bytes === null) files.delete(name);
    else files.set(name, bytes);
  }
  const read = verifyCatalogSignature({ version, files }, TRUST);
  if ("provenAt" in read) return null;
  expect([read.rule, read.name, read.version]).toEqual([
    "install-catalog-signature",
    "@libredb/provider-catalog",
    version,
  ]);
  return read.reason;
}

/** The signature with `edit` made to its bundle. */
function editedSignature(edit: (bundle: Record<string, any>) => void): Uint8Array {
  const bundle = json(FILES.get(CATALOG_SIGNATURE_FILE));
  edit(bundle);
  return text(bundle);
}

/** The provenance bundle of a recorded attestations document. */
function provenanceBundle(file: string): unknown {
  const { attestations } = JSON.parse(readFileSync(path.join(FIXTURES, file), "utf8"));
  return attestations.find((entry: any) => entry.predicateType === "https://slsa.dev/provenance/v1").bundle;
}

describe("the installed catalog package", () => {
  test("is proven by its own signature, with the day the log took it", () => {
    const read = verifyCatalogSignature({ version: VERSION, files: FILES }, TRUST);
    expect("provenAt" in read && read.provenAt.toISOString()).toBe(
      new Date(
        Number(json(FILES.get(CATALOG_SIGNATURE_FILE)).verificationMaterial.tlogEntries[0].integratedTime) * 1000,
      ).toISOString(),
    );
  });

  test("states the same day without the proof, for a catalog that is trusted already", () => {
    const read = verifyCatalogSignature({ version: VERSION, files: FILES }, TRUST);
    expect(signatureDate(json(FILES.get(CATALOG_SIGNATURE_FILE)))).toEqual((read as { provenAt: Date }).provenAt);
  });
});

describe("the signature itself", () => {
  test("a changed statement does not verify", () => {
    const signature = editedSignature(({ dsseEnvelope }) => {
      const statement = JSON.parse(Buffer.from(dsseEnvelope.payload, "base64").toString("utf8"));
      statement.predicate.sequence += 1;
      dsseEnvelope.payload = Buffer.from(JSON.stringify(statement)).toString("base64");
    });
    expect(refused({ [CATALOG_SIGNATURE_FILE]: signature })).toStartWith(
      "its catalog.sigstore.json does not prove it: the Sigstore bundle does not verify (TLOG_BODY_ERROR): ",
    );
  });

  test("another day than the log signed does not verify", () => {
    const signature = editedSignature(({ verificationMaterial }) => {
      const [entry] = verificationMaterial.tlogEntries;
      entry.integratedTime = String(Number(entry.integratedTime) - 86_400);
    });
    expect(refused({ [CATALOG_SIGNATURE_FILE]: signature })).toStartWith(
      "its catalog.sigstore.json does not prove it: the Sigstore bundle does not verify (",
    );
  });

  test("a log entry without its promise states no day, so it does not verify", () => {
    const signature = editedSignature(({ verificationMaterial }) => {
      delete verificationMaterial.tlogEntries[0].inclusionPromise;
    });
    expect(refused({ [CATALOG_SIGNATURE_FILE]: signature })).toBe(
      "its catalog.sigstore.json does not prove it: the Sigstore bundle does not verify (TIMESTAMP_ERROR): expected 1 timestamps, got 0",
    );
  });

  test.each([
    ["text that is not JSON", new TextEncoder().encode("{")],
    ["a JSON value that is no bundle", text([])],
    ["an object that is no bundle", text({ unsigned: "dry run" })],
  ])("%s is malformed", (_case, signature) => {
    expect(refused({ [CATALOG_SIGNATURE_FILE]: signature })).toStartWith(
      "its catalog.sigstore.json does not prove it: the Sigstore bundle is malformed",
    );
  });

  test("a package without the file is refused, and the sentence says so", () => {
    expect(refused({ [CATALOG_SIGNATURE_FILE]: null })).toBe("it holds no catalog.sigstore.json");
  });
});

describe("who signed it", () => {
  test("a true signature of another repository's workflow is refused by its signer", () => {
    const bundle = text(provenanceBundle("attestations-sigstore-verify-4.1.5.json"));
    expect(refused({ [CATALOG_SIGNATURE_FILE]: bundle })).toBe(
      `its catalog.sigstore.json does not prove it: the signing certificate names https://github.com/sigstore/sigstore-js/.github/workflows/release.yml@refs/heads/main issued by ${PROVENANCE_ISSUER}, not ${PROVENANCE_SUBJECT_ALTERNATIVE_NAME} issued by ${PROVENANCE_ISSUER}`,
    );
  });

  // The release workflow's own source repository, and another workflow: what another workflow of ours would be.
  test("another workflow is refused also where the source repository is the expected one", () => {
    const bundle = provenanceBundle("attestations-sigstore-verify-4.1.5.json");
    expect(verifiedStatement(bundle, TRUST, "https://github.com/sigstore/sigstore-js")).toStartWith(
      "the signing certificate names https://github.com/sigstore/sigstore-js/.github/workflows/release.yml@refs/heads/main",
    );
  });

  // One workflow file cannot run in two repositories without a caller in the second, so the expected value is planted.
  test("a certificate of another source repository is refused, though the workflow's address is ours", () => {
    const bundle = json(FILES.get(CATALOG_SIGNATURE_FILE));
    expect(verifiedStatement(bundle, TRUST, SOURCE_REPOSITORY)).toMatchObject({ envelopeType: IN_TOTO });
    expect(verifiedStatement(bundle, TRUST, "https://github.com/libredb/libredb-studio")).toBe(
      "the signing certificate does not name the source repository https://github.com/libredb/libredb-studio",
    );
  });
});

describe("what it signed", () => {
  let statement: Record<string, any>;
  beforeAll(() => {
    const { dsseEnvelope } = json(FILES.get(CATALOG_SIGNATURE_FILE));
    statement = JSON.parse(Buffer.from(dsseEnvelope.payload, "base64").toString("utf8"));
  });

  const reasonOf = (edit: (statement: Record<string, any>) => void, envelopeType = IN_TOTO, version = VERSION) => {
    const copy = structuredClone(statement);
    edit(copy);
    return catalogStatementReason(envelopeType, copy, version, FILES);
  };

  test("the signed statement is the package's", () => {
    expect(reasonOf(() => {})).toBeNull();
  });

  test("a signature of ours over another statement, a package's provenance, is refused by what it is about", () => {
    const bundle = text(provenanceBundle("attestations-provider-redis-0.1.4.json"));
    expect(refused({ [CATALOG_SIGNATURE_FILE]: bundle })).toBe(
      `its catalog.sigstore.json does not prove it: the signed text is not about a catalog: its predicateType is "https://slsa.dev/provenance/v1", not "${CATALOG_PREDICATE_TYPE}"`,
    );
  });

  test("text of another kind than an in-toto statement is refused", () => {
    expect(reasonOf(() => {}, "text/plain")).toBe(
      `the signed text is of another kind: its payloadType is "text/plain", not "${IN_TOTO}"`,
    );
    expect(reasonOf((s) => (s._type = "https://in-toto.io/Statement/v0.1"))).toBe(
      'the signed text is of another kind: its _type is "https://in-toto.io/Statement/v0.1", not "https://in-toto.io/Statement/v1"',
    );
    expect(catalogStatementReason(IN_TOTO, undefined, VERSION, FILES)).toBe(
      'the signed text is of another kind: its _type is undefined, not "https://in-toto.io/Statement/v1"',
    );
  });

  test.each([
    ["package", "@libredb/provider-redis"],
    ["version", "1.1.0"],
    ["sequence", 1],
  ])("a signature for another %s is refused", (member, value) => {
    expect(reasonOf((s) => (s.predicate[member] = value))).toBe(
      `it is signed for another catalog: its ${member} is ${JSON.stringify(value)}, not ${JSON.stringify(
        { package: "@libredb/provider-catalog", version: VERSION, sequence: SEQUENCE }[member],
      )}`,
    );
  });

  test("the version asked for is the one the package and the signature state", () => {
    expect(refused({}, "1.1.0")).toBe(
      `its catalog.sigstore.json does not prove it: it is signed for another catalog: its version is "${VERSION}", not "1.1.0"`,
    );
  });

  test("a package.json of another version is refused, whatever the signature says", () => {
    const manifest = { ...json(FILES.get("package.json")), version: "1.1.0" };
    const files = new Map(FILES).set("package.json", text(manifest));
    expect(catalogStatementReason(IN_TOTO, statement, VERSION, files)).toBe(
      `its package.json states version "1.1.0", not "${VERSION}"`,
    );
  });

  test("a version that is not the sequence's is refused", () => {
    const version = `2.${SEQUENCE}.0`;
    const files = new Map(FILES).set("package.json", text({ ...json(FILES.get("package.json")), version }));
    const signed = { ...statement, predicate: { ...statement.predicate, version } };
    expect(catalogStatementReason(IN_TOTO, signed, version, files)).toBe(
      `its version ${version} is not 1.${SEQUENCE}.0, the one of its sequence`,
    );
  });
});

describe("the files it signed", () => {
  test.each(["catalog.json", "needs.json", "products.json", "package.json", "README.md"])(
    "one changed byte of %s is refused by its name",
    (name) => {
      const bytes = Uint8Array.from(FILES.get(name) as Uint8Array);
      // A space for a space's neighbour keeps the JSON readable, so that the digest alone refuses it.
      const changed = Buffer.from(bytes).toString("utf8").trimEnd();
      expect(refused({ [name]: new TextEncoder().encode(`${changed} `) })).toBe(
        `its catalog.sigstore.json does not prove it: ${name} is not the signed one`,
      );
    },
  );

  test("a file more than was signed is refused", () => {
    expect(refused({ "extra.json": text({}) })).toBe(
      "its catalog.sigstore.json does not prove it: extra.json is not signed",
    );
  });

  test("a file less than was signed is refused", () => {
    expect(refused({ "needs.json": null })).toBe("its catalog.sigstore.json does not prove it: needs.json is missing");
  });

  test("a name signed twice is refused, since two digests for one file prove neither", () => {
    const { dsseEnvelope } = json(FILES.get(CATALOG_SIGNATURE_FILE));
    const statement = JSON.parse(Buffer.from(dsseEnvelope.payload, "base64").toString("utf8"));
    statement.subject.push(statement.subject[0]);
    expect(catalogStatementReason(IN_TOTO, statement, VERSION, FILES)).toBe(
      `${statement.subject[0].name} is signed twice`,
    );
  });

  test("subjects of another shape are refused", () => {
    const { dsseEnvelope } = json(FILES.get(CATALOG_SIGNATURE_FILE));
    const statement = JSON.parse(Buffer.from(dsseEnvelope.payload, "base64").toString("utf8"));
    expect(catalogStatementReason(IN_TOTO, { ...statement, subject: {} }, VERSION, FILES)).toBe(
      "the signed text names no files",
    );
  });
});

describe("the day a bundle was signed", () => {
  const entry = (integratedTime: string, inclusionPromise?: object) =>
    ({ $case: "transparency-log", tlogEntry: { integratedTime, inclusionPromise } }) as never;
  const authority = (signingTime: Date) => ({ $case: "timestamp-authority", timestamp: { signingTime } }) as never;

  test("is the earliest of the log's promised entries and the timestamp authorities' answers", () => {
    const day = (iso: string) => new Date(iso);
    expect(timeOf([entry("1798896260", {}), authority(day("2027-01-03T00:00:00Z"))])).toEqual(new Date(1798896260_000));
    expect(timeOf([entry("1798896260", {}), authority(day("2027-01-01T00:00:00Z"))])).toEqual(
      day("2027-01-01T00:00:00Z"),
    );
  });

  test("passes over a log entry without a promise, as the verifier does", () => {
    const signingTime = new Date("2027-01-03T00:00:00Z");
    expect(timeOf([entry("1798896260"), authority(signingTime)])).toEqual(signingTime);
  });

  test("of a catalog from before the signature is that of npm's provenance, and none where there is no provenance", () => {
    const document = JSON.parse(readFileSync(path.join(FIXTURES, "attestations-provider-catalog-1.1.0.json"), "utf8"));
    const bundle = provenanceBundle("attestations-provider-catalog-1.1.0.json") as any;
    expect(provenanceDate(document)).toEqual(
      new Date(Number(bundle.verificationMaterial.tlogEntries[0].integratedTime) * 1000),
    );
    expect(provenanceDate(null)).toBeNull();
    expect(provenanceDate({ attestations: [] })).toBeNull();
  });
});
