/** The engines nothing serves because their provider package is missing (src/lib/provider-host/missing-engines.ts). */
import { expect, test } from "bun:test";
import { missingEngines } from "@/lib/provider-host/missing-engines";

test("leaves out an engine a package that is there names, served, not in use or refused, and keeps the first of two", () => {
  const engine = (id: string, name = id.toUpperCase()) => ({ id, name, products: [`${id} cloud`] });
  const missing = ["a", "b", "c", "d"].map((id) => ({ engines: [engine(id)] }));
  const second = { engines: [engine("d", "Second")] };
  const found = missingEngines([...missing, second], new Map([["a", 1]]), new Set(["b"]), new Set(["c"]));
  expect([...found]).toEqual([["d", engine("d")]]);
});
