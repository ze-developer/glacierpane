#!/usr/bin/env node
// Layout check: state changes (hover, focus) must not move anything.
//
//   node variants/web/dev/layout-check.mjs [--steps '<JSON>'] [--port 5195] -- <app command …>
//
// Starts the app against the development host, optionally runs steps (e.g. opening a tab; same syntax as
// screenshot.mjs: click, wait, …), then moves the mouse over every operable element and compares the layout boxes
// (offsetLeft/Top/Width/Height, without CSS transforms) of all elements before and during the hover. Every difference
// is an error (exit 1).
// Several flows: --steps '[[…],[…]]' (list of step lists).
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const sep = process.argv.indexOf("--");
if (sep < 0) {
  console.error("Usage: layout-check.mjs [options] -- <app command …>");
  process.exit(2);
}
const { values } = parseArgs({
  args: process.argv.slice(2, sep),
  options: { steps: { type: "string" }, port: { type: "string", default: "5195" }, size: { type: "string", default: "1100x700" } },
});
const [w, h] = values.size.split("x").map(Number);
let flows = values.steps ? JSON.parse(values.steps) : [[]];
if (!Array.isArray(flows[0])) flows = [flows];

// Operable elements the mouse moves over.
const TARGETS = [
  "button",
  "[role=tab]",
  ".gp-checkbox",
  ".gp-textfield",
  ".gp-table td",
  ".gp-table th",
  ".gp-chart__hit",
  ".gp-chart__legend li > span",
  ".gp-trend__hit",
  ".gp-trend__line-hit",
  ".gp-glist__row",
  ".gp-player__strip",
  ".gp-progress__segment",
].join(", ");

const app = spawn(process.argv[sep + 1], process.argv.slice(sep + 2), {
  stdio: ["ignore", "ignore", "pipe"],
  env: { ...process.env, GLACIERPANE_HOST: new URL("./dev-host.mjs", import.meta.url).pathname, GLACIERPANE_DEV_PORT: values.port },
});
app.stderr.on("data", () => {});

const browser = await chromium.launch();
let failures = 0;
try {
  for (const flow of flows) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    for (let i = 0; ; i++) {
      try {
        await page.goto(`http://localhost:${values.port}/`);
        await page.waitForSelector(".gp-root *", { timeout: 2000 });
        break;
      } catch (e) {
        if (i > 30) throw e;
        await page.waitForTimeout(300);
      }
    }
    for (const step of flow) {
      if (step.click) await page.click(step.click);
      else if (step.wait) await page.waitForTimeout(step.wait);
      else if (step.expect) await page.waitForSelector(step.expect, { timeout: 3000 });
    }
    await page.mouse.move(1, h - 1);
    await page.waitForTimeout(400);

    const snapshot = () =>
      page.evaluate(() => {
        const out = {};
        // Numbers across all measurements: elements that appear later (e.g. rows of a virtualized list) must not get
        // an old number.
        const w = window;
        w.__gpLayoutN ??= 0;
        for (const el of document.querySelectorAll(".gp-root *")) {
          if (!(el instanceof HTMLElement)) continue;
          // Floating hints are intentionally only there on hover.
          if (el.closest(".gp-chart__tip, .gp-trend__tip")) continue;
          const id = el.dataset.gpLayoutId ?? (el.dataset.gpLayoutId = String(w.__gpLayoutN++));
          // Spacers are invisible; their width may change.
          if (el.classList.contains("gp-spacer")) continue;
          out[id] = `${el.offsetLeft},${el.offsetTop},${el.offsetWidth},${el.offsetHeight}|${el.textContent}`;
        }
        return out;
      });
    const describe = (id) =>
      page.evaluate((id) => {
        const el = document.querySelector(`[data-gp-layout-id="${id}"]`);
        return el ? `${el.tagName.toLowerCase()}.${[...el.classList].join(".")} „${(el.textContent ?? "").slice(0, 30)}"` : id;
      }, id);

    // Fixed elements instead of “the nth”: in virtualized lists rows appear and disappear while scrolling – a
    // positional locator would then point to another row. Elements that are gone are skipped.
    const targets = await page.$$(TARGETS);
    for (const t of targets) {
      if (!(await t.isVisible().catch(() => false))) continue;
      // First scroll there and measure without hover – scrolling is not a shift.
      if (!(await t.scrollIntoViewIfNeeded().then(() => true, () => false))) continue;
      await page.waitForTimeout(80);
      if (!(await t.isVisible().catch(() => false))) continue;
      await page.mouse.move(1, h - 1);
      await page.waitForTimeout(120);
      const base = await snapshot();
      if (!(await t.hover({ force: true, timeout: 2000 }).then(() => true, () => false))) continue;
      await page.waitForTimeout(220);
      const now = await snapshot();
      // Movement is reported, not new content: an element whose own text has changed (e.g. the app's status line) may
      // change its size – but its position and all other elements may not.
      const moved = Object.keys(base).filter((k) => {
        if (now[k] === undefined || now[k] === base[k]) return false;
        const [geoA, textA] = base[k].split("|");
        const [geoB, textB] = now[k].split("|");
        if (textA !== textB) return geoA.split(",").slice(0, 2).join() !== geoB.split(",").slice(0, 2).join();
        return geoA !== geoB;
      });
      if (moved.length) {
        failures++;
        console.error(`✗ Hover over ${await t.evaluate((e) => e.className.baseVal ?? e.className)} “${((await t.textContent()) ?? "").slice(0, 30)}” moves:`);
        for (const k of moved.slice(0, 5)) console.error(`    ${await describe(k)}: ${base[k].split("|")[0]} → ${now[k].split("|")[0]}`);
      }
      await page.mouse.move(1, h - 1);
      await page.waitForTimeout(120);
    }
    console.error(`[layout] Flow ${JSON.stringify(flow)}: ${targets.length} elements checked`);
    if (errors.length) {
      failures++;
      console.error(`✗ Errors in the interface: ${errors.join("; ")}`);
    }
    await page.close();
  }
} finally {
  await browser.close();
  app.kill();
}
console.error(failures ? `[layout] ${failures} Problem(e)` : "[layout] Nothing moves ✔");
process.exit(failures ? 1 : 0);
