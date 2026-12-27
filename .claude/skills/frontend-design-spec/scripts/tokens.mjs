import fs from "node:fs";
import path from "node:path";

/** token 文件的位置：前端在根目录，或在 web/ 等子目录。 */
const PLACES = ["", "web", "frontend", "app"].map((dir) => path.join(dir, "design", "tokens.css"));

/** 从 start 向上找放着 design/tokens.css 的目录，找不到返回 null。 */
export function findRoot(start) {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    const hit = PLACES.find((p) => fs.existsSync(path.join(dir, p)));
    if (hit) return path.dirname(path.dirname(path.join(dir, hit)));
    if (dir === path.dirname(dir)) return null;
  }
}

export function toPx(value, unit) {
  return unit === "rem" || unit === "em" ? value * 16 : value;
}

/** 读取 tokens.css，返回各类 token 允许的像素值。 */
export function loadTokens(root) {
  const file = path.join(root, "design", "tokens.css");
  const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const scale = { spacing: [0], size: [], icon: [], radius: [0], font: [], breakpoint: [] };
  for (const [, name, raw] of css.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
    const length = raw.match(/(\d*\.?\d+)(rem|px)/);
    if (!length) continue;
    const px = toPx(Number(length[1]), length[2]);
    const kind = name.split("-")[0];
    if (kind === "type") scale.font.push(px);
    else if (kind in scale) scale[kind].push(px);
  }
  const uniq = (list) => [...new Set(list)].sort((a, b) => a - b);
  for (const kind of Object.keys(scale)) scale[kind] = uniq(scale[kind]);
  for (const kind of ["spacing", "size", "font", "breakpoint"]) {
    if (scale[kind].length < 2) throw new Error(`${file} 里没有解析到 ${kind} token`);
  }
  return { file, ...scale };
}
