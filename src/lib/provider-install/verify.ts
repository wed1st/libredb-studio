/**
 * The provider installer's verifier (#3538): four checks over bytes the npm registry served for one version of a
 * provider package, each a pure function that answers null when the version passes and a refusal naming its rule id
 * when it does not. Nothing here fetches, writes or runs package code; the installer fetches, calls every check and
 * collects every refusal before it writes anything.
 *
 * - `install-integrity`: the tarball's sha512 is the set's integrity, and the packument's `dist.integrity` is the same.
 * - `install-registry-signature`: every `dist.signatures` entry is an ECDSA P-256 SHA-256 signature over
 *   `<name>@<version>:<integrity>` by a pinned npm registry key (`npm-keys.json`, the registry's `/-/npm/v1/keys`) that
 *   had not expired when the version was published (`time[version]`), npm's own rule. At least one signature is needed.
 * - `install-provenance`: the attestations document holds exactly one SLSA v1 provenance attestation, whose Sigstore
 *   bundle verifies against the pinned trusted root (`sigstore-trusted-root.json`, Sigstore's TUF target
 *   `trusted_root.json`): signature, certificate chain to Fulcio, transparency log inclusion and timestamp. Its
 *   certificate names exactly the plugins repository's release workflow on `refs/heads/main`, issued by GitHub Actions,
 *   and its in-toto statement names exactly this package version with the same sha512 and that workflow, repository,
 *   path and ref. `@sigstore/verify` treats a string SAN policy as a regular expression, so the identity is compared
 *   here, by equality, rather than through its policy argument.
 * - `install-trusted-publisher`: `_npmUser.trustedPublisher.id` is `github`. That field is in no signed object (neither
 *   the registry signature nor either attestation covers it), so the check rests on the registry's TLS answer alone; it
 *   is defence in depth behind the signed catalog row (lead decision Q1 of the plan).
 *
 * A provider catalog published since `FIRST_SIGNED_SEQUENCE` proves itself as well: `install-catalog-signature` holds the
 * Sigstore bundle in its own `catalog.sigstore.json` to the same roots, the same workflow and every file of the package,
 * so it can be proven wherever its bytes came from, and it takes the place of `install-provenance` for it. Both checks
 * hold the certificate to the source repository too, since a caller in another repository would share the workflow's
 * address.
 *
 * A malformed document the registry served is a refusal of the check that read it. An error that is neither, such as
 * a failure inside `@sigstore/verify` other than its own validation and verification errors, is raised.
 */
import { createHash, verify as verifySignature } from "node:crypto";
import { bundleFromJSON, ValidationError } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import {
  PolicyError,
  type SignedEntity,
  type Signer,
  type TrustMaterial,
  toSignedEntity,
  toTrustMaterial,
  VerificationError,
  Verifier,
} from "@sigstore/verify";
import { isRecord } from "@/lib/is-record";
import { decodeJson } from "@/lib/provider-host/provider-artifact";
import npmKeys from "./npm-keys.json";
import { CATALOG_PACKAGE } from "./package-rules";
import trustedRoot from "./sigstore-trusted-root.json";

/** The rule ids of the checks, as the installer prints them. */
export type VerifyRule =
  | "install-integrity"
  | "install-registry-signature"
  | "install-provenance"
  | "install-trusted-publisher"
  | "install-catalog-signature";

/** One package version, as the set names it. */
export interface PackageVersion {
  readonly name: string;
  readonly version: string;
}

/** A refused check: its rule id, the version it refused and one sentence saying why. */
export interface VerifyRefusal extends PackageVersion {
  readonly rule: VerifyRule;
  readonly reason: string;
}

/** An npm registry signing key: its id, its SPKI DER public key in base64 and its expiry, null for none. */
export interface NpmRegistryKey {
  readonly keyid: string;
  readonly key: string;
  readonly expires: string | null;
}

/** The npm registry keys pinned from `https://registry.npmjs.org/-/npm/v1/keys`; every one is ECDSA P-256. */
export const PINNED_NPM_KEYS: readonly NpmRegistryKey[] = npmKeys.keys;

/** The certificate SAN of the plugins repository's release workflow on main, the only signer a provenance may name. */
export const PROVENANCE_SUBJECT_ALTERNATIVE_NAME =
  "https://github.com/libredb/libredb-studio-plugins/.github/workflows/release.yml@refs/heads/main";

/** The OIDC issuer of GitHub Actions, the only issuer the signing certificate may name. */
export const PROVENANCE_ISSUER = "https://token.actions.githubusercontent.com";

/** The repository the release workflow ran for, which the signing certificate states beside the workflow's address. */
export const SOURCE_REPOSITORY = "https://github.com/libredb/libredb-studio-plugins";

/** The certificate extension that states it, the one sigstore/fulcio lists as "Source Repository URI". */
const SOURCE_REPOSITORY_OID = [1, 3, 6, 1, 4, 1, 57264, 1, 12];

/** The file of the catalog package that holds the signature of every other file of it. */
export const CATALOG_SIGNATURE_FILE = "catalog.sigstore.json";

/** What a catalog's signature is about, as its statement says. */
export const CATALOG_PREDICATE_TYPE = "https://github.com/libredb/libredb-studio-plugins/provider-catalog/v1";

/** The sequence of the first catalog the release signed: a later catalog without its signature is not ours. */
export const FIRST_SIGNED_SEQUENCE = 75;

const IN_TOTO_PAYLOAD = "application/vnd.in-toto+json";
const IN_TOTO_STATEMENT = "https://in-toto.io/Statement/v1";
const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";

/**
 * Sigstore trust material from the pinned `sigstore-trusted-root.json`, Sigstore's TUF target `trusted_root.json`
 * (tests/fixtures/provider-install/README.md says how it was fetched).
 */
export function pinnedTrustMaterial(): TrustMaterial {
  return toTrustMaterial(TrustedRoot.fromJSON(trustedRoot));
}

function refusal(rule: VerifyRule, id: PackageVersion, reason: string): VerifyRefusal {
  return { rule, name: id.name, version: id.version, reason };
}

/** The packument's manifest of one version, or null when it holds none. */
function versionManifest(packument: unknown, version: string): Record<string, unknown> | null {
  const versions = isRecord(packument) ? packument.versions : undefined;
  const manifest = isRecord(versions) ? versions[version] : undefined;
  return isRecord(manifest) ? manifest : null;
}

/** The value at a path of nested objects, or undefined where a step is not an object. */
function at(value: unknown, ...path: (string | number)[]): unknown {
  let current = value;
  for (const step of path) {
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string | number, unknown>)[step];
  }
  return current;
}

function missingVersion(version: string): string {
  return `the registry's packument holds no version ${version}`;
}

/**
 * `install-integrity`: the tarball's sha512 is the set's integrity, and the packument states the same `dist.integrity`.
 * @param id the package version the set names
 * @param tarball the tarball's bytes as fetched
 * @param integrity the set's `sha512-` integrity
 * @param packument the registry's packument of the package
 */
export function verifyIntegrity(
  id: PackageVersion,
  tarball: Uint8Array,
  integrity: string,
  packument: unknown,
): VerifyRefusal | null {
  const manifest = versionManifest(packument, id.version);
  if (manifest === null) return refusal("install-integrity", id, missingVersion(id.version));
  const actual = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  if (actual !== integrity) {
    return refusal("install-integrity", id, `the tarball's sha512 is ${actual}, not the set's ${integrity}`);
  }
  const stated = at(manifest, "dist", "integrity");
  if (stated !== integrity) {
    return refusal("install-integrity", id, `the registry's dist.integrity is ${stated}, not the set's ${integrity}`);
  }
  return null;
}

/**
 * `install-registry-signature`: every registry signature of the version verifies over `<name>@<version>:<integrity>`
 * with a pinned key that had not expired at the version's publish time, and there is at least one.
 * @param id the package version the set names
 * @param integrity the verified `sha512-` integrity
 * @param packument the registry's packument of the package
 * @param keys the npm registry keys to accept, the pinned ones in the installer
 */
export function verifyRegistrySignature(
  id: PackageVersion,
  integrity: string,
  packument: unknown,
  keys: readonly NpmRegistryKey[],
): VerifyRefusal | null {
  const manifest = versionManifest(packument, id.version);
  if (manifest === null) return refusal("install-registry-signature", id, missingVersion(id.version));
  const signatures = at(manifest, "dist", "signatures");
  if (!Array.isArray(signatures) || signatures.length === 0) {
    return refusal("install-registry-signature", id, "the registry states no signature for this version");
  }
  const publishedAt = at(packument, "time", id.version);
  const published = typeof publishedAt === "string" ? Date.parse(publishedAt) : Number.NaN;
  if (Number.isNaN(published)) {
    return refusal("install-registry-signature", id, "the registry states no readable publish time for this version");
  }
  const message = Buffer.from(`${id.name}@${id.version}:${integrity}`, "utf8");
  for (const [index, entry] of signatures.entries()) {
    if (!isRecord(entry) || typeof entry.keyid !== "string" || typeof entry.sig !== "string") {
      return refusal(
        "install-registry-signature",
        id,
        `signature ${index} is not an object with a string keyid and sig`,
      );
    }
    const key = keys.find((candidate) => candidate.keyid === entry.keyid);
    if (key === undefined) {
      return refusal(
        "install-registry-signature",
        id,
        `signature ${index} names key ${entry.keyid}, which is not a pinned npm registry key`,
      );
    }
    if (key.expires !== null && !(published < Date.parse(key.expires))) {
      return refusal(
        "install-registry-signature",
        id,
        `signature ${index} names key ${key.keyid}, which expired at ${key.expires}, not after the version's publish time ${publishedAt}`,
      );
    }
    const publicKey = { key: Buffer.from(key.key, "base64"), format: "der", type: "spki" } as const;
    if (!verifySignature("sha256", message, publicKey, Buffer.from(entry.sig, "base64"))) {
      return refusal(
        "install-registry-signature",
        id,
        `signature ${index} by key ${key.keyid} does not verify over ${message.toString("utf8")}`,
      );
    }
  }
  return null;
}

/**
 * Why a signing certificate's identity is not the plugins release workflow on main issued by GitHub Actions, compared
 * by equality, or null when it is.
 * @param identity the identity `@sigstore/verify` read from the verified certificate
 */
export function identityReason(identity: Signer["identity"]): string | null {
  const name = identity?.subjectAlternativeName;
  const issuer = identity?.extensions?.issuer;
  if (name === PROVENANCE_SUBJECT_ALTERNATIVE_NAME && issuer === PROVENANCE_ISSUER) return null;
  return `the signing certificate names ${name} issued by ${issuer}, not ${PROVENANCE_SUBJECT_ALTERNATIVE_NAME} issued by ${PROVENANCE_ISSUER}`;
}

/**
 * Why a verified in-toto statement does not name this package version, its digest and the release workflow on main,
 * each field compared by equality, or null when it does.
 * @param payloadType the DSSE envelope's payload type, which its signature covers
 * @param statement the parsed payload
 * @param id the package version the set names
 * @param sha512Hex the verified sha512, in hex
 */
export function statementReason(
  payloadType: string,
  statement: unknown,
  id: PackageVersion,
  sha512Hex: string,
): string | null {
  if (payloadType !== IN_TOTO_PAYLOAD) {
    return `the envelope's payloadType is ${JSON.stringify(payloadType)}, not "${IN_TOTO_PAYLOAD}"`;
  }
  const workflow = ["predicate", "buildDefinition", "externalParameters", "workflow"];
  const subjects = at(statement, "subject");
  const expected: readonly [string, unknown, unknown][] = [
    ["_type", at(statement, "_type"), IN_TOTO_STATEMENT],
    ["predicateType", at(statement, "predicateType"), SLSA_PROVENANCE_V1],
    ["subject.length", Array.isArray(subjects) ? subjects.length : undefined, 1],
    ["subject[0].name", at(subjects, 0, "name"), `pkg:npm/${id.name.replace(/^@/, "%40")}@${id.version}`],
    ["subject[0].digest.sha512", at(subjects, 0, "digest", "sha512"), sha512Hex],
    [
      "predicate.buildDefinition.buildType",
      at(statement, "predicate", "buildDefinition", "buildType"),
      "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
    ],
    [`${workflow.join(".")}.repository`, at(statement, ...workflow, "repository"), SOURCE_REPOSITORY],
    [`${workflow.join(".")}.path`, at(statement, ...workflow, "path"), ".github/workflows/release.yml"],
    [`${workflow.join(".")}.ref`, at(statement, ...workflow, "ref"), "refs/heads/main"],
  ];
  for (const [field, actual, wanted] of expected) {
    if (actual !== wanted)
      return `the statement's ${field} is ${JSON.stringify(actual)}, not ${JSON.stringify(wanted)}`;
  }
  return null;
}

/** The sentence for a Sigstore validation or verification error; any other error is raised. */
function sigstoreFailure(error: unknown): string {
  if (error instanceof ValidationError) return `the Sigstore bundle is malformed: ${error.message}`;
  if (error instanceof VerificationError)
    return `the Sigstore bundle does not verify (${error.code}): ${error.message}`;
  throw error;
}

/**
 * The day a bundle was signed: the earliest time its verifier goes by. That is a timestamp authority's, or a log entry's
 * with its promise; the verifier passes over an entry without one, so its time proves nothing.
 */
export function timeOf(timestamps: SignedEntity["timestamps"]): Date {
  const times = timestamps.flatMap((entry) => {
    if (entry.$case === "timestamp-authority") return [entry.timestamp.signingTime.getTime()];
    return entry.tlogEntry.inclusionPromise === undefined ? [] : [Number(entry.tlogEntry.integratedTime) * 1000];
  });
  return new Date(Math.min(...times));
}

/** What a verified bundle signed, and when. */
export interface VerifiedStatement {
  /** The envelope's payload type, which the signature covers. */
  readonly envelopeType: string;
  /** The parsed payload, undefined for one that is not JSON. */
  readonly statement: unknown;
  readonly at: Date;
}

/**
 * What `bundle` signed, its Sigstore bundle verified against the trust material and its certificate held to the release
 * workflow on main and to its source repository, or why it is refused.
 * @param bundle the Sigstore bundle, as JSON
 * @param trust the Sigstore trust material
 * @param source the source repository the certificate has to name
 */
export function verifiedStatement(
  bundle: unknown,
  trust: TrustMaterial,
  source: string = SOURCE_REPOSITORY,
): VerifiedStatement | string {
  if (!isRecord(bundle)) return "the Sigstore bundle is malformed: it is not a JSON object";
  try {
    const parsed = bundleFromJSON(bundle);
    const { content } = parsed;
    if (content.$case !== "dsseEnvelope") {
      return "the Sigstore bundle carries a message signature, not an in-toto envelope";
    }
    const entity = toSignedEntity(parsed);
    const verifier = new Verifier(trust);
    let signer: Signer;
    try {
      signer = verifier.verify(entity, { oids: [{ oid: { id: SOURCE_REPOSITORY_OID }, value: Buffer.from(source) }] });
    } catch (error) {
      if (!(error instanceof PolicyError)) throw error;
      // The policy is judged last, so the rest holds, and a stranger is named by the workflow that signed.
      return (
        identityReason(verifier.verify(entity).identity) ??
        `the signing certificate does not name the source repository ${source}`
      );
    }
    const identity = identityReason(signer.identity);
    if (identity !== null) return identity;
    const { payloadType, payload } = content.dsseEnvelope;
    return { envelopeType: payloadType, statement: decodeJson(payload)?.value, at: timeOf(entity.timestamps) };
  } catch (error) {
    return sigstoreFailure(error);
  }
}

/** The day `bundle` states it was signed, of a catalog that is proven or trusted already: nothing is verified here. */
export function signatureDate(bundle: unknown): Date {
  return timeOf(toSignedEntity(bundleFromJSON(bundle)).timestamps);
}

/**
 * The day npm's provenance document `attestations` states, once `verifyProvenance` has passed it, or null without one: a
 * catalog from before `FIRST_SIGNED_SEQUENCE` has no other.
 */
export function provenanceDate(attestations: unknown): Date | null {
  const entries = at(attestations, "attestations");
  const provenance = Array.isArray(entries)
    ? entries.find((entry) => at(entry, "predicateType") === SLSA_PROVENANCE_V1)
    : undefined;
  return provenance === undefined ? null : signatureDate(at(provenance, "bundle"));
}

/**
 * Why a verified statement is not the one about the catalog package of `version` that holds `files`, or null when it is:
 * its kind, what it is about, which catalog, and every file but the signature with its sha256, no more and no less.
 */
export function catalogStatementReason(
  envelopeType: string,
  statement: unknown,
  version: string,
  files: ReadonlyMap<string, Uint8Array>,
): string | null {
  const json = (name: string) => decodeJson(files.get(name) ?? new Uint8Array())?.value;
  const sequence = at(json("catalog.json"), "sequence");
  const stated: readonly [string, string, unknown, unknown][] = [
    ["the signed text is of another kind", "payloadType", envelopeType, IN_TOTO_PAYLOAD],
    ["the signed text is of another kind", "_type", at(statement, "_type"), IN_TOTO_STATEMENT],
    ["the signed text is not about a catalog", "predicateType", at(statement, "predicateType"), CATALOG_PREDICATE_TYPE],
    ["it is signed for another catalog", "package", at(statement, "predicate", "package"), CATALOG_PACKAGE],
    ["it is signed for another catalog", "version", at(statement, "predicate", "version"), version],
    ["it is signed for another catalog", "sequence", at(statement, "predicate", "sequence"), sequence],
  ];
  for (const [what, member, actual, wanted] of stated) {
    if (actual !== wanted) return `${what}: its ${member} is ${JSON.stringify(actual)}, not ${JSON.stringify(wanted)}`;
  }
  const own = at(json("package.json"), "version");
  if (own !== version) return `its package.json states version ${JSON.stringify(own)}, not ${JSON.stringify(version)}`;
  if (version !== `1.${sequence}.0`) return `its version ${version} is not 1.${sequence}.0, the one of its sequence`;
  const subjects = at(statement, "subject");
  if (!Array.isArray(subjects)) return "the signed text names no files";
  const signed = new Map(subjects.map((subject) => [at(subject, "name"), at(subject, "digest", "sha256")]));
  if (signed.size !== subjects.length) {
    const names = subjects.map((subject) => at(subject, "name"));
    return `${names.find((name, index) => names.indexOf(name) !== index)} is signed twice`;
  }
  for (const [name, bytes] of files) {
    if (name === CATALOG_SIGNATURE_FILE) continue;
    if (!signed.has(name)) return `${name} is not signed`;
    if (signed.get(name) !== createHash("sha256").update(bytes).digest("hex")) return `${name} is not the signed one`;
  }
  const missing = [...signed.keys()].find((name) => !files.has(name as string));
  return missing === undefined ? null : `${missing} is missing`;
}

/**
 * `install-catalog-signature`: the catalog package proves itself by the signature in its own files, whatever the place its
 * bytes came from. Nothing takes the place of a signature that is there and does not prove it.
 * @param catalog the version the package is asked for under, and every file of it by its path
 * @param trust the Sigstore trust material
 * @returns the day it was signed, or the refusal
 */
export function verifyCatalogSignature(
  { version, files }: { readonly version: string; readonly files: ReadonlyMap<string, Uint8Array> },
  trust: TrustMaterial,
): { readonly provenAt: Date } | VerifyRefusal {
  const refused = (reason: string) => refusal("install-catalog-signature", { name: CATALOG_PACKAGE, version }, reason);
  const signature = files.get(CATALOG_SIGNATURE_FILE);
  if (signature === undefined) return refused(`it holds no ${CATALOG_SIGNATURE_FILE}`);
  const read = verifiedStatement(decodeJson(signature)?.value, trust);
  const reason =
    typeof read === "string" ? read : catalogStatementReason(read.envelopeType, read.statement, version, files);
  if (reason !== null) return refused(`its ${CATALOG_SIGNATURE_FILE} does not prove it: ${reason}`);
  return { provenAt: (read as VerifiedStatement).at };
}

/**
 * `install-provenance`: exactly one SLSA v1 provenance attestation, its Sigstore bundle verified against the trust
 * material, its certificate identity and its statement compared exactly.
 * @param id the package version the set names
 * @param integrity the verified `sha512-` integrity
 * @param attestations the registry's attestations document of the version, or null when the packument lists none
 * @param trust the Sigstore trust material, the pinned trusted root's in the installer unless an operator names another
 */
export function verifyProvenance(
  id: PackageVersion,
  integrity: string,
  attestations: unknown,
  trust: TrustMaterial,
): VerifyRefusal | null {
  if (attestations === null) {
    return refusal("install-provenance", id, "the registry lists no attestations for this version");
  }
  const entries = at(attestations, "attestations");
  if (!isRecord(attestations) || !Array.isArray(entries) || !entries.every(isRecord)) {
    return refusal(
      "install-provenance",
      id,
      "the attestations document is not an object holding an attestations array of objects",
    );
  }
  const provenance = entries.filter((entry) => entry.predicateType === SLSA_PROVENANCE_V1);
  if (provenance.length !== 1) {
    return refusal(
      "install-provenance",
      id,
      `the version has ${provenance.length} SLSA v1 provenance attestations, not exactly one`,
    );
  }
  const read = verifiedStatement(provenance[0].bundle, trust);
  if (typeof read === "string") return refusal("install-provenance", id, read);
  const sha512Hex = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
  const statement = statementReason(read.envelopeType, read.statement, id, sha512Hex);
  return statement === null ? null : refusal("install-provenance", id, statement);
}

/**
 * `install-trusted-publisher`: the registry states GitHub as the version's trusted publisher.
 * @param id the package version the set names
 * @param packument the registry's packument of the package
 */
export function verifyTrustedPublisher(id: PackageVersion, packument: unknown): VerifyRefusal | null {
  const manifest = versionManifest(packument, id.version);
  if (manifest === null) return refusal("install-trusted-publisher", id, missingVersion(id.version));
  const publisher = at(manifest, "_npmUser", "trustedPublisher", "id");
  if (publisher === "github") return null;
  return refusal(
    "install-trusted-publisher",
    id,
    `the registry states no GitHub trusted publisher for this version (_npmUser.trustedPublisher.id is ${JSON.stringify(publisher)})`,
  );
}
