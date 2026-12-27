// Follows PLAN (JSON, a list of steps) in Safari on the simulator $UDID. Prints step numbers only; everything seen goes to out/.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const { UDID, IOS, PLAN } = process.env, HUB = "http://127.0.0.1:4723", steps = JSON.parse(PLAN), notes = [];
mkdirSync("out", { recursive: true });
const sim = (...a) => execFileSync("xcrun", ["simctl", ...a], { stdio: "pipe" }).toString();
const log = openSync("out/appium.log", "w");
const server = spawn("appium", ["--log-level", "info", "--relaxed-security"], { stdio: ["ignore", log, log] });

let sid;
async function call(method, path, body) {
  // node's own fetch gives up after five minutes, a slow Mac needs longer to open Safari
  const text = await new Promise((ok, no) => {
    const r = request(HUB + (sid ? `/session/${sid}` : "") + path, { method, headers: { "Content-Type": "application/json" }, timeout: 600_000 }, (a) => { let t = ""; a.setEncoding("utf8"); a.on("data", (d) => (t += d)); a.on("end", () => ok(t)); });
    r.on("timeout", () => r.destroy(new Error("no answer in ten minutes"))); r.on("error", no); r.end(method === "POST" ? JSON.stringify(body ?? {}) : undefined);
  });
  const { value } = JSON.parse(text);
  if (value?.error) throw new Error(`${value.error}: ${String(value.message).slice(0, 400)}`);
  return value;
}
const js = (script, ...args) => call("POST", "/execute/sync", { script, args });
const mobile = (name, arg = {}) => js("mobile: " + name, arg);
const idOf = (e) => Object.values(e)[0];
let web = true;
async function context(native) {
  if (web === !native) return;
  if (native) await call("POST", "/context", { name: "NATIVE_APP" });
  else { const all = await call("GET", "/contexts"), last = all.filter((c) => c.startsWith("WEBVIEW")).at(-1); if (!last) throw new Error("no page"); await call("POST", "/context", { name: last }); }
  web = !native;
}
async function find(using, value, ms = 8000) {
  for (const end = Date.now() + ms; ;) {
    try { return idOf(await call("POST", "/element", { using, value })); } catch (e) { if (Date.now() > end) throw e; await sleep(400); }
  }
}
const pick = `const want = arguments[0], b = [...document.querySelectorAll("a,button,[role=button],label,input,textarea,summary,select")].filter((e) => e.getClientRects().length && !e.closest("[inert]"));
  const e = want.startsWith("=") ? b.find((e) => (e.getAttribute("aria-label") || e.textContent).trim() === want.slice(1)) || b.find((e) => (e.getAttribute("aria-label") || e.textContent).trim().startsWith(want.slice(1))) : document.querySelector(want);`;
/** Where the page starts on the glass. iOS says something else on every version, so a finger is put down once and the page says where it felt it. */
let origin;
async function start() {
  for (let i = 0; !origin && i < 4; i++) { // the first one may only take away a hint of Safari's
    await context(false); await js("window.__felt = null; const f = (e) => { e.preventDefault(); e.stopImmediatePropagation(); const t = e.touches?.[0] ?? e; window.__felt ??= [t.clientX, t.clientY]; }; for (const k of ['touchstart', 'touchend', 'click']) { addEventListener(k, f, { capture: true, passive: false }); setTimeout(() => removeEventListener(k, f, true), 2500); }");
    await tapAt(200, 300); await context(false); const felt = await js("return window.__felt"); await sleep(2600);
    if (felt) origin = { x: 200 - felt[0], y: 300 - felt[1] };
  }
  if (!origin) throw new Error("the page does not feel the finger");
  return origin;
}
async function tapAt(x, y) { await context(true); await mobile("tap", { x: Math.round(x), y: Math.round(y) }); await sleep(250); }
async function onGlass(sel) {
  await context(false);
  let r;
  for (const end = Date.now() + 9000; ;) {
    r = await js(`${pick} if (!e) return null; const q = e.getBoundingClientRect(); if (q.top < 0 || q.bottom > innerHeight) e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(), v = visualViewport; return { x: r.x + r.width / 2 - v.offsetLeft, y: r.y + r.height / 2 - v.offsetTop, vh: v.height, ih: innerHeight, sw: screen.width, sh: screen.height };`, sel);
    if (r) break;
    if (Date.now() > end) throw new Error("not on the page: " + sel);
    await sleep(400);
  }
  const at = await start();
  return { x: at.x + r.x, y: at.y + r.y };
}

let film, rect;
const glass = async () => (rect ??= await call("GET", "/window/rect")); // asked once: an app opened from its icon does not answer
const run = {
  async go(u) { await context(false).catch(() => {}); if (web) await call("POST", "/url", { url: u }); else { sim("openurl", UDID, u); await sleep(2500); } },
  wait: (ms) => sleep(ms),
  async shot(name) { try { sim("io", UDID, "screenshot", `out/${name}.png`); } catch { await context(true); writeFileSync(`out/${name}.png`, await call("GET", "/screenshot"), "base64"); } }, // a phone that folds has two screens, simctl does not know which
  async tap(sel) { const p = await onGlass(sel); await tapAt(p.x, p.y); },
  async type(text) { await context(true); await mobile("keys", { keys: [...text] }).catch(async () => { const e = await find("class name", "XCUIElementTypeKeyboard"); await call("POST", `/element/${e}/value`, { text }); }); },
  async native(label) { await context(true); const e = await find("-ios predicate string", `(label == "${label}" OR name == "${label}") AND visible == 1`); await call("POST", `/element/${e}/click`); },
  async at([x, y]) { await context(true); const s = await glass(); await tapAt(x <= 1 ? x * s.width : x, y <= 1 ? y * s.height : y); },
  async swipe([x1, y1, x2, y2, seconds = 0.05]) { await context(true); const s = await glass(); await mobile("dragFromToForDuration", { duration: seconds, fromX: x1 * s.width, fromY: y1 * s.height, toX: x2 * s.width, toY: y2 * s.height }); },
  async js(code) { await context(false); return js(code); },
  async turn(way) { await context(true); origin = rect = undefined; await call("POST", "/orientation", { orientation: way }); await sleep(1200); },
  async source(name) { await context(true); writeFileSync(`out/${name}.xml`, await call("GET", "/source")); },
  async home() { await context(true); await mobile("pressButton", { name: "home" }); await sleep(1200); },
  async safari() { await context(true); await mobile("activateApp", { bundleId: "com.apple.mobilesafari" }); await sleep(1500); },
  async app(id) { await context(true); await mobile("activateApp", { bundleId: id }); await sleep(1500); },
  async attach(id) { // go on in an app that is open already, such as a page opened from its icon (com.apple.webapp)
    await call("DELETE", ""); sid = undefined; rect = origin = undefined; web = false;
    const { browserName, "appium:safariInitialUrl": _, ...bare } = caps;
    await open({ ...bare, "appium:bundleId": id, "appium:autoLaunch": false, "appium:forceAppLaunch": false, "appium:shouldTerminateApp": false, "appium:noReset": true }); await sleep(1000);
  },
  language() {}, // done before Safari starts, see below
  async film(on) { if (on) film = spawn("xcrun", ["simctl", "io", UDID, "recordVideo", "--codec=h264", `out/${on}.mp4`], { stdio: "ignore" }); else { film?.kill("SIGINT"); film = undefined; await sleep(2500); } }, // seconds only: it slows the phone down and takes hundreds of megabytes
  text(size) { sim("ui", UDID, "content_size", size); },
  look(mode) { sim("ui", UDID, "appearance", mode); },
};

const app = ["wda/WebDriverAgentRunner-Runner.app"].find(existsSync);
const caps = { platformName: "iOS", browserName: "Safari", "appium:automationName": "XCUITest", "appium:udid": UDID, "appium:platformVersion": IOS, "appium:newCommandTimeout": 600, "appium:wdaLaunchTimeout": 400_000, "appium:simulatorStartupTimeout": 480_000, "appium:isHeadless": true, "appium:waitForIdleTimeout": 0, "appium:waitForQuiescence": false, "appium:safariInitialUrl": "about:blank", "appium:webviewConnectTimeout": 90_000, "appium:connectHardwareKeyboard": false, "appium:forceSimulatorSoftwareKeyboardPresence": true, ...(app ? { "appium:usePreinstalledWDA": true, "appium:prebuiltWDAPath": process.cwd() + "/" + app } : {}) };
const open = async (c) => { sid = (await call("POST", "/session", { capabilities: { alwaysMatch: c } })).sessionId; };
let bad = 0;
try {
  const { language } = steps.find((s) => s.language) ?? {};
  if (language) { sim("spawn", UDID, "defaults", "write", "-g", "AppleLanguages", "-array", language); sim("shutdown", UDID); sim("boot", UDID); sim("bootstatus", UDID); }
  for (let i = 0; i < 60; i++) { try { await fetch(HUB + "/status"); break; } catch { await sleep(500); } }
  try { await open(caps).catch(() => open(caps)); }
  catch (e) { // Safari does not let us into the page: fingers and pictures still work
    notes.push({ note: "no way into the page: " + e.message }); console.log("without the page");
    const { browserName, "appium:safariInitialUrl": _, ...bare } = caps; await open({ ...bare, "appium:bundleId": "com.apple.mobilesafari" }); web = false;
  }
  console.log("safari is open", Math.round(performance.now() / 1000));
  try { await context(true); if ((await glass()).width < 600) await call("POST", `/element/${await find("-ios predicate string", 'label == "Close" AND visible == 1', 1500)}/click`); } catch {} // Safari's own hint for somebody new
  for (const [i, step] of steps.entries()) {
    if (performance.now() > 17 * 60_000) { bad++; notes.push({ i, error: "no time left" }); break; }
    const [[what, arg]] = Object.entries(step);
    try { const got = await run[what](arg); notes.push({ i, at: Math.round(performance.now() / 1000), ...step, ...(got === undefined ? {} : { got }) }); }
    catch (e) { bad++; notes.push({ i, ...step, error: e.message }); console.log("step", i, "failed"); await run.shot(`failed-${i}`).catch(() => {}); }
  }
} catch (e) { bad++; notes.push({ error: e.message }); console.log("could not start"); }
finally {
  if (film) await run.film(0);
  writeFileSync("out/notes.json", JSON.stringify(notes, null, 1));
  if (sid) await call("DELETE", "").catch(() => {});
  server.kill();
  console.log("done", steps.length, "steps,", bad, "failed,", Math.round(performance.now() / 1000), "s");
}
process.exit(0);
