#!/usr/bin/env node
// 在各断点渲染页面，截图并做自动检查。需要 Node 22+ 和本机 Chrome 或 Chromium。
// 用法：visual-check.mjs <URL 或 HTML 文件>... [--widths 320,672] [--themes light,dark] [--height 1600]
//                        [--click <选择器>] [--cookie 名=值] [--out <目录>]
// 退出码：0 通过，1 有错误，2 无法完成检查。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { findRoot, loadTokens } from "./tokens.mjs";

const PHONE = 390;
const audit = fs.readFileSync(new URL("./audit.js", import.meta.url), "utf8").replace(/^\/\/.*\n/, "");

// DOM 连续 400ms 不变。
const SETTLE = `document.fonts.ready.then(() => new Promise((done) => {
  let timer = setTimeout(() => done(true), 400);
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(() => done(true), 400); });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
  setTimeout(() => done(false), 8000);
}))`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function findChrome() {
  const home = os.homedir();
  const cached = [path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")]
    .filter(fs.existsSync)
    .flatMap((dir) => fs.globSync("chromium*/chrome-*/{chrome,chrome-headless-shell,*.app/Contents/MacOS/*}", { cwd: dir }).map((f) => path.join(dir, f)));
  const onPath = (process.env.PATH ?? "").split(path.delimiter)
    .flatMap((dir) => ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((n) => path.join(dir, n)));
  const found = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ...onPath, ...cached]
    .find((p) => p && fs.existsSync(p));
  if (!found) throw new Error("找不到 Chrome，请设置 CHROME_PATH");
  return found;
}

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "design-check-"));
  const args = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "--window-size=2000,1400", "--allow-file-access-from-files", "about:blank"];
  if (process.getuid?.() === 0) args.unshift("--no-sandbox");
  const proc = spawn(findChrome(), args, { stdio: ["ignore", "ignore", "pipe"] });
  const exited = new Promise((done) => proc.once("exit", done));
  const endpoint = await new Promise((ok, fail) => {
    let log = "";
    proc.stderr.on("data", (d) => {
      log += d;
      const m = log.match(/DevTools listening on (ws:\S+)/);
      if (m) ok(m[1]);
    });
    exited.then((code) => fail(new Error(`Chrome 启动失败 (${code})：${log.slice(-400)}`)));
    setTimeout(() => fail(new Error("Chrome 30 秒内没有启动")), 30000).unref();
  }).catch((err) => {
    // 不等 Chrome 退出，也不留它的管道，否则本脚本会卡住。
    proc.kill("SIGKILL");
    proc.stderr.destroy();
    proc.unref();
    throw err;
  });

  const ws = new WebSocket(endpoint);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error("连不上 Chrome")); });
  let next = 0;
  const pending = new Map(), listeners = new Set();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (!msg.id) return listeners.forEach((fn) => fn(msg));
    const { ok, fail } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? fail(new Error(msg.error.message)) : ok(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, fail) => {
    const id = ++next;
    pending.set(id, { ok, fail });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const close = async () => {
    // 先让 Chrome 自己关掉子进程，否则它们会占住 stderr，本脚本退不出去。
    send("Browser.close").catch(() => {});
    await Promise.race([exited, sleep(3000)]);
    proc.kill("SIGKILL");
    await exited;
    proc.stderr.destroy();
    ws.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  };
  return { send, listeners, close };
}

async function checkView(browser, url, { width, theme }, tokens, opts) {
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const exceptions = [];
  const requests = new Set();
  let loaded;
  const load = new Promise((done) => { loaded = done; });
  const listen = (msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Page.loadEventFired") loaded();
    if (msg.method === "Network.requestWillBeSent" && msg.params.type !== "EventSource") requests.add(msg.params.requestId);
    if (/^Network\.loading(Finished|Failed)$/.test(msg.method)) requests.delete(msg.params.requestId);
    if (msg.method === "Runtime.exceptionThrown") exceptions.push(msg.params.exceptionDetails.exception?.description?.split("\n")[0] ?? "未知异常");
  };
  browser.listeners.add(listen);
  /** 等到没有未完成的请求、DOM 也不再变化，最多等 20 秒。 */
  const settle = async () => {
    for (const end = Date.now() + 20000; Date.now() < end;) {
      if (requests.size) await sleep(50);
      else if (await evaluate(SETTLE) && !requests.size) return true;
    }
    return false;
  };
  try {
    await Promise.all([send("Page.enable"), send("Runtime.enable"), send("Network.enable")]);
    const viewport = (height) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    const height = opts.height ?? (width < 672 ? 844 : 900);
    await viewport(height);
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    if (opts.cookie) await send("Network.setCookie", { url, name: opts.cookie.slice(0, opts.cookie.indexOf("=")), value: opts.cookie.slice(opts.cookie.indexOf("=") + 1) });
    const { errorText } = await send("Page.navigate", { url });
    if (errorText) throw new Error(`打不开 ${url}：${errorText}`);
    await Promise.race([load, new Promise((_, fail) => setTimeout(() => fail(new Error(`${url} 20 秒内没有加载完`)), 20000).unref())]);
    let settled = await settle();
    const status = await evaluate(`performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0`);
    if (status >= 400) throw new Error(`${url} 返回 HTTP ${status}`);
    if (opts.click) {
      const hit = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(opts.click)}); el?.click(); return Boolean(el); })()`);
      if (!hit) throw new Error(`--click 找不到 ${opts.click}`);
      settled = await settle();
    }

    const result = await evaluate(`(${audit})(${JSON.stringify(tokens)})`);
    const finalUrl = await evaluate("location.href.split('#')[0]");
    if (finalUrl !== new URL(url).href.split("#")[0]) result.warnings.push({ kind: "发生跳转", detail: finalUrl, count: 1, examples: [] });
    if (!settled) result.warnings.push({ kind: "页面一直在变化", detail: "20 秒后强行检查，结果可能不稳定", count: 1, examples: [] });
    for (const e of new Set(exceptions)) result.errors.push({ kind: "脚本异常", detail: e, count: 1, examples: [] });

    const { cssContentSize } = await send("Page.getLayoutMetrics");
    // 内容比视口高时先把视口拉高再截图。直接截视口外的内容，Chrome 偶尔会把画面重复拼接。
    const full = Math.min(Math.ceil(cssContentSize.height), 6000);
    if (full > height) {
      await viewport(full);
      await sleep(300);
    }
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    const shot = path.join(opts.out, `${nameOf(url, opts)}-${width}-${theme}.png`);
    fs.writeFileSync(shot, Buffer.from(data, "base64"));
    return { url, width, theme, shot, ...result };
  } finally {
    browser.listeners.delete(listen);
    await browser.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

/** 截图文件名：/agents/overview?view=x 是 agents-overview-view-x，点击后的状态带 -click。 */
function nameOf(url, opts) {
  const { protocol, pathname, search } = new URL(url);
  const name = protocol === "file:" ? path.basename(pathname).replace(/\.\w+$/, "") : (pathname + search).split(/[^\w]+/).filter(Boolean).join("-");
  return (name.replace(/[^\w-]/g, "").slice(0, 60) || "index") + (opts.click ? "-click" : "");
}

/** 把各视图里相同的问题合并，标注出现在哪些宽度。 */
function summarize(views, level) {
  const merged = new Map();
  for (const v of views) for (const item of v[level]) {
    const key = item.kind + item.detail;
    if (!merged.has(key)) merged.set(key, { ...item, where: [] });
    merged.get(key).where.push(`${v.width}${v.theme === "dark" ? "深" : ""}`);
  }
  return [...merged.values()];
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { widths: { type: "string" }, themes: { type: "string" }, click: { type: "string" }, height: { type: "string" }, cookie: { type: "string" }, out: { type: "string" } },
  });
  if (!positionals.length) throw new Error("用法：visual-check.mjs <URL 或 HTML 文件>... [--widths 320,672] [--themes light,dark] [--height 1600] [--click <选择器>] [--cookie 名=值] [--out <目录>]");
  const isUrl = (target) => /^(https?|file):/.test(target);
  const missing = positionals.find((target) => !isUrl(target) && !fs.existsSync(target));
  if (missing) throw new Error(`找不到 ${missing}`);
  const urls = positionals.map((target) => (isUrl(target) ? target : pathToFileURL(path.resolve(target)).href));
  const root = findRoot(isUrl(positionals[0]) ? process.cwd() : path.dirname(positionals[0]));
  if (!root) throw new Error("找不到 design/tokens.css，请在项目目录里运行");
  const tokens = loadTokens(root);

  const widths = values.widths?.split(",").map(Number) ?? [320, PHONE, ...tokens.breakpoint];
  if (widths.some((w) => !(w >= 200))) throw new Error(`--widths 无效：${values.widths}`);
  const themes = values.themes?.split(",") ?? ["light", "dark"];
  // 默认浅色跑全部宽度，深色只抽查手机和桌面。
  const views = themes.flatMap((theme) => (theme === "dark" && !values.widths ? [PHONE, tokens.breakpoint.at(-2)] : widths).map((width) => ({ width, theme })));

  if (values.cookie && values.cookie.indexOf("=") < 1) throw new Error("--cookie 要写成 名=值");
  if (values.height && !(Number(values.height) >= 200)) throw new Error(`--height 无效：${values.height}`);
  const opts = { click: values.click, cookie: values.cookie, height: values.height && Number(values.height), out: path.resolve(values.out ?? path.join(root, ".design-check")) };
  fs.mkdirSync(opts.out, { recursive: true });
  // 清掉同一页面的旧截图，避免看到过期画面。
  const names = new Set(urls.map((url) => nameOf(url, opts)));
  for (const f of fs.readdirSync(opts.out)) {
    if (names.has(f.match(/^(.+)-\d+-(light|dark)\.png$/)?.[1])) fs.rmSync(path.join(opts.out, f));
  }

  const browser = await launch();
  let results;
  try {
    // 六个标签页同时检查，谁先做完谁接下一个。
    const jobs = urls.flatMap((url) => views.map((view) => ({ url, view })));
    results = new Array(jobs.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, async () => {
      for (let i = next++; i < jobs.length; i = next++) results[i] = await checkView(browser, jobs[i].url, jobs[i].view, tokens, opts);
    }));
  } finally {
    await browser.close();
  }

  const print = (title, items) => {
    if (!items.length) return;
    console.log(`\n${title}`);
    for (const i of items) console.log(`  [${i.kind}] ${i.detail}  @${i.where.join(",")}${i.examples.length ? `\n      ${i.examples.join("\n      ")}` : ""}`);
  };
  let failed = 0;
  for (const url of urls) {
    const mine = results.filter((r) => r.url === url);
    const errors = summarize(mine, "errors");
    failed += errors.length;
    console.log(`\n== ${url}  ${errors.length ? `${errors.length} 类错误` : "通过"}\n截图：${path.join(opts.out, nameOf(url, opts))}-{${mine.map((r) => `${r.width}-${r.theme}`).join(",")}}.png`);
    print("错误", errors);
    print("警告", summarize(mine, "warnings"));
    print("需要人工判断", summarize(mine, "info"));
  }
  console.log(`\n${failed ? `未通过，${failed} 类错误` : "自动检查通过，接下来逐张查看截图"}`);
  return failed ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (err) => {
  console.error(err.message);
  process.exitCode = 2;
});
