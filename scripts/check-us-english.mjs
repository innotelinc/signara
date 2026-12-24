#!/usr/bin/env node
/**
 * Guard: US English in tracked text.
 *
 * This repository is written in US English. The spellings had drifted in
 * strings, docs, comments and identifiers, and a hand sweep fixed them once.
 * This check keeps them from coming back: it reads every tracked text file
 * (`git ls-files`, so `.env` templates such as `.env.example` and
 * `deploy/coolify/.env.coolify.example` are included, while a gitignored
 * `.env` is not) and fails on a British form.
 *
 *   npm run check:us-english                      # the whole repository
 *   node scripts/check-us-english.mjs apps/bridge # one project, or any paths
 *   node scripts/check-us-english.mjs --write-baseline scripts/us-english-baseline.json
 *   node scripts/check-us-english.mjs --baseline scripts/us-english-baseline.json
 *
 * A baseline records today's findings so a fork with pre-existing debt can adopt
 * the guard: an occurrence beyond the recorded count still fails. Generated
 * lockfiles, non-English translation catalogs and the baseline record itself are
 * not this project's prose and are skipped — the baseline quotes every British
 * form it counts, and it did not exist when it was written. The vendored
 * `signudoc/` tree is the upstream SignuDoc project imported as-is; it keeps
 * its own prose and spelling, so this repository's guard does not scan it.
 *
 * Exit status: 0 clean, 1 findings, 2 no Git checkout or unreadable baseline.
 *
 * RULES is the authority on what counts as British; add a pair there rather
 * than changing text by hand. A legitimate quotation can be exempted two ways:
 *
 *   - put `us-english-ignore` anywhere on the line, or
 *   - add the path to ALLOWED_FILES with a comment saying why. Only this script
 *     and its test need that today: they have to name the forms.
 *
 * Deliberately not rules: "forwards" (the US verb — the noun is "forward"),
 * "analyses" and "analysis" (the US plural and noun), "cancellation" (US),
 * and "fulfilled"/"fulfilling" (the doubled l is correct in both). Nor are
 * forms that are ordinary US prose or live in names, where a finding would be
 * noise: "grey", "towards", "afterwards", "backwards", "upwards",
 * "downwards", "whilst", "amongst", "amidst", "judgement",
 * "acknowledgement", "catalogue", "sizeable", "moustache", "storey",
 * "mould", "theatre", "centre" (Centre College), "spectre" (the CPU
 * vulnerability), "mitre" (MITRE), "tyre" (Tyre, Lebanon) and "draught"
 * (draught beer).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const RULES = [
  { pattern: "artefacts?", use: "artifact" },
  { pattern: "favourites?", use: "favorite" },
  { pattern: "favour(?:able|ably|ed|ing|s)?", use: "favor" },
  { pattern: "flavours?|flavoured|flavouring", use: "flavor" },
  { pattern: "saviours?|savoured|savouring", use: "savor" },
  { pattern: "colours?|coloured|colourful|colouring", use: "color" },
  { pattern: "behaviours?|behavioural", use: "behavior" },
  { pattern: "licences?", use: "license" },
  { pattern: "organis(?:e|ed|es|er|ers|ing|ation|ations)", use: "organize / organization" },
  { pattern: "initialis(?:e|ed|es|ing|ation|ations)", use: "initialize" },
  { pattern: "normalis(?:e|ed|es|ing|ation|ations)", use: "normalize" },
  { pattern: "serialis(?:e|ed|es|ing|ation|ations)", use: "serialize" },
  { pattern: "analys(?:e|ed|ing)", use: "analyze" },
  { pattern: "programmes?", use: "program" },
  { pattern: "recognis(?:e|ed|es|ing)", use: "recognize" },
  { pattern: "apologis(?:e|ed|es|ing)", use: "apologize" },
  { pattern: "prioritis(?:e|ed|es|ing|ation)", use: "prioritize" },
  { pattern: "customis(?:e|ed|es|ing|ation)", use: "customize" },
  { pattern: "optimis(?:e|ed|es|ing|ation)", use: "optimize" },
  { pattern: "summaris(?:e|ed|es|ing|ation)", use: "summarize" },
  { pattern: "utilis(?:e|ed|es|ing|ation)", use: "utilize" },
  { pattern: "emphasis(?:e|ed|es|ing)", use: "emphasize" },
  { pattern: "minimis(?:e|ed|es|ing)", use: "minimize" },
  { pattern: "maximis(?:e|ed|es|ing)", use: "maximize" },
  { pattern: "realis(?:e|ed|es|ing|ation)", use: "realize" },
  { pattern: "sanitis(?:e|ed|es|ing|ation)", use: "sanitize" },
  { pattern: "fulfils?|fulfilment", use: "fulfill / fulfillment" },
  { pattern: "enrols?|enrolments?", use: "enroll / enrollment" },
  { pattern: "defences?", use: "defense" },
  { pattern: "offences?", use: "offense" },
  { pattern: "pretences?", use: "pretense" },
  { pattern: "modelling|modelled", use: "modeling / modeled" },
  { pattern: "labelling|labelled", use: "labeling / labeled" },
  { pattern: "cancelling|cancelled", use: "canceling / canceled" },
  { pattern: "travelling|travelled|travellers?", use: "traveling / traveled / traveler" },
  { pattern: "fuelling|fuelled", use: "fueling / fueled" },
  { pattern: "dialling|dialled", use: "dialing / dialed" },
  { pattern: "signalling|signalled", use: "signaling / signaled" },
  { pattern: "totalling|totalled", use: "totaling / totaled" },
  { pattern: "equalling|equalled", use: "equaling / equaled" },
  { pattern: "levelling|levelled", use: "leveling / leveled" },
  { pattern: "marvellous", use: "marvelous" },
  { pattern: "jewellery", use: "jewelry" },
  { pattern: "counsellors?|counselling", use: "counselor / counseling" },
  { pattern: "neighbours?|neighbourhoods?", use: "neighbor / neighborhood" },
  { pattern: "honours?|honoured|honourable|honourably", use: "honor" },
  { pattern: "rumours?", use: "rumor" },
  { pattern: "humours?", use: "humor" },
  { pattern: "labours?|laboured|labourers?", use: "labor" },
  { pattern: "odours?", use: "odor" },
  { pattern: "vapours?", use: "vapor" },
  { pattern: "armours?|armoured", use: "armor" },
  { pattern: "endeavours?|endeavoured|endeavouring", use: "endeavor" },
  { pattern: "vigour|rigour", use: "vigor / rigor" },
  { pattern: "harbours?", use: "harbor" },
  { pattern: "parlours?", use: "parlor" },
  { pattern: "splendour", use: "splendor" },
  { pattern: "tumours?", use: "tumor" },
  { pattern: "clamour", use: "clamor" },
  { pattern: "metres?", use: "meter" },
  { pattern: "litres?", use: "liter" },
  { pattern: "fibres?", use: "fiber" },
  { pattern: "cheques?", use: "check" },
  { pattern: "kerbs?", use: "curb" },
  { pattern: "ploughs?|ploughed|ploughing", use: "plow" },
  { pattern: "manoeuvres?|manoeuvred|manoeuvring", use: "maneuver" },
  { pattern: "aluminium", use: "aluminum" },
  { pattern: "sulph(?:ur|uric|ate|ates)", use: "sulfur / sulfate" },
  { pattern: "smoulders?|smouldered|smouldering", use: "smolder" },
  { pattern: "cosy", use: "cozy" },
  { pattern: "calibres?", use: "caliber" },
  { pattern: "sombres?", use: "somber" },
  { pattern: "lustres?", use: "luster" },
  { pattern: "ochres?", use: "ocher" },
  { pattern: "sabres?", use: "saber" },
  { pattern: "pyjamas", use: "pajamas" },
  { pattern: "speciality|specialities", use: "specialty" },
  { pattern: "orientated", use: "oriented" },
  { pattern: "learnt", use: "learned" },
  { pattern: "spelt", use: "spelled" },
  { pattern: "maths", use: "math" },
  { pattern: "practis(?:e|ed|es|ing)", use: "practice" },
  { pattern: "ageing", use: "aging" },
  { pattern: "sceptics?|sceptical|scepticism", use: "skeptic / skeptical / skepticism" },
  { pattern: "saleable", use: "salable" },
  { pattern: "likeable", use: "likable" },
  { pattern: "enquir(?:y|ies)", use: "inquiry" },
  { pattern: "skilful", use: "skillful" },
  { pattern: "wilful", use: "willful" },
  { pattern: "instalments?", use: "installment" },
];

/** Files that have to spell the British forms in order to check for them. */
const ALLOWED_FILES = new Set(["scripts/check-us-english.mjs", "scripts/check-us-english.test.mjs"]);

/** The recorded findings themselves: each entry quotes the form it counts. */
const BASELINE_FILE = /(^|\/)us-english-baseline\.json$/;

/** A line carrying this marker is a quotation, not this repository's spelling. */
const IGNORE_MARKER = "us-english-ignore";

/** Generated manifests: their strings belong to dependencies, not this prose. */
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock)$/;

/** Translation catalogs: only the English one is this project's text. */
const TRANSLATION_CATALOG = /(^|\/)(locales?)\/([^/]+)\//;

/** Imported upstream projects that answer to their own conventions, not this guard. */
const VENDORED_TREES = ["signudoc/"];

/** Whether this path is outside what the guard checks. */
export function isSkipped(file) {
  if (ALLOWED_FILES.has(file)) return true;
  if (VENDORED_TREES.some((prefix) => file.startsWith(prefix))) return true;
  if (LOCKFILE.test(file)) return true;
  if (BASELINE_FILE.test(file)) return true;
  const catalog = TRANSLATION_CATALOG.exec(file);
  return Boolean(catalog && !/^en(?:[-_]|$)/i.test(catalog[3]));
}

const COMBINED = new RegExp(`\\b(?:${RULES.map((rule) => rule.pattern).join("|")})\\b`, "gi");
const MATCHERS = RULES.map((rule) => ({ use: rule.use, regex: new RegExp(`^(?:${rule.pattern})$`, "i") }));

/**
 * Every British form in `text`, in order, with the US spelling to use instead.
 * Exported so the test can pin the rules without touching the filesystem.
 */
export function findBritish(text) {
  const found = [];
  for (const match of text.matchAll(COMBINED)) {
    const word = match[0];
    const rule = MATCHERS.find((candidate) => candidate.regex.test(word));
    if (rule) found.push({ word, index: match.index ?? 0, use: rule.use });
  }
  return found;
}

/** Allow up to the recorded count of each word in each file; keep the rest. */
export function applyBaseline(findings, baseline) {
  const remaining = new Map();
  for (const [file, words] of Object.entries(baseline ?? {})) {
    for (const [word, count] of Object.entries(words ?? {})) {
      remaining.set(`${file}\0${word}`, Number(count) || 0);
    }
  }

  const kept = [];
  for (const finding of findings) {
    const key = `${finding.file}\0${finding.word.toLowerCase()}`;
    const left = remaining.get(key) ?? 0;
    if (left > 0) remaining.set(key, left - 1);
    else kept.push(finding);
  }
  return { kept, baselined: findings.length - kept.length };
}

function loadBaseline(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  return data && typeof data.findings === "object" ? data.findings : data;
}

/** Record every current finding, sorted, so the file diffs cleanly. */
function writeBaseline(findings, path) {
  const byFile = {};
  for (const finding of findings) {
    const word = finding.word.toLowerCase();
    byFile[finding.file] ??= {};
    byFile[finding.file][word] = (byFile[finding.file][word] ?? 0) + 1;
  }
  const recorded = {};
  for (const file of Object.keys(byFile).sort()) {
    recorded[file] = {};
    for (const word of Object.keys(byFile[file]).sort()) recorded[file][word] = byFile[file][word];
  }
  writeFileSync(path, `${JSON.stringify({ version: 1, findings: recorded }, null, 2)}\n`);
}

/** Every tracked path, NUL-separated so a name with spaces stays one entry. */
function trackedFiles(paths) {
  const args = ["ls-files", "-z"];
  if (paths.length > 0) args.push("--", ...paths);
  const output = execFileSync("git", args, { maxBuffer: 64 * 1024 * 1024 });
  return output.toString("utf8").split("\0").filter(Boolean);
}

function main(paths, options = {}) {
  const scope = paths.length > 0 ? paths.join(" ") : "repository";
  let files;
  try {
    files = trackedFiles(paths);
  } catch {
    console.error("check-us-english: git ls-files failed; run this inside the repository.");
    return 2;
  }

  const findings = [];
  let scanned = 0;

  for (const file of files) {
    if (isSkipped(file)) continue;

    let bytes;
    try {
      bytes = readFileSync(file);
    } catch {
      continue; // tracked but deleted in the working tree; a checkout will restore it
    }
    // A NUL in the first block means binary; tracked images and PDFs are not text.
    if (bytes.subarray(0, 8000).includes(0)) continue;

    const text = bytes.toString("utf8");
    if (!text) continue;
    scanned += 1;

    text.split(/\r?\n/).forEach((line, index) => {
      if (line.includes(IGNORE_MARKER)) return;
      for (const hit of findBritish(line)) {
        findings.push({ file, line: index + 1, ...hit });
      }
    });
  }

  if (options.writeBaseline) {
    writeBaseline(findings, options.writeBaseline);
    console.log(`check-us-english: wrote ${findings.length} finding(s) to ${options.writeBaseline}`);
    return 0;
  }

  let baselined = 0;
  let reported = findings;
  if (options.baseline) {
    let baseline;
    try {
      baseline = loadBaseline(options.baseline);
    } catch {
      console.error(`check-us-english: cannot read baseline ${options.baseline}`);
      return 2;
    }
    const result = applyBaseline(findings, baseline);
    reported = result.kept;
    baselined = result.baselined;
  }

  if (reported.length === 0) {
    const suffix = baselined > 0 ? `, ${baselined} baselined` : "";
    console.log(`check-us-english: ${scope} — ${scanned} tracked text file(s)${suffix}, ok`);
    return 0;
  }

  console.error(`check-us-english: ${reported.length} British spelling(s) in ${scope}:`);
  console.error("");
  for (const finding of reported.slice(0, 200)) {
    console.error(`  ${finding.file}:${finding.line}  ${finding.word} → use "${finding.use}"`);
  }
  if (reported.length > 200) console.error(`  … and ${reported.length - 200} more`);
  console.error("");
  console.error("Use the US form, or put `us-english-ignore` on a line that quotes one.");
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const options = {};
  const paths = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--baseline") options.baseline = args[(index += 1)];
    else if (args[index] === "--write-baseline") options.writeBaseline = args[(index += 1)];
    else paths.push(args[index]);
  }
  process.exitCode = main(paths, options);
}
