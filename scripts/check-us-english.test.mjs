/**
 * What the US English guard flags, and what it must leave alone.
 *
 * The guard is only useful if it is quiet on US text: a false positive on
 * "forwards", "analyses" or "fulfilled" would force an ignore marker into
 * ordinary prose, and the marker would then hide real findings. These tests pin
 * both sides of that line.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyBaseline, findBritish, isSkipped } from "./check-us-english.mjs";

const pairs = (text) => findBritish(text).map((hit) => [hit.word, hit.use]);

describe("the US English guard", () => {
  it("flags the forms the sweep replaced, and names the US spelling", () => {
    assert.deepEqual(pairs("an artefact and a favourite colour"), [
      ["artefact", "artifact"],
      ["favourite", "favorite"],
      ["colour", "color"],
    ]);
    assert.deepEqual(pairs("behaviour, organisation, optimisation"), [
      ["behaviour", "behavior"],
      ["organisation", "organize / organization"],
      ["optimisation", "optimize"],
    ]);
  });

  it("flags suffix families for each other", () => {
    assert.deepEqual(pairs("recognises, recognised, recognising"), [
      ["recognises", "recognize"],
      ["recognised", "recognize"],
      ["recognising", "recognize"],
    ]);
    assert.deepEqual(pairs("fibres, neighbours, travelled, cancelled, dialled"), [
      ["fibres", "fiber"],
      ["neighbours", "neighbor / neighborhood"],
      ["travelled", "traveling / traveled / traveler"],
      ["cancelled", "canceling / canceled"],
      ["dialled", "dialing / dialed"],
    ]);
  });

  it("is case-insensitive", () => {
    assert.deepEqual(pairs("Colour and BEHAVIOUR"), [
      ["Colour", "color"],
      ["BEHAVIOUR", "behavior"],
    ]);
  });

  it("leaves US spellings alone", () => {
    for (const text of [
      "artifact color favorite behavior center license organization",
      "recognize organize optimize normalize analyze catalog program",
      "traveled canceled dialed labeled modeled signaled",
      "defense offense pretense gray aging skeptical",
      "toward afterward backward upward downward",
    ]) {
      assert.deepEqual(pairs(text), [], text);
    }
  });

  it("leaves words that merely contain a British stem alone", () => {
    for (const text of [
      "the row forwards the mail", // US verb; the noun is "forward"
      "the analysis and its analyses", // US noun and plural
      "a programmer in a program", // not "programme"
      "enrolled students", // doubled l is US
      "a fulfilled promise, fulfilling work", // doubled l is US
      "a cancellation and a canceled booking", // US forms
      "a parameter and a diameter", // neither contains "metre"
      "practiced and practiced", // US verb is "practiced"
    ]) {
      assert.deepEqual(pairs(text), [], text);
    }
  });

  it("skips lockfiles, non-English catalogs, baseline records, the guard itself and the vendored signudoc tree", () => {
    for (const file of [
      "package-lock.json",
      "mobile/package-lock.json",
      "pnpm-lock.yaml",
      "Cargo.lock",
      "Gemfile.lock",
      "scripts/us-english-baseline.json",
      "frontend/scripts/us-english-baseline.json",
      "scripts/check-us-english.mjs",
      "scripts/check-us-english.test.mjs",
    ]) {
      assert.equal(isSkipped(file), true, file);
    }
    assert.equal(isSkipped("conf/locale/de/LC_MESSAGES/django.po"), true);
    assert.equal(isSkipped("apps/web/public/locales/fr/translation.json"), true);
    assert.equal(isSkipped("apps/web/public/locales/en/translation.json"), false);
    assert.equal(isSkipped("signudoc/README.md"), true);
    assert.equal(isSkipped("signudoc/src/lib/services/signing-providers.ts"), true);
    assert.equal(isSkipped("signudoc-fork/README.md"), false);
    assert.equal(isSkipped("docs/Guide.md"), false);
  });

  it("allows a baseline count and reports anything beyond it", () => {
    const findings = [
      { file: "a.md", word: "colour", use: "color" },
      { file: "a.md", word: "Colour", use: "color" },
      { file: "b.md", word: "cancelled", use: "canceling / canceled" },
    ];
    const result = applyBaseline(findings, { "a.md": { colour: 1 } });
    assert.equal(result.baselined, 1);
    assert.deepEqual(result.kept.map((hit) => hit.file), ["a.md", "b.md"]);
  });

  it("leaves valid US variants and names alone", () => {
    for (const text of [
      "grey towards afterwards backwards upwards downwards",
      "whilst amongst amidst a judgement and an acknowledgement",
      "a catalogue of sizeable moustaches",
      "a two-storey building, mould, a theatre and the town centre",
      "Spectre, the MITRE Corporation, Tyre in Lebanon, draught beer",
    ]) {
      assert.deepEqual(pairs(text), [], text);
    }
  });

  it("reports every occurrence with its offset", () => {
    const found = findBritish("colour, then colour");
    assert.deepEqual(found.map((hit) => hit.index), [0, 13]);
  });
});
