#!/usr/bin/env node
// Screenshots and simple flows of an app – without a screen (headless browser).
// Starts the app with the development host and drives the interface with Playwright.
//
//   node variants/web/dev/screenshot.mjs [options] -- <app command …>
//
// Options:
//   --steps '<JSON>'   flow, e.g. '[{"shot":"a.png"},{"click":"text=Form"},
//                      {"fill":["input","Ada"]},{"press":"Control+K"},{"wait":200},{"shot":"b.png"}]'
//                      more steps: {"hover":"<selector>"}, {"rightclick":"<selector>"}, {"dblclick":"<selector>"},
//                      {"drag":["<selector>", dx, dy, fx?, fy?]},
//                      {"upload":["<selector>", "<file or folder>"]} (file chooser in the browser),
//                      {"wheel":["<selector>", deltaY, fx?, fy?]} – fx/fy: position in the element
//                      as a fraction (0…1, default 0.5 = center); deltaY 100 = one notch away from the user,
//                      {"pinch":["<selector>", from, to]} – two fingers, distance in pixels,
//                      {"swipe":["<selector>", dx, dy]} – one finger, starting at the center
//   --out <file>       short form of '[{"shot":"<file>"}]'
//   --size 1100x720    window size
//   --scheme dark      system color scheme (light|dark)
//   --browser chromium browser (chromium|webkit|firefox)
//
// Console errors of the interface are printed; exit code 1 if there were any.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as playwright from "playwright";

const hostDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const sep = process.argv.indexOf("--");
if (sep < 0) {
  console.error("Usage: screenshot.mjs [options] -- <app command …>");
  process.exit(2);
}
const { values } = parseArgs({
  args: process.argv.slice(2, sep),
  options: {
    steps: { type: "string" },
    out: { type: "string" },
    size: { type: "string", default: "1100x720" },
    scheme: { type: "string", default: "light" },
    browser: { type: "string", default: "chromium" },
    port: { type: "string", default: "5199" },
  },
});
const [cmd, ...args] = process.argv.slice(sep + 1);
const steps = values.steps ? JSON.parse(values.steps) : [{ shot: values.out ?? "screenshot.png" }];
const [width, height] = values.size.split("x").map(Number);
const url = `http://localhost:${values.port}/`;

const app = spawn(cmd, args, {
  stdio: ["ignore", "inherit", "inherit"],
  detached: true,
  env: { ...process.env, GLACIERPANE_HOST: join(hostDir, "dev/dev-host.mjs"), GLACIERPANE_DEV_PORT: values.port, GLACIERPANE_OPEN: "0" },
});
const stopApp = () => {
  try {
    process.kill(-app.pid, "SIGTERM");
  } catch {}
};
process.on("exit", stopApp);

async function waitForServer() {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Development host not reachable at ${url}`);
}

let failed = false;
const browser = await playwright[values.browser].launch();
try {
  await waitForServer();
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: values.scheme });
  // Allow the clipboard (clipboard.write) as for a user; only Chromium knows these permissions.
  if (values.browser === "chromium") await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") {
      console.error(`[interface ${m.type()}] ${m.text()}`);
      if (m.type() === "error") failed = true;
    }
  });
  page.on("pageerror", (e) => {
    console.error(`[interface exception] ${e.message}`);
    failed = true;
  });
  await page.goto(url);
  await page.waitForSelector(".gp-root > :not(.gp-waiting)", { timeout: 15000 });
  await page.waitForTimeout(250);
  for (const step of steps) {
    if (step.shot) {
      await page.waitForTimeout(150);
      await page.screenshot({ path: step.shot });
      console.error(`[screenshot] ${step.shot}`);
    } else if (step.click) await page.click(step.click);
    else if (step.dblclick) await page.dblclick(step.dblclick);
    else if (step.rightclick) await page.click(step.rightclick, { button: "right" });
    else if (step.fill) await page.fill(step.fill[0], step.fill[1]);
    else if (step.type) await page.locator(step.type[0]).pressSequentially(step.type[1], { delay: 20 });
    else if (step.press) await page.keyboard.press(step.press);
    else if (step.upload) await page.setInputFiles(step.upload[0], step.upload[1]);
    else if (step.wait) await page.waitForTimeout(step.wait);
    else if (step.expect) await page.waitForSelector(step.expect, { timeout: 3000 });
    else if (step.hover) await page.hover(step.hover, { force: true });
    else if (step.wheel) {
      const [sel, deltaY, fx = 0.5, fy = 0.5] = step.wheel;
      const box = await page.locator(sel).first().boundingBox();
      if (!box) throw new Error(`wheel: ${sel} not found`);
      await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
      await page.mouse.wheel(0, deltaY);
    } else if (step.pinch) {
      // Two fingers from `from` to `after` pixels apart, around the center of the element (Chromium only).
      const [sel, from, after] = step.pinch;
      const b = await page.locator(sel).first().boundingBox();
      const [mx, my] = [b.x + b.width / 2, b.y + b.height / 2];
      const cdp = await page.context().newCDPSession(page);
      const finger = (d) => [{ x: mx - d / 2, y: my, id: 0 }, { x: mx + d / 2, y: my, id: 1 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: finger(from) });
      for (let i = 1; i <= 10; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: finger(from + ((after - from) * i) / 10) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else if (step.swipe) {
      // One finger swipes from the center of the visible part (Chromium only).
      const [sel, dx, dy = 0] = step.swipe;
      const b = await page.locator(sel).first().boundingBox();
      const { height } = page.viewportSize();
      const [x, y] = [b.x + b.width / 2, (Math.max(b.y, 0) + Math.min(b.y + b.height, height)) / 2];
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let i = 1; i <= 10; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / 10, y: y + (dy * i) / 10 }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else if (step.drag) {
      // {"drag": ["<selector>", dx, dy, fx?, fy?]} – move the mouse to the position, press, move in steps, release.
      const [sel, dx, dy, fx = 0.5, fy = 0.5] = step.drag;
      const box = await page.locator(sel).first().boundingBox();
      if (!box) throw new Error(`drag: ${sel} not found`);
      const x = box.x + box.width * fx;
      const y = box.y + box.height * fy;
      await page.mouse.move(x, y);
      await page.mouse.down();
      for (let i = 1; i <= 10; i++) {
        await page.mouse.move(x + (dx * i) / 10, y + (dy * i) / 10);
        await page.waitForTimeout(30);
      }
      await page.mouse.up();
    }
    else throw new Error(`Unknown step: ${JSON.stringify(step)}`);
  }
} catch (e) {
  console.error(`[screenshot] Error: ${e.message}`);
  failed = true;
} finally {
  await browser.close();
  stopApp();
}
process.exit(failed ? 1 : 0);
