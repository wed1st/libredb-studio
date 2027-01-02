import { NextResponse } from "next/server";
import { governanceEnabled } from "@/lib/governance/config";
import {
  READINESS_BY_FRESHNESS,
  READINESS_PROVIDERS_MISSING,
  READINESS_WITHOUT_GOVERNANCE,
  type ReadinessBodySchema,
  SUPPORTED_CONTRACT_VERSIONS,
} from "@/lib/governance/contract";
import { governanceFreshness } from "@/lib/governance/freshness";
import { governanceState } from "@/lib/governance/state";
import { engineChoice, wantsPackage } from "@/lib/provider-host/engine-choice";
import { notLoadedPackages, notLoadedProblem } from "@/lib/provider-host/not-loaded";
import { providerInstallOutcome } from "@/lib/provider-install/install-outcome";
import type { z } from "zod";

/**
 * The body of every answer, the readiness body of the conformance manifest
 * (docs/GOVERNANCE.md#freshness-and-readiness).
 */
export type ReadinessBody = z.infer<typeof ReadinessBodySchema>;

/** The answer is the state of this process at this moment, never one rendered at build time. */
export const dynamic = "force-dynamic";

/** A probe must always see the state of this moment, never a cached answer. */
const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * Whether this process is without an installed provider package somebody wants: the set as a whole could not be installed,
 * the file that names what was left out cannot be read, or a package that is not loaded has an engine in use.
 */
function arePackagesMissing(): boolean {
  if (notLoadedProblem() !== null || (providerInstallOutcome()?.failure ?? null) !== null) return true;
  const choice = engineChoice();
  return notLoadedPackages().some(
    ({ name, engines }) => choice === null || wantsPackage(choice, { name, engines: engines.map(({ id }) => id) }),
  );
}

/**
 * GET /api/ready: readiness (docs/GOVERNANCE.md#freshness-and-readiness). Liveness stays on `/api/db/health`.
 *
 * Public, because an orchestrator's probe carries no session. It reads the in-process governance state only and
 * touches no user database. Without governance it answers 200 `ready`, or 200 `degraded` while an installed provider
 * package is not loaded (`arePackagesMissing`). Under governance it answers the freshness
 * state: 200 `ok`, 200 `degraded` for a degraded and for an unavailable snapshot so that an administrator can still
 * reach the status page, and 503 `loading`, `misconfigured` or `incompatible`, the last two with a `detail` that names
 * the object or privilege, or both version sets.
 *
 * It only reads the state and never starts a load, so an anonymous caller cannot keep loads running back to back
 * during an outage: the refresher of `startGovernance()` already retries while the snapshot is absent or old. The
 * `detail` holds Studio's own words only (the contract object with its SQLSTATE, the keyring variable, or both version
 * sets); the server's or the keyring loader's message stays in the log.
 */
export function GET() {
  if (!governanceEnabled()) {
    const { status, httpStatus } = arePackagesMissing() ? READINESS_PROVIDERS_MISSING : READINESS_WITHOUT_GOVERNANCE;
    const body: ReadinessBody = { status, contract: { supported: [...SUPPORTED_CONTRACT_VERSIONS], active: null } };
    return NextResponse.json(body, { status: httpStatus, headers: NO_STORE });
  }
  const freshness = governanceFreshness();
  const { snapshot, failure } = governanceState();
  const answer = READINESS_BY_FRESHNESS[freshness];
  // A version is active only while the snapshot that negotiated it is served: never while loading, and never while
  // the governance source is misconfigured or incompatible, even with an older snapshot kept for the admin status.
  const served = answer.status === "ok" || answer.status === "degraded";
  const body: ReadinessBody = {
    status: answer.status,
    contract: {
      supported: [...SUPPORTED_CONTRACT_VERSIONS],
      active: served ? (snapshot?.contractVersion ?? null) : null,
    },
  };
  // Only these two states stop serving for a cause an operator must fix, and their failure names it.
  if (freshness === "misconfigured" || freshness === "incompatible") body.detail = failure?.publicDetail;
  return NextResponse.json(body, { status: answer.httpStatus, headers: NO_STORE });
}
