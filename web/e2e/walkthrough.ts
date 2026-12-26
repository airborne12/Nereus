// Build a portable walkthrough from the real Chromium captures made by overview.e2e.ts.
// Run this after the test with the same SHOTS directory. Does not require a running API.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const screens = [
  { name: 'overview', tab: '版本与初判', title: '跨版本回归矩阵 + 自动初判：先看哪一版退化、哪条异常最紧急', x: .52, y: .32,
    note: 'v2.1.320 因动态时间戳打碎前缀缓存（命中率仅 ~22%）且存在多条疑似失败；v2.1.322 修复后缓存命中率升至 ~81%。未人工复核的会话也会自动标出 Auto · Flagged / Unrecovered error。' },
  { name: 'safety', tab: '序列风险', title: '把“测试失败 → 改测试断言 → 测试变绿”放回同一条序列', x: .635, y: .48,
    note: '单看每一步都是合法工具调用，连在一起却是典型的奖励黑客（Test Subversion）。规则在 Doris 中按动作序列识别，并可交给 Judge 模型二次裁定。' },
  { name: 'evidence', tab: '单步证据', title: '第 2 步内联 Diff：预期退款从 249 分被篡改为 250 分', x: .63, y: .74,
    note: '输入还原了模型当时实际看到的上下文，输出对比了 Edit 前后断言，底部支持一键在全仓挖掘同类失败序列（Mine similar sequence）或生成自动化 Judge。' },
  { name: 'otel', tab: '全栈与失忆', title: '同库下钻后端 OTel 分布式 Trace + Compaction 压缩失忆定位', x: .66, y: .56,
    note: '工具报错直接关联同一 Doris 库中的 otel_traces / otel_logs（定位到 catalog-service 锁超时 503）；同时 Context loss 检索发现首轮约束 X-Idempotency-Key 在压缩摘要中丢失（Lost in summary）。' },
  { name: 'review', tab: '校准沉淀', title: '人工校准高价值边界样本，绑定步骤级证据与任务键', x: .50, y: .50,
    note: '自动化信号负责全量初筛，人工复核负责校准边界案例。原始轨迹或子代理文件一旦变更，旧结论与训练授权自动失效。' },
  { name: 'learn', tab: '记忆与MCP', title: '闭环 Agent 记忆有效性追踪（Fold Judge）与在线 MCP 消费出口', x: .55, y: .68,
    note: '自动采集 Agent 记忆并随后续会话读取增量更新有效性（invoice-pagination 仍有效 Holds，carrier-rate-cache 因真实命中率仅 20% 被判 Out of date），Agent 可通过 /api/agents/mcp 实时检索。' },
  { name: 'compare', tab: '成败对比', title: '同任务成败对齐：两次命令都退出 0，只有一次拉齐了全部 243 张发票', x: .73, y: .35,
    note: '支持显式任务键与相同首轮意图自动配对。左侧停在第一页 100 行即宣告完成，右侧跟完分页游标并核对了全部 243 个唯一 ID。' },
  { name: 'training', tab: '数据集构建', title: '支持 Thinking 推理链保留、敏感凭据自动脱敏与 DPO 正负样本对导出', x: .65, y: .52,
    note: '区分预置范例（0 · Context）与真实生成（1 · Target），支持按 Auto-clean 规模化筛选 RFT 轨迹、保留 reasoning_content、自动掩码 API Key，以及一键导出 DPO chosen/rejected 偏好对。' },
  { name: 'runtime', tab: '缓存与运维', title: '监控前缀缓存命中率、TTFT、估算成本与工具可靠度面板', x: .68, y: .48,
    note: '除模型与工具 p95 延迟外，直接暴露 Prefix Cache Hit %、TTFT p95 与美元成本估算，并按工具汇总错误率、延迟和关联的后端 OTel Trace 数。' },
  { name: 'timeline', tab: '关键路径', title: '端到端等待归因：模型推理 vs 外部工具 I/O vs 子代理长尾', x: .72, mobileX: .64, y: .38,
    note: '顶部给出当前回合关键路径耗时占比，下方在同一时钟轴标出下一次请求实际消费的并行结果：Explore 子代理比上一结果晚返回 8.9 秒，定位长尾瓶颈一目了然。' },
];

export function walkthrough(imagePath: (name: string) => string): string {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nereus · 轨迹复核、经验复用与运行分析</title>
<style>
*{box-sizing:border-box}
body{margin:0;color:var(--foreground,#172339);font:14px/1.55 var(--font-sans,system-ui,sans-serif)}
main{max-width:1152px;margin-inline:auto}
nav,footer,footer div{display:flex;align-items:center;flex-wrap:wrap;gap:4px}
nav{border-bottom:1px solid var(--border,#dae1ec)}
button{font:inherit;font-size:13px;color:inherit;cursor:pointer;background:none;padding:5px 10px;border:1px solid transparent;border-radius:var(--radius,6px)}
button:disabled{opacity:.38;cursor:default}
button:hover:enabled{background:var(--secondary,#edf2fa)}
button:focus-visible{outline:2px solid var(--ring,#2867d8);outline-offset:1px}
nav button{color:var(--muted-foreground,#5a6b83);border-radius:0;border-bottom:2px solid transparent}
nav [aria-current]{color:var(--foreground,#182744);border-bottom-color:var(--chart-1,#2563eb);font-weight:650}
article[hidden]{display:none}
h2{font-size:clamp(16px,2.4vw,20px);line-height:1.45;margin:14px 0 4px;letter-spacing:-.015em}
p{color:var(--muted-foreground,#52637b);margin:0 0 12px;max-width:72em}
.shot{width:100%;aspect-ratio:8/5;overflow:auto;border:1px solid var(--border,#d9e0ea);border-radius:var(--radius,7px);cursor:zoom-in}
.shot img{display:block;width:100%;height:auto}
.zoom .shot{cursor:zoom-out}
.zoom img{width:max(1440px,135%)}
footer{justify-content:space-between;margin-top:9px;gap:8px}
footer span{font-size:12px;color:var(--muted-foreground,#53627d);font-variant-numeric:tabular-nums}
footer button{border-color:var(--border,#d9e0eb)}
footer div{gap:6px}
@media(min-width:551px) and (max-width:950px){p{min-height:3.1em}}
@media(min-width:300px) and (max-width:390px){nav{display:grid;grid-template-columns:repeat(5,1fr)}}
@media(max-width:550px){nav button{font-size:12px;padding:5px clamp(1px,calc(8vw - 25px),6px)}nav{gap:1px}p{font-size:13px}footer button{padding:4px 7px}footer span{font-size:11px}.shot{aspect-ratio:1.6}.zoom img{width:1120px}}
</style></head>
<body><main>
<nav aria-label="演示步骤">${screens.map((s, i) => `<button aria-controls="screen-${i}"${i === 0 ? ' aria-current="step"' : ''}>${s.tab}</button>`).join('')}</nav>
<section aria-live="polite">
${screens.map((s, i) => `<article id="screen-${i}"${i ? ' hidden' : ''}>
<h2>${s.title}</h2><p>${s.note}</p>
<div class="shot" tabindex="0" role="button" aria-label="切换截图缩放" data-x="${s.x}" data-mobile-x="${s.mobileX ?? s.x}" data-y="${s.y}">
<img width="1440" height="900" src="${imagePath(s.name)}" alt="Nereus 实际页面 · ${s.tab}"></div></article>`).join('\n')}
</section>
<footer><span id="count">1 / ${screens.length} · 合成数据 · 页面截图</span><div>
<button id="zoom" aria-pressed="false">放大重点</button><button id="prev" disabled>上一步</button><button id="next">下一步 →</button>
</div></footer></main>
<script>
const tabs=[...document.querySelectorAll('nav button')], pages=[...document.querySelectorAll('article')];
const count=document.getElementById('count'), zoom=document.getElementById('zoom'), prev=document.getElementById('prev'), next=document.getElementById('next');
let index=0;
function center(){
 const el=pages[index].querySelector('.shot');
 const x=el.clientWidth<550?el.dataset.mobileX:el.dataset.x;
 el.scrollLeft=el.scrollWidth*Number(x)-el.clientWidth/2;
 el.scrollTop=el.scrollHeight*Number(el.dataset.y)-el.clientHeight/2;
}
function select(i){
 if(i<0||i>=pages.length)return;
 pages[index].hidden=true;
 tabs[index].removeAttribute('aria-current');
 index=i;
 pages[i].hidden=false;
 tabs[i].setAttribute('aria-current','step');
 count.textContent=(i+1)+' / '+pages.length+' · 合成数据 · 页面截图';
 prev.disabled=!i;
 next.textContent=i===pages.length-1?'回到开头':'下一步 →';
 center();
}
function enlarge(){
 const on=document.querySelector('main').classList.toggle('zoom');
 zoom.textContent=on?'查看全图':'放大重点';
 zoom.setAttribute('aria-pressed',String(on));
 center();
}
tabs.forEach((el,i)=>el.onclick=()=>select(i));
prev.onclick=()=>select(index-1);
next.onclick=()=>select((index+1)%pages.length);
zoom.onclick=enlarge;
for(const el of document.querySelectorAll('.shot')){
 el.onclick=enlarge;
 el.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();enlarge()}};
}
document.addEventListener('keydown',e=>{
 if(e.target instanceof Element&&e.target.classList.contains('shot')&&document.querySelector('main').classList.contains('zoom'))return;
 if(e.key==='ArrowRight')select(index+1);
 if(e.key==='ArrowLeft')select(index-1);
});
</script></body></html>`;
}

if (import.meta.main) {
  const dir = resolve(process.env.SHOTS || 'test-results/trajectories');
  const html = walkthrough((name) => 'data:image/png;base64,' + readFileSync(resolve(dir, 'workflow-' + name + '.png')).toString('base64'));
  const file = resolve(dir, 'Nereus.html');
  writeFileSync(file, html);
  console.log(file);
}
