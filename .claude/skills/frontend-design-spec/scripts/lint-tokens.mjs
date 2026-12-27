#!/usr/bin/env node
// 检查前端源码是否绕过 design/tokens.css 写了原始数值。
// 用法：lint-tokens.mjs <文件或目录>...
//       lint-tokens.mjs --hook   从标准输入读取 Claude Code 的 PostToolUse 事件
// 退出码：0 通过，1 有违规，2 参数或配置错误。--hook 模式下违规返回 2，让 Claude 看到结果。
import fs from "node:fs";
import path from "node:path";
import { findRoot, loadTokens, toPx } from "./tokens.mjs";

const STYLE_EXT = new Set([".css", ".scss", ".less"]);
const MARKUP_EXT = new Set([".html", ".vue", ".svelte", ".astro", ".tsx", ".jsx"]);
const SKIP_DIR = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor"]);

const RULES = [
  { kind: "间距", hint: "--spacing-*", re: /^(margin|padding)(-(top|right|bottom|left|inline|block)(-(start|end))?)?$|^(row-|column-)?gap$/ },
  { kind: "字号", hint: "font: var(--type-*)", re: /^(font|font-size|line-height)$/ },
  { kind: "圆角", hint: "--radius-*", re: /^border(-(top|bottom|start|end)-(left|right|start|end))?-radius$/ },
  { kind: "尺寸", hint: "--size-* / --icon-* / --layout-*", hairline: true, re: /^((min-|max-)?(width|height|inline-size|block-size)|flex-basis|grid-template-columns|grid-auto-columns)$/ },
];
const COLOR = /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|oklch|oklab|lab|lch)\(/i;
const LENGTH = /(?<![\w.-])-?(\d*\.?\d+)(px|rem|em|pt)\b/g;

const rawLengths = (value) => [...value.matchAll(LENGTH)].filter((m) => Number(m[1]) !== 0);
const kebab = (name) => name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

/** 用等长空白替换注释，保留行号。 */
function blankComments(text, js) {
  const blank = (s) => s.replace(/[^\n]/g, " ");
  text = text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/<!--[\s\S]*?-->/g, blank);
  return js ? text.replace(/(^|\s)\/\/.*$/gm, blank) : text;
}

function checkDeclaration(prop, value, report) {
  if (prop.startsWith("--")) {
    if (rawLengths(value).length || COLOR.test(value)) report("自定义属性", `${prop}: ${value}`, "新 token 只能加在 design/tokens.css");
    return;
  }
  if (COLOR.test(value)) report("颜色", `${prop}: ${value}`, "--color-*");
  if (prop === "line-height" && !/^(0|1|normal|inherit|var\(.*\))( !important)?$/.test(value)) report("行高", `${prop}: ${value}`, "行高随 font: var(--type-*) 一起设置");
  const rule = RULES.find((r) => r.re.test(prop));
  if (!rule) return;
  const raw = rawLengths(value).filter((m) => !(rule.hairline && m[2] === "px" && Number(m[1]) <= 2));
  if (raw.length) report(rule.kind, `${prop}: ${value}`, rule.hint);
}

function checkCss(css, offset, tokens, report) {
  for (const m of css.matchAll(/(?<=^|[;{}\s])(--[\w-]+|[a-z][a-z-]*)\s*:\s*([^;{}]+?)\s*(?=[;}]|$)/g)) {
    checkDeclaration(m[1], m[2], (...args) => report(offset + m.index, ...args));
  }
  for (const m of css.matchAll(/@(?:media|container)([^{]+)\{/g)) checkBreakpoints(m[1], (...args) => report(offset + m.index, ...args), tokens);
}

function checkBreakpoints(condition, report, tokens) {
  if (!/width/.test(condition)) return;
  for (const [text, n, unit] of condition.matchAll(LENGTH)) {
    const px = toPx(Number(n), unit);
    // max-width 写法常减去 0.02px 到 1px，按同一断点处理。
    if (!tokens.breakpoint.some((b) => b - px >= 0 && b - px <= 1)) report("断点", text, tokens.breakpoint.map((b) => `${b / 16}rem`).join(" / "));
  }
}

const TW_SPACING = "p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]";
const TW_ARBITRARY = new RegExp(`(?<=["'\`\\s:!-])(?:${TW_SPACING}|text|leading|rounded(?:-[a-z]+)?|(?:min-|max-)?[hw]|size|basis|bg|border|fill|stroke)-\\[([^\\]]+)\\]`, "g");
const TW_SCALE = new RegExp(`(?<=["'\`\\s:!-])(?:${TW_SPACING})-([1-9]\\d*(?:\\.5)?|0\\.5)(?=["'\`\\s])`, "g");

function checkTailwind(text, tokens, report) {
  for (const m of text.matchAll(TW_ARBITRARY)) {
    if (rawLengths(m[1].replaceAll("_", " ")).length || COLOR.test(m[1])) report(m.index, "Tailwind 任意值", m[0], "改用 token 对应的类");
  }
  for (const m of text.matchAll(TW_SCALE)) {
    const px = Number(m[1]) * 4;
    if (!tokens.spacing.includes(px)) report(m.index, "Tailwind 间距", `${m[0]} (${px}px)`, `可用：${tokens.spacing.join("/")}px`);
  }
}

function checkJsxStyle(text, report) {
  for (const block of text.matchAll(/style=\{\{([\s\S]*?)\}\}/g)) {
    for (const m of block[1].matchAll(/(\w+)\s*:\s*(?:(["'`])(.*?)\2|(-?\d*\.?\d+))/g)) {
      const prop = kebab(m[1]);
      const unitless = prop === "line-height" || prop.startsWith("--");
      const value = m[4] === undefined ? m[3] : unitless ? m[4] : `${m[4]}px`;
      checkDeclaration(prop, value, (...args) => report(block.index, ...args));
    }
  }
}

function lintFile(file, tokens) {
  const source = fs.readFileSync(file, "utf8");
  const ext = path.extname(file);
  const lines = source.split("\n");
  const text = blankComments(source, ext !== ".css" && ext !== ".html");
  const found = [];
  const report = (index, kind, what, hint) => {
    const line = text.slice(0, index).split("\n").length;
    // 写在同一行，或单独占上一行，且必须带理由。
    const ignored = /design-ignore:\s*[^\s*]/.test(lines[line - 1]) || /^\s*(\/\*|\/\/|\{\/\*|<!--)\s*design-ignore:\s*[^\s*]/.test(lines[line - 2] ?? "");
    if (!ignored) found.push({ file, line, kind, what: what.replace(/\s+/g, " ").slice(0, 100), hint });
  };
  // 声明的匹配可能从前一行的空白开始，这里跳到真正的首字符。
  const at = (index, ...rest) => report(index + text.slice(index).search(/\S/), ...rest);

  if (STYLE_EXT.has(ext)) checkCss(text, 0, tokens, at);
  if (MARKUP_EXT.has(ext)) {
    for (const m of text.matchAll(/(<style[^>]*>)([\s\S]*?)<\/style>/g)) checkCss(m[2], m.index + m[1].length, tokens, at);
    for (const m of text.matchAll(/\sstyle="([^"]*)"/g)) checkCss(m[1], m.index + m[0].indexOf('"') + 1, tokens, at);
    checkJsxStyle(text, at);
    for (const m of text.matchAll(/matchMedia\((["'`])(.*?)\1/g)) checkBreakpoints(m[2], (...args) => at(m.index, ...args), tokens);
    checkTailwind(text, tokens, at);
  }
  return found;
}

function* walk(target) {
  if (!fs.statSync(target).isDirectory()) return yield target;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIP_DIR.has(entry.name)) continue;
    yield* walk(path.join(target, entry.name));
  }
}

function lint(targets, root) {
  const tokens = loadTokens(root);
  const files = targets.flatMap((t) => [...walk(path.resolve(t))])
    .filter((f) => (STYLE_EXT.has(path.extname(f)) || MARKUP_EXT.has(path.extname(f))) && f !== tokens.file);
  return { files, found: files.flatMap((f) => lintFile(f, tokens)) };
}

const format = (found) => found.map((f) => `${path.relative(process.cwd(), f.file)}:${f.line}  [${f.kind}] ${f.what}  → ${f.hint}`).join("\n");

function main(argv) {
  if (argv[0] === "--hook") {
    const file = JSON.parse(fs.readFileSync(0, "utf8")).tool_input?.file_path;
    if (!file || !fs.existsSync(file)) return 0;
    const root = findRoot(path.dirname(file));
    if (!root) return 0;
    const { found } = lint([file], root);
    if (!found.length) return 0;
    console.error(`有 ${found.length} 处没有使用 design token，请按 DESIGN.md 修正：\n${format(found)}`);
    return 2;
  }
  if (!argv.length || argv[0].startsWith("-")) {
    console.error("用法：lint-tokens.mjs <文件或目录>... | --hook");
    return 2;
  }
  const missing = argv.find((t) => !fs.existsSync(t));
  if (missing) {
    console.error(`找不到 ${missing}`);
    return 2;
  }
  const root = findRoot(argv[0]);
  if (!root) {
    console.error(`从 ${argv[0]} 向上找不到 design/tokens.css`);
    return 2;
  }
  const { files, found } = lint(argv, root);
  if (found.length) console.log(format(found));
  console.log(`检查 ${files.length} 个文件，${found.length} 处违规`);
  return found.length ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
