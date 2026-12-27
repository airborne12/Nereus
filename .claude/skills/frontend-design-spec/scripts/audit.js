// 在页面里执行的检查。参数是 token 允许值，返回 { errors, warnings, info }。
(scale) => {
  const errors = [], warnings = [], info = [];
  const near = (list, px) => list.some((v) => Math.abs(v - Math.abs(px)) < 0.05);
  const compact = innerWidth < scale.breakpoint[0];

  const label = (el) => {
    const id = el.id ? `#${el.id}` : "";
    const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
    const text = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 24);
    return `${el.tagName.toLowerCase()}${id}${cls}${text ? ` "${text}"` : ""}`;
  };
  const groups = new Map();
  /** 同类问题合并成一条，附前三个例子。 */
  const add = (list, kind, detail, el) => {
    const key = kind + detail;
    if (!groups.has(key)) {
      groups.set(key, { kind, detail, count: 0, examples: [] });
      list.push(groups.get(key));
    }
    const g = groups.get(key);
    g.count++;
    if (el && g.examples.length < 3) g.examples.push(label(el));
  };

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const all = [...document.body.querySelectorAll("*")].filter(
    (el) => !el.closest("[data-design-ignore]") && !el.closest("svg, option, script, style, noscript, template") && visible(el));
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const scrollsX = (el) => /auto|scroll|hidden|clip/.test(getComputedStyle(el).overflowX);

  if (!document.body.innerText.trim() && !document.images.length) add(errors, "空白页面", "没有渲染出任何内容");
  if (!document.querySelector('meta[name="viewport"]')) add(errors, "视口", "缺少 viewport meta，手机上会按桌面宽度缩放");

  // 横向溢出
  if (document.documentElement.scrollWidth > innerWidth) {
    const out = all.filter((el) => el.getBoundingClientRect().right > innerWidth + 1);
    const culprits = out.filter((el) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (scrollsX(p)) return false;
      return ![...el.children].some((c) => out.includes(c));
    });
    for (const el of culprits.length ? culprits : [document.body]) add(errors, "横向溢出", `页面宽 ${document.documentElement.scrollWidth}px，视口 ${innerWidth}px`, el);
  }

  // 弹窗里要横向滚动才能看到的按钮，用户很难发现。
  for (const box of all.filter((el) => el.matches('[role="dialog"], dialog') && el.scrollWidth > el.clientWidth + 1)) {
    const right = box.getBoundingClientRect().right;
    for (const el of all) if (box.contains(el) && el.matches("button, a[href], input, select") && el.getBoundingClientRect().right > right + 1) add(errors, "弹窗里的控件被挤出右边", `弹窗内容宽 ${box.scrollWidth}px，可见 ${box.clientWidth}px`, el);
  }

  // 间距、圆角、字号
  const SPACING = ["margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right", "padding-bottom", "padding-left", "row-gap", "column-gap"];
  for (const el of all) {
    const map = el.computedStyleMap();
    for (const prop of SPACING) {
      const v = map.get(prop);
      if (v instanceof CSSUnitValue && v.unit === "px" && !near(scale.spacing, v.value)) add(errors, "间距不在刻度上", `${prop.replace(/-(top|right|bottom|left)$/, "")} ${+v.value.toFixed(2)}px`, el);
    }
    const radius = map.get("border-top-left-radius");
    const r = el.getBoundingClientRect();
    if (radius instanceof CSSUnitValue && radius.unit === "px" && radius.value < Math.min(r.width, r.height) / 2 && !near(scale.radius, radius.value)) add(errors, "圆角不在刻度上", `${radius.value}px`, el);
    if (ownText(el) || el.matches("input, select, textarea")) {
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (!near(scale.font, size)) add(errors, "字号不在刻度上", `${+size.toFixed(2)}px`, el);
    }
  }

  // 控件高度与触控区域
  const CONTROL = 'button, select, input:not([type="checkbox"], [type="radio"], [type="range"], [type="hidden"], [type="file"], [type="color"])';
  const maxSize = Math.max(...scale.size);
  const textLines = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight);
  };
  // 整行可点、包含多段文字的按钮是列表行，不按控件高度检查。
  const isRow = (el) => (el.getBoundingClientRect().height > 48 || textLines(el) > 1.6) && [...el.querySelectorAll("*")].filter(ownText).length > 1;
  // 没有边框、背景和内边距的按钮就是文字链接，可以换行。
  const isLink = (el) => {
    const cs = getComputedStyle(el);
    return el.tagName === "BUTTON" && cs.borderTopStyle === "none" && cs.backgroundColor === "rgba(0, 0, 0, 0)" && cs.paddingLeft === "0px" && ownText(el);
  };
  const controls = all.filter((el) => el.matches(CONTROL) && el.getBoundingClientRect().height <= maxSize && !isRow(el) && !isLink(el));
  // 外框画在父元素上的输入框和按钮（组合输入框、分段按钮），按父元素的高度算。
  const border = (el) => parseFloat(getComputedStyle(el).borderTopWidth) + parseFloat(getComputedStyle(el).borderBottomWidth);
  const heightOf = (el) => {
    const h = el.getBoundingClientRect().height;
    for (let p = el.parentElement; p && !border(el); p = p.parentElement) {
      const outer = p.getBoundingClientRect().height;
      if (outer - h > 2.5) break;
      if (border(p) && near(scale.size, outer)) return outer;
    }
    return h;
  };
  for (const el of controls) {
    const h = heightOf(el);
    if (!near(scale.size, h)) add(errors, "控件高度不在刻度上", `${+h.toFixed(1)}px`, el);
    if (el.tagName === "BUTTON" && textLines(el) > 1.6) add(errors, "按钮文字换行", `${Math.round(textLines(el))} 行，加 white-space: nowrap 或给它更多宽度`, el);
  }
  // 被父元素裁掉、又滚动不过去的控件：页面本身不会变宽，截图里只是少了一个按钮
  for (const el of all.filter((e) => e.matches("button, a[href], input, select, textarea") && e.getBoundingClientRect().right > innerWidth + 1)) {
    let box = el.parentElement;
    while (box && !/auto|scroll/.test(getComputedStyle(box).overflowX)) box = box.parentElement;
    if (!box) add(errors, "控件在屏幕外", "放不进这个宽度，也不能滚动过去", el);
  }
  // 手机上的下限取 iOS 的 28，44 是默认值；桌面取 WCAG 2.5.8 的 24。
  const minTarget = compact ? 28 : 24;
  for (const el of all.filter((e) => e.matches('a[href], button, input, select, textarea, summary, [role="button"], [role="tab"], [role="switch"]'))) {
    const inlineLink = /^(A|BUTTON)$/.test(el.tagName) && getComputedStyle(el).display === "inline" && el.parentElement.textContent.trim() !== el.textContent.trim();
    if (inlineLink) continue;
    const r = (el.matches('[type="checkbox"], [type="radio"]') && el.closest("label") || el).getBoundingClientRect();
    const side = Math.max(Math.min(r.width, r.height), heightOf(el) > r.height ? Math.min(r.width, heightOf(el)) : 0);
    if (side < minTarget - 0.5) add(errors, "点击区域过小", `${Math.round(r.width)}×${Math.round(r.height)}，至少 ${minTarget}×${minTarget}`, el);
    else if (compact && side < 43.5) add(warnings, "点击区域小于 44×44", "只用于次要操作，主要操作要用 --control-height", el);
  }

  // 同一行控件等高；同级元素左边缘要么对齐，要么明显错开
  for (const el of all) {
    const cs = getComputedStyle(el);
    const kids = [...el.children].filter((c) => all.includes(c) && /static|relative/.test(getComputedStyle(c).position));
    if (cs.display.endsWith("flex") && cs.flexDirection.startsWith("row")) {
      const row = controls.filter((c) => kids.includes(c) || kids.includes(c.parentElement));
      for (const a of row) for (const b of row) {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(), ha = heightOf(a), hb = heightOf(b);
        if (ra.top < rb.bottom && rb.top < ra.bottom && ha - hb > 0.5 && border(b)) add(errors, "同一行控件高度不一致", `${Math.round(ha)}px 与 ${Math.round(hb)}px`, el);
      }
    }
    if (!/inline/.test(cs.display) && kids.length > 1) {
      // 横向排列时只比较每一行的第一个元素。
      const rects = kids.filter((c) => !getComputedStyle(c).display.startsWith("inline")).map((c) => c.getBoundingClientRect());
      const lefts = rects.filter((a) => !rects.some((b) => b.left < a.left && b.top < a.bottom && a.top < b.bottom && b.right <= a.left + 1)).map((a) => a.left);
      const off = lefts.flatMap((a) => lefts.map((b) => b - a)).find((d) => d > 0.6 && d < 4);
      if (off) add(errors, "左边缘差一点没对齐", `相差 ${+off.toFixed(1)}px`, el);
    }
  }

  // 对比度
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const cache = new Map();
  const rgba = (color) => {
    if (!cache.has(color)) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      cache.set(color, [r, g, b, a / 255]);
    }
    return cache.get(color);
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
  const background = (el) => {
    const layers = [];
    for (let p = el; p; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.backgroundImage !== "none") return null;
      const c = rgba(cs.backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] === 1) break;
    }
    const canvas = matchMedia("(prefers-color-scheme: dark)").matches && /dark/.test(getComputedStyle(document.documentElement).colorScheme) ? [18, 18, 18, 1] : [255, 255, 255, 1];
    return layers.reverse().reduce((under, top) => over(top, under), canvas);
  };
  const luminance = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const el of all.filter((e) => ownText(e) && !e.matches(":disabled, [aria-disabled=true]"))) {
    const cs = getComputedStyle(el);
    // ★、× 这类单个符号按图形要求 3:1。
    const symbol = /^[^\p{L}\p{N}]{1,2}$/u.test(el.textContent.trim());
    const bg = background(el);
    if (!bg) {
      add(info, "对比度无法自动判断", "背景是图片或渐变，请看截图", el);
      continue;
    }
    const [hi, lo] = [luminance(over(rgba(cs.color), bg)), luminance(bg)].sort((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    const size = parseFloat(cs.fontSize);
    const need = symbol || size >= 24 || (size >= 18.66 && cs.fontWeight >= 700) ? 3 : 4.5;
    if (ratio < need) add(errors, "文字对比度不足", `${ratio.toFixed(2)}:1，至少 ${need}:1`, el);
  }

  // 文字截断
  for (const el of all.filter(ownText)) {
    const cs = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && /hidden|clip/.test(cs.overflowX)) {
      if (cs.textOverflow !== "ellipsis") add(errors, "文字被截断", "没有省略号", el);
      else if (!el.closest("[title], [aria-label]")) add(warnings, "省略的文字看不到全文", "补 title，或提供展开方式", el);
    }
  }

  // 标题层级
  // 只给读屏用的标题也算标题，但不比较字号。
  const heads = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter((e) => e.checkVisibility() && !e.closest("[data-design-ignore]"));
  const h1 = heads.filter((h) => h.tagName === "H1").length;
  if (h1 !== 1) add(errors, "标题层级", `页面有 ${h1} 个 h1，应该正好 1 个`);
  heads.forEach((h, i) => {
    if (i && h.tagName[1] - heads[i - 1].tagName[1] > 1) add(errors, "标题层级", `${heads[i - 1].tagName} 直接跳到 ${h.tagName}`, h);
  });
  const sizes = [1, 2, 3, 4, 5, 6].map((n) => heads.filter((h) => h.tagName === `H${n}` && visible(h)).map((h) => parseFloat(getComputedStyle(h).fontSize)));
  const used = sizes.map((s, i) => ({ n: i + 1, min: Math.min(...s), max: Math.max(...s) })).filter((s) => isFinite(s.max));
  used.forEach((s, i) => {
    if (i && s.max > used[i - 1].min) add(errors, "标题层级", `H${s.n} (${s.max}px) 比 H${used[i - 1].n} (${used[i - 1].min}px) 大`);
  });

  // 表格数字列右对齐
  const NUMERIC = /^[-+]?[¥$€]?[\d,]*\.?\d+\s*(%|[a-zA-Zµ]{1,3}|[万亿])?$/;
  for (const table of all.filter((e) => e.tagName === "TABLE")) {
    const rows = [...table.tBodies].flatMap((b) => [...b.rows]).filter(visible);
    for (let i = 0; i < (rows[0]?.cells.length ?? 0); i++) {
      const cells = rows.map((r) => r.cells[i]).filter((c) => c && visible(c) && !/^[-–—]?$/.test(c.innerText.trim()));
      if (cells.length < 2 || !cells.every((c) => NUMERIC.test(c.innerText.trim()))) continue;
      const head = table.tHead?.rows[0]?.cells[i];
      for (const c of [head, cells[0]].filter(Boolean)) {
        if (!/right|end/.test(getComputedStyle(c).textAlign)) add(errors, "数字列没有右对齐", `第 ${i + 1} 列`, c);
      }
    }
  }

  return { errors, warnings, info };
}
