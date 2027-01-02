/**
 * Which version of a provider package this Studio takes: one answer for every place that offers one, read from the rows
 * the installer judged (./report.ts), never from a version's number alone.
 */
import { NEEDS_RULE } from "./needs";
import { compareVersions } from "./package-rules";
import type { CatalogReportRow } from "./report";

/** What of a row says whether its version can be installed here, and why not. */
type JudgedRow = Pick<CatalogReportRow, "version" | "installable" | "reasons">;

/** What there is of one package for this Studio. */
export interface FittingVersion<Row extends JudgedRow> {
  /** The highest version that can be installed here, or null. */
  readonly fits: Row | null;
  /** The highest version above it that nothing but an older Studio keeps from here, or null. */
  readonly beyond: Row | null;
}

/** The newest version of one package that fits this Studio, of its `rows` in any order; see {@link FittingVersion}. */
export function newestThatFits<Row extends JudgedRow>(rows: readonly Row[]): FittingVersion<Row> {
  const newestFirst = rows.toSorted((a, b) => compareVersions(b.version, a.version));
  const fits = newestFirst.find(({ installable }) => installable) ?? null;
  const above = fits === null ? newestFirst : newestFirst.slice(0, newestFirst.indexOf(fits));
  const beyond = above.find(({ reasons }) => reasons.every(({ rule }) => rule === NEEDS_RULE)) ?? null;
  return { fits, beyond };
}
