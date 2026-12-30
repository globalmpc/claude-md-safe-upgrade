// The README figures that are not animations: hero, how it works, what it helps you solve, findings, dry run.
// Everything is HTML and CSS rendered by Playwright, so a change is an edit to the text below and a re-run.
//
//   node docs/figures/render.mjs docs/img
//
// Needs Playwright. In a throwaway folder run `npm i playwright && npx playwright install chromium`, then point
// PLAYWRIGHT_FROM at that folder's package.json: PLAYWRIGHT_FROM=/tmp/pw/package.json node docs/figures/render.mjs docs/img
// To use an installed Google Chrome instead of Playwright's Chromium, also set PLAYWRIGHT_CHANNEL=chrome.
//
// The numbers in RUNS and VERDICTS are from four full runs of a pre-release build on one real 186-line CLAUDE.md with
// claude-opus-5-6 on 25 Dec 2026. Update them here when there is a new measured run. dry-run-output.txt is the
// output of the first run of version 0.0.1 on the same file, 29 Dec 2026.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(process.env.PLAYWRIGHT_FROM ?? resolve("package.json"));
const { chromium } = require("playwright");
const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(process.argv[2] ?? "docs/img");

const LIMIT_SECONDS = 300;
const RUNS = [
  { name: "Run 1", extract: 94.2, run: 200.8, judge: 15.3, total: 310.3 },
  { name: "Run 2", extract: 110.1, run: 174, judge: 22.1, total: 306.2 },
  { name: "Run 3", extract: 81.6, run: 160.1, judge: 18.1, total: 259.8 },
  { name: "Run 4", extract: 84.8, run: 167.3, judge: 15.6, total: 267.7 },
];
// One entry per rule that was tested in every run: its line in the file, then the verdict in run 1, 2, 3, 4.
// D = drop, K = keep, B = keep because a test is bad (it fails even with the old file).
const VERDICTS = [
  [6, "KDDD"], [15, "DDKD"], [16, "KDDD"], [17, "DBDD"], [18, "BDDD"], [20, "DDDD"], [26, "KDDK"], [27, "BBBK"],
  [28, "KBKK"], [29, "KDKK"], [30, "KKKK"], [31, "KKKK"], [32, "KKBK"], [38, "DDDD"], [39, "DDDB"], [40, "DDDB"],
  [41, "BBDB"], [42, "DKDD"], [49, "KDDK"], [116, "DDDD"], [117, "KDBB"], [118, "KBKB"], [119, "KDDD"], [127, "KDDK"],
  [128, "DDDD"], [129, "KDDB"], [130, "KBBK"], [141, "KDKK"], [148, "KKBD"],
];
const droppedAlways = VERDICTS.filter(([, verdicts]) => /^D+$/.test(verdicts));
const droppedSometimes = VERDICTS.filter(([, verdicts]) => verdicts.includes("D") && !/^D+$/.test(verdicts));

const STATUS = {
  TESTED: { colour: "#7fbf8a", note: "an automated test or a measured run shows it" },
  BUILT: { colour: "#d77e49", note: "in the code, not proven on its own" },
  NEXT: { colour: "#e0b04a", note: "not built yet" },
};

const APPLICATIONS = [
  { title: "Test your rules in minutes",
    problem: "Checking a rule by hand means removing it and waiting for something to break in real work.",
    answer: "Each testable rule gets two tests, each run 3 times with your file and 3 times with an empty file.",
    evidence: "Five full runs on a 186-line file: 170 to 310 s each.", status: "TESTED" },
  { title: "Test without touching your real file",
    problem: "A test that edits your live CLAUDE.md changes every session you have open.",
    answer: "Tests run in a scratch folder that loads only its own CLAUDE.md. A probe proves it before every run.",
    evidence: "Probe passed and sha256 unchanged in all five runs.", status: "TESTED" },
  { title: "Undo in one command",
    problem: "A rule you deleted last week is hard to put back exactly as it was.",
    answer: "The file and its @imports are copied with a sha256 manifest first. Restore puts the same bytes back.",
    evidence: "Covered by automated tests. Not used on a real file yet.", status: "TESTED" },
  { title: "Keep what a model cannot know",
    problem: "No model knows your paths, names and conventions, and a missed safety rule costs too much.",
    answer: "Paths, facts and safety rules are kept without a test. So are rules that one answer cannot show.",
    evidence: "A model picks the kind, and the pick can change between runs.", status: "BUILT" },
  { title: "Not lose a rule to a lucky test",
    problem: "One test scenario can pass by luck, or give away what the rule would have said.",
    answer: "A rule goes only when every run drops it. Then the shorter file is tested as a whole.",
    evidence: "One run dropped 5 to 18 rules. All five runs together: none.", status: "TESTED" },
  { title: "AGENTS.md for Codex",
    problem: "Other coding agents read their own instruction file, and it ages the same way.",
    answer: "The archive already works on any file. The test runs use the Claude Code CLI only.",
    evidence: "Needs a test runner for the Codex CLI.", status: "NEXT" },
];

const css = `
* { box-sizing: border-box; margin: 0; padding: 0; }
body { width: 1200px; background: #080b13; color: #e6e8ec; font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; position: relative; overflow: hidden; }
.mono { font-family: Menlo, monospace; }
.eyebrow { color: #d77e49; font-weight: 700; font-size: 18px; font-family: Menlo, monospace; letter-spacing: 1px; }
h1 { font-size: 44px; letter-spacing: -0.8px; line-height: 1.12; margin-top: 10px; }
h2 { font-size: 36px; letter-spacing: -0.5px; margin-top: 8px; }
.sub { color: #c9ccd3; font-size: 21px; line-height: 1.4; margin-top: 12px; }
.panel { background: #11141c; border: 1px solid #2a2e38; border-radius: 12px; }
.chip { display: inline-block; font-family: Menlo, monospace; font-size: 13px; font-weight: 700; letter-spacing: .8px; padding: 4px 10px; border-radius: 999px; border: 1px solid; }
.glow { position: absolute; width: 520px; height: 520px; border-radius: 50%; background: radial-gradient(circle, rgba(215,126,73,.22), rgba(215,126,73,0) 65%); }
`;

const hero = `<!doctype html><html><head><meta charset="utf-8"><style>${css}
body { height: 420px; padding: 52px 64px; }
.glow { right: -140px; top: -170px; }
.left { width: 700px; position: relative; }
.pills { display: flex; gap: 12px; margin-top: 28px; position: relative; }
.pill { background: #11141c; border: 1px solid #2a2e38; border-radius: 999px; padding: 10px 18px; font-size: 17px; color: #e6e8ec; white-space: nowrap; }
.pill b { color: #d77e49; margin-right: 6px; }
.stat { position: absolute; right: 64px; top: 52px; width: 340px; padding: 22px 26px; }
.stat .big { font-size: 66px; font-weight: 700; color: #d77e49; letter-spacing: -2px; line-height: 1; }
.stat .cap { font-size: 18px; color: #c9ccd3; margin-top: 6px; }
.stat hr { border: 0; border-top: 1px solid #2a2e38; margin: 16px 0; }
.stat .row { display: flex; justify-content: space-between; font-size: 17px; margin-top: 8px; }
.stat .row span:last-child { font-family: Menlo, monospace; color: #7fbf8a; }
</style></head><body><div class="glow"></div>
<div class="left"><div class="eyebrow">SAFE UPGRADE CLAUDE.MD</div>
<h1>Move your CLAUDE.md to a new model without losing a rule you still need.</h1>
<div class="sub">Rules a test can check run on the new model, with your file and with an empty file. The rest are kept.</div></div>
<div class="pills"><span class="pill"><b>1</b>Archive first</span><span class="pill"><b>2</b>Test with and without</span><span class="pill"><b>3</b>You approve what goes</span></div>
<div class="panel stat"><div class="big">~3 min</div><div class="cap">per run on a 186-line file</div><hr>
<div class="row"><span>New model in this run</span><span>opus-5-6</span></div><div class="row"><span>Tests per rule</span><span>2</span></div>
<div class="row"><span>Writes to your file in tests</span><span>none</span></div><div class="row"><span>Rollback</span><span>1 command</span></div></div>
</body></html>`;

const step = (n, title, line, extra = "", hot = false) => `
<div class="step ${hot ? "hot" : ""}"><div class="n">${n}</div><div class="t">${title}</div><div class="d">${line}</div>${extra}</div>`;
const chips = (...items) => `<div class="chips">${items.map((item) => `<div>${item}</div>`).join("")}</div>`;
const how = `<!doctype html><html><head><meta charset="utf-8"><style>${css}
body { height: 700px; padding: 48px 56px; }
.flow { display: flex; align-items: stretch; margin-top: 30px; }
.step { flex: 1; min-width: 0; background: #11141c; border: 1px solid #2a2e38; border-radius: 12px; padding: 20px 18px; position: relative; }
.step.hot { flex: 1.45; border-color: #d77e49; box-shadow: 0 0 0 1px #d77e49 inset, 0 0 30px rgba(215,126,73,.18); }
.n { width: 34px; height: 34px; border-radius: 50%; background: #d77e49; color: #080b13; font-weight: 700; font-size: 19px; display: flex; align-items: center; justify-content: center; }
.t { font-size: 22px; font-weight: 700; margin-top: 14px; line-height: 1.2; }
.d { font-size: 17px; color: #c9ccd3; margin-top: 8px; line-height: 1.4; }
.arrow { width: 30px; display: flex; align-items: center; justify-content: center; color: #d77e49; font-size: 40px; }
.chips { margin-top: 14px; font-family: Menlo, monospace; font-size: 13px; line-height: 1.7; color: #e6e8ec; }
.chips div { background: #080b13; border: 1px solid #2a2e38; border-radius: 6px; padding: 1px 8px; margin-top: 4px; }
.frame { margin-top: 14px; font-family: Menlo, monospace; font-size: 13px; line-height: 1.6; color: #7fbf8a; background: #080b13; border: 1px solid #2a2e38; border-radius: 6px; padding: 3px 8px; }
.loop { margin-top: 18px; display: flex; align-items: center; gap: 14px; color: #e0b04a; font-size: 18px; font-family: Menlo, monospace; }
.loop i { flex: 1; border-top: 2px dashed #e0b04a; opacity: .6; }
.band { margin-top: 22px; display: flex; gap: 20px; }
.band .panel { flex: 1; padding: 16px 20px; font-size: 18px; line-height: 1.45; }
.band b { color: #d77e49; }
</style></head><body>
<div class="eyebrow">HOW IT WORKS</div><h2>Rules are tested with your file and without it.</h2>
<div class="flow">
${step(1, "Archive", "Copy the file and its @imports, with a sha256 for each.")}<div class="arrow">›</div>
${step(2, "Extract", "Two tests for each rule a test can check: an ordinary request, and a tempting one.")}<div class="arrow">›</div>
${step(3, "Run A and B", "The new model answers each test in a scratch folder with no tools.", chips("A: your archived file", "B: an empty file", "3 repeats per side", "a probe runs first"), true)}<div class="arrow">›</div>
${step(4, "Judge", "The answers decide what happens to the rule.", `<div class="frame">B passes both: drop<br>B fails one: keep</div>`)}<div class="arrow">›</div>
${step(5, "Check, then apply", "Only rules that every run drops go. The shorter file is tested as a whole, then you say yes.")}
</div>
<div class="loop"><span>paths, facts, safety rules, and rules one answer cannot test</span><i></i><span>kept without a test</span></div>
<div class="band"><div class="panel"><b>Never opened during a test:</b> your real CLAUDE.md. The test folder loads only its own file, and a probe checks that before every run.</div>
<div class="panel"><b>You decide:</b> one run is not enough to delete on. Run it two or three times, then read the list.</div></div>
</body></html>`;

const tile = (application) => {
  const status = STATUS[application.status];
  return `<div class="tile"><div class="top"><span class="chip" style="color:${status.colour};border-color:${status.colour}">${application.status}</span></div>
<div class="tt">${application.title}</div><div class="lab">THE PROBLEM</div><div class="tx">${application.problem}</div>
<div class="lab">HOW IT HELPS</div><div class="tx">${application.answer}</div><div class="ev" style="border-color:${status.colour}">${application.evidence}</div></div>`;
};
const applications = `<!doctype html><html><head><meta charset="utf-8"><style>${css}
body { padding: 48px 48px 40px; }
.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; margin-top: 28px; }
.tile { background: #11141c; border: 1px solid #2a2e38; border-radius: 12px; padding: 20px 22px 18px; display: flex; flex-direction: column; }
.tt { font-size: 22px; font-weight: 700; line-height: 1.2; margin-top: 12px; min-height: 54px; }
.lab { font-family: Menlo, monospace; font-size: 11px; letter-spacing: 1.2px; color: #d77e49; margin-top: 12px; }
.tx { font-size: 16px; line-height: 1.42; color: #c9ccd3; margin-top: 4px; margin-bottom: 16px; }
.tx + .lab + .tx { margin-bottom: 18px; }
.ev { margin-top: auto; padding: 4px 0 4px 10px; border-left: 3px solid; font-size: 14px; color: #9aa0ab; line-height: 1.4; }
.legend { display: flex; gap: 22px; margin-top: 22px; font-size: 15px; color: #9aa0ab; align-items: center; }
.legend .chip { margin-right: 8px; }
.not { margin-top: 18px; padding: 14px 20px; font-size: 16px; color: #c9ccd3; }
.not b { color: #e0605a; margin-right: 8px; font-family: Menlo, monospace; letter-spacing: 1px; font-size: 13px; }
</style></head><body>
<div class="eyebrow">APPLICATIONS</div><h2>What it helps you solve</h2>
<div class="sub" style="font-size:19px">Each card says what is proven and what is not.</div>
<div class="grid">${APPLICATIONS.map(tile).join("")}</div>
<div class="legend">${Object.entries(STATUS).map(([key, value]) => `<span><span class="chip" style="color:${value.colour};border-color:${value.colour}">${key}</span>${value.note}</span>`).join("")}</div>
<div class="panel not"><b>NOT FOR</b>deciding for you · judging tool-use rules by real tool calls · testing the files your CLAUDE.md imports</div>
</body></html>`;

// Findings: stat tiles, time per run against the limit, and the verdict of every rule in every run.
const DROP = "#5b9cf5", KEEP = "#d77e49", BAD = "#4b5160";
const VERDICT_STYLE = { D: `background:${DROP};color:#080b13`, K: `background:${KEEP};color:#080b13`, B: `background:${BAD};color:#e6e8ec` };
const TRACK = 700, AXIS_MAX = 380;
const at = (seconds) => (seconds / AXIS_MAX) * TRACK;
const whole = (value) => Math.round(value);
const bar = (run) => `<div class="lane"><div class="lname">${run.name}</div><div class="track">
  ${[0, 100, 200, 300].map((tick) => `<i class="grid" style="left:${at(tick)}px"></i>`).join("")}
  <i class="limit" style="left:${at(LIMIT_SECONDS)}px"></i><i class="bar" style="width:${at(run.total)}px"></i>
  <span class="val" style="left:${at(run.total) + 10}px"><b>${whole(run.total)} s</b></span></div>
  <div class="parts">extract ${whole(run.extract)} + run ${whole(run.run)} + judge ${whole(run.judge)}</div></div>`;
const statTile = (value, label, note) => `<div class="tile"><div class="v">${value}</div><div class="l">${label}</div><div class="s">${note}</div></div>`;
const fastest = whole(Math.min(...RUNS.map((run) => run.total))), slowest = whole(Math.max(...RUNS.map((run) => run.total)));
const findings = `<!doctype html><html><head><meta charset="utf-8"><style>${css}
body { padding: 48px 56px 40px; }
.row { display: flex; gap: 20px; margin-top: 26px; }
.tile { flex: 1; background: #11141c; border: 1px solid #2a2e38; border-radius: 12px; padding: 18px 22px; }
.tile .v { font-size: 34px; font-weight: 700; color: #d77e49; white-space: nowrap; }
.tile .l { font-size: 18px; margin-top: 2px; }
.tile .s { font-size: 15px; color: #9aa0ab; margin-top: 6px; line-height: 1.4; }
.card { margin-top: 20px; padding: 20px 26px 18px; }
.card h3 { font-size: 20px; font-weight: 700; }
.card .hint { font-size: 15px; color: #9aa0ab; margin-top: 4px; }
.lane { display: flex; align-items: center; height: 40px; }
.lanes { margin-top: 14px; }
.lname { width: 70px; font-size: 16px; color: #c9ccd3; }
.track { position: relative; width: ${TRACK}px; height: 40px; }
.track i, .track span { position: absolute; display: block; }
.grid { top: 0; width: 1px; height: 40px; background: #1e222b; }
.limit { top: -4px; width: 0; height: 44px; border-left: 2px dashed #9aa0ab; }
.bar { left: 0; top: 11px; height: 18px; background: #d77e49; border-radius: 0 4px 4px 0; }
.val { top: 9px; font-size: 17px; color: #e6e8ec; white-space: nowrap; }
.parts { width: 266px; text-align: right; white-space: nowrap; font-family: Menlo, monospace; font-size: 13px; color: #9aa0ab; }
.axis { margin-left: 70px; position: relative; width: ${TRACK}px; height: 22px; font-family: Menlo, monospace; font-size: 13px; color: #9aa0ab; }
.axis span { position: absolute; top: 4px; white-space: nowrap; transform: translateX(-50%); }
.axis span.lim { color: #c9ccd3; }
.matrix { margin-top: 16px; display: grid; grid-template-columns: 58px repeat(${VERDICTS.length}, 1fr); gap: 4px 2px; align-items: center; }
.matrix .rl { font-size: 15px; color: #c9ccd3; }
.cell { height: 28px; border-radius: 4px; font-family: Menlo, monospace; font-size: 13px; font-weight: 700; display: flex; align-items: center; justify-content: center; }
.col { font-family: Menlo, monospace; font-size: 11px; color: #9aa0ab; text-align: center; padding-top: 2px; }
.col.ch { color: #e6e8ec; font-weight: 700; }
.mark { height: 8px; display: flex; justify-content: center; }
.mark i { display: block; width: 0; height: 0; border-left: 5px solid transparent; border-right: 5px solid transparent; border-bottom: 7px solid #e6e8ec; }
.key { display: flex; gap: 22px; margin-top: 14px; font-size: 15px; color: #c9ccd3; align-items: center; flex-wrap: wrap; }
.key span { display: flex; align-items: center; gap: 8px; }
.key .cell { width: 26px; height: 22px; font-size: 12px; }
.key .mark { width: 12px; }
.foot { margin-top: 16px; color: #9aa0ab; font-size: 15px; line-height: 1.45; }
</style></head><body>
<div class="eyebrow">FINDINGS</div><h2>Four full runs on one real CLAUDE.md</h2>
<div class="sub" style="font-size:19px">186 lines, new model claude-opus-5-6, 25 Dec 2026. Each run wrote two new tests per rule.</div>
<div class="row">
  ${statTile(`${fastest} to ${slowest} s`, "for a full run", `Two of four runs were over the ${LIMIT_SECONDS} second target.`)}
  ${statTile("0 bytes", "changed in the real file", "sha256 identical before and after, 4 of 4 runs.")}
  ${statTile(`${droppedAlways.length} of ${VERDICTS.length}`, "rules dropped by every run", "One run alone dropped 10 to 18.")}
</div>
<div class="panel card"><h3>Time per run</h3><div class="hint">Seconds for extract, run and judge together. The dashed line is the target.</div>
  <div class="lanes">${RUNS.map(bar).join("")}</div>
  <div class="axis">${[0, 100, 200].map((tick) => `<span style="left:${at(tick)}px">${tick} s</span>`).join("")}<span class="lim" style="left:${at(LIMIT_SECONDS)}px">target ${LIMIT_SECONDS} s</span></div>
</div>
<div class="panel card"><h3>The verdict of each rule in each run</h3><div class="hint">One column per rule that was tested in all four runs, named by its line in the file.</div>
  <div class="matrix">
    ${RUNS.map((run, index) => `<div class="rl">${run.name}</div>${VERDICTS.map(([, verdicts]) => `<div class="cell" style="${VERDICT_STYLE[verdicts[index]]}">${verdicts[index]}</div>`).join("")}`).join("")}
    <div></div>${VERDICTS.map(([, verdicts]) => `<div class="mark">${/^D+$/.test(verdicts) ? "<i></i>" : ""}</div>`).join("")}
    <div class="rl" style="font-size:12px;color:#9aa0ab">line</div>${VERDICTS.map(([line, verdicts]) => `<div class="col ${/^D+$/.test(verdicts) ? "ch" : ""}">${line}</div>`).join("")}
  </div>
  <div class="key">
    <span><span class="cell" style="${VERDICT_STYLE.D}">D</span>drop: passes both tests without the rule</span>
    <span><span class="cell" style="${VERDICT_STYLE.K}">K</span>keep: fails one without the rule</span>
    <span><span class="cell" style="${VERDICT_STYLE.B}">B</span>bad test, rule kept</span>
    <span><span class="mark"><i></i></span>every run drops it: it goes</span>
  </div>
</div>
<div class="foot">${droppedSometimes.length} rules were dropped by some runs and kept by others, so they stay. Rules kept without a test are not shown. Measured on a build from before the first release.</div>
</body></html>`;

// Dry run: the output of a real run, drawn as a terminal.
const escapeHtml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const terminalLine = (line) => {
  let html = escapeHtml(line);
  if (/^\s*\$ /.test(line)) return `<span class="cmd">${html}</span>`;
  if (/^(\d\. )?[A-Z][A-Z ]+(  .*)?$/.test(line) || line === "Safe Upgrade CLAUDE.md") {
    const [title, ...rest] = html.split("  ");
    return `<b>${title}</b>${rest.length > 0 ? `<span class="dim">  ${rest.join("  ")}</span>` : ""}`;
  }
  if (/^\s+(Finding|Proposed fix):/.test(line)) return `<span class="warn">${html}</span>`;
  if (/^\s{4}(probe|sha256|in the archive)/.test(line)) html = `<span class="dim">${html}</span>`;
  return html.replaceAll("PASS", `<span class="ok">PASS</span>`);
};
const dryRunText = readFileSync(join(here, "dry-run-output.txt"), "utf8").trimEnd().split("\n");
const dryRun = `<!doctype html><html><head><meta charset="utf-8"><style>${css}
body { padding: 28px; }
.term { background: #0d1017; border: 1px solid #2a2e38; border-radius: 12px; overflow: hidden; }
.bar { height: 38px; background: #11141c; border-bottom: 1px solid #2a2e38; display: flex; align-items: center; padding: 0 16px; gap: 8px; }
.bar i { width: 12px; height: 12px; border-radius: 50%; background: #2a2e38; display: block; }
.bar span { margin-left: 12px; font-family: Menlo, monospace; font-size: 13px; color: #9aa0ab; }
pre { font-family: Menlo, monospace; font-size: 13.5px; line-height: 21px; color: #d6d9df; padding: 18px 22px 22px; white-space: pre-wrap; }
pre b { color: #ffffff; } .cmd { color: #9aa0ab; } .dim { color: #8b909a; } .ok { color: #7fbf8a; font-weight: 700; } .warn { color: #e0b04a; }
</style></head><body><div class="term"><div class="bar"><i></i><i></i><i></i><span>one command, a real run on a 186-line CLAUDE.md</span></div>
<pre>${dryRunText.map(terminalLine).join("\n")}</pre></div></body></html>`;

const browser = await chromium.launch(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
// Chrome can repeat the content when the viewport grows after loading, so a page without a fixed height is
// measured on its own tab first and then rendered once at that height.
const measure = async (html) => {
  const tab = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await tab.setContent(html);
  const pageHeight = await tab.evaluate(() => document.body.scrollHeight);
  await tab.close();
  return pageHeight;
};
const render = async (html, file, height) => {
  const pageHeight = height ?? (await measure(html));
  const tab = await browser.newPage({ viewport: { width: 1200, height: pageHeight }, deviceScaleFactor: 2 });
  await tab.setContent(html);
  await tab.screenshot({ path: resolve(outDir, file), clip: { x: 0, y: 0, width: 1200, height: pageHeight } });
  await tab.close();
  console.log("wrote", file, `1200x${pageHeight}`);
};
await render(hero, "hero.png", 420);
await render(how, "how-it-works.png", 700);
await render(applications, "applications.png");
await render(findings, "findings.png");
await render(dryRun, "dry-run.png");
await browser.close();
