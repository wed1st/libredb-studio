/**
 * The engines of a kept package (src/lib/provider-install/kept-engines.ts): written from the package's own manifest and
 * read by one strict reader, for a page that names an engine whose package is not running.
 */
import { describe, expect, test } from "bun:test";
import { keptEnginesText, readKeptEngines } from "@/lib/provider-install/kept-engines";

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

describe("keptEnginesText", () => {
  test("holds each engine's id, its display name and its products, each once, in the manifest's order", () => {
    const text = keptEnginesText(
      base64({
        engines: [
          { id: "two", displayName: "Two", grants: {} },
          { id: "one", displayName: "One" },
        ],
        compatibility: [
          { engine: "one", product: "One Server", versions: "1" },
          { engine: "two", product: "Two Cloud" },
          { engine: "one", product: "One Server", versions: "2" },
          { engine: "one", product: "One Cloud" },
        ],
      }),
    );
    expect(text).toBe(
      '[{"id":"two","name":"Two","products":["Two Cloud"]},{"id":"one","name":"One","products":["One Server","One Cloud"]}]',
    );
    expect(readKeptEngines(text as string)).toEqual(JSON.parse(text as string));
  });

  test("a manifest that names no engine, or not in full, has none", () => {
    const engines = [{ id: "one", displayName: "One" }];
    for (const manifest of [
      "{",
      base64(null),
      base64({ engines }),
      base64({ compatibility: [] }),
      base64({ engines: [], compatibility: [] }),
      base64({ engines: [{ id: "one" }], compatibility: [] }),
      base64({ engines: [{ displayName: "One" }], compatibility: [] }),
      base64({ engines, compatibility: [{ engine: "one" }] }),
    ]) {
      expect(keptEnginesText(manifest)).toBeNull();
    }
    expect(keptEnginesText(base64({ engines, compatibility: [] }))).toBe('[{"id":"one","name":"One","products":[]}]');
  });
});

describe("readKeptEngines", () => {
  test("refuses any other text", () => {
    for (const text of [
      "",
      "{",
      "{}",
      "[]",
      "[1]",
      '["one"]',
      '[{"id":"one","name":"One"}]',
      '[{"id":"one","name":"One","products":["a"],"more":1}]',
      '[{"id":"","name":"One","products":[]}]',
      '[{"id":"one","name":"","products":[]}]',
      '[{"id":"one","name":"One","products":"a"}]',
      '[{"id":"one","name":"One","products":[""]}]',
      '[{"id":"one","name":"One","products":[1]}]',
      '[{"id":"one","name":"One","products":[]},{"id":"two"}]',
    ]) {
      expect(readKeptEngines(text)).toBeNull();
    }
  });
});
