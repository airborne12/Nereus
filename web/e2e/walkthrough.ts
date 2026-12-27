// Build portable walkthroughs from real Chromium captures made by overview.e2e.ts
// or, with --imports, imports.e2e.ts.
// Run this after the test with the same SHOTS directory. Does not require a running API.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface Screen {
  name: string; tab: string; title: string; note: string; x: number; y: number; mobileX?: number; phone?: boolean;
}

const imports: Screen[] = [
  { name: 'empty', tab: '第一次使用', title: '从一个能核对结果的任务开始', x: .45, y: .37,
    note: '第一次登录的团队可以先看订单查询样例。拿到自己的数据后，按保存文件、同步工作站或接入应用选择入口。' },
  { name: 'start', tab: '选入口', title: '拿到一个出错的会话文件，怎么查？', x: .44, y: .36,
    note: '进入 Data sources。可以直接选择单个文件，也可以把 Claude 项目目录里的主会话、子代理和元数据一起交给浏览器整理。' },
  { name: 'local', tab: '本地检查', title: '发送之前，先看哪些内容会离开电脑', x: .46, y: .47,
    note: '本地预览里，测试密码已经替换成 [REDACTED]。损坏的文件定位到第 2 行。此时没有任何轨迹请求发出。' },
  { name: 'preview', tab: '预检', title: '确认服务端能读懂这批数据', x: .52, y: .51,
    note: '点 Check files 后先看标题、时间、事件数和分支。这里有两份有效记录和一个坏文件，可以只选两条有效会话入库。' },
  { name: 'recovery', tab: '断网恢复', title: '服务器已经写入，上传响应却在途中丢失', x: .71, y: .57,
    note: '测试中刻意断开两次连接。第二条凭请求回执确认，第一条的回执查询也断了。Retry uploads 只重新发送第一条，服务端按原 ID 和内容识别重复。' },
  { name: 'conflict', tab: '版本冲突', title: '区分重复文件和同一个 ID 的新内容', x: .5, y: .5,
    note: '完全重复的会话可以直接打开。内容不同的会话需要先核对，再勾选整棵树替换。若服务器上已有更新的版本，旧确认会失效。' },
  { name: 'activity', tab: '接收历史', title: '上个月的会话刚刚导入，在哪里找？', x: .57, y: .75,
    note: 'Recent activity 按接收时间排列。点会话 ID 可直接打开，不受 Overview 时间窗口影响。管理员还可以按指定密钥查看接入情况。' },
  { name: 'cli', tab: '工作站', title: '先验证远程写入，再授权同步本机文件', x: .51, y: .54,
    note: '从自己的 Nereus 实例下载 Node.js 客户端。用不读本地文件的样例验证写入，再通过离线预览检查范围。记忆同步单独开启。' },
  { name: 'http', tab: '应用后端', title: '让应用发来第一条真实请求', x: .8, y: .4,
    note: 'curl、Python、Node.js 三份示例都通过了实测。右侧只显示这次接入和当前环境收到的数据。密钥从环境变量读取。' },
  { name: 'session', tab: '核对轨迹', title: '用户收到了什么回答？', x: .72, y: .27,
    note: '打开刚收到的样例会话。从左侧能看出，助手先查订单，再回复用户今天送达。重复提交同一请求仍然只保留一条会话。' },
  { name: 'tool', tab: '检查工具', title: '助手查的是用户问的那个订单吗？', x: .77, y: .49,
    note: '点开第 1 步的 Arguments，核对 lookup_order 收到的订单号 1042 和工具返回的派送状态。网页、工作站和后端发送的样例都能这样核对。' },
  { name: 'mobile-preview', tab: '成员视角', title: '在手机上也可以核对样例', x: .5, y: .45, phone: true,
    note: '成员可检查文件、查看已有会话。写入和密钥管理由管理员负责。点截图可以放大查看。' },
];

const workflow: Screen[] = [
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

export function walkthrough(imagePath: (name: string) => string, mode: 'workflow' | 'imports' = 'workflow'): string {
  const screens = mode === 'imports' ? imports : workflow;
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nereus · ${mode === 'imports' ? '从首次接入到核对会话' : '轨迹复核、经验复用与运行分析'}</title>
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
.phone img{height:100%;width:auto;margin:auto}
.zoom .phone img{width:390px;height:auto}
.zoom .shot{cursor:zoom-out}
.zoom img{width:max(1440px,135%)}
footer{justify-content:space-between;margin-top:9px;gap:8px}
footer span{font-size:12px;color:var(--muted-foreground,#53627d);font-variant-numeric:tabular-nums}
footer button{border-color:var(--border,#d9e0eb)}
footer div{gap:6px}
@media(min-width:551px) and (max-width:950px){p{min-height:3.1em}${mode === 'imports' ? 'nav{display:grid;grid-template-columns:repeat(6,1fr)}' : ''}}
@media(min-width:300px) and (max-width:390px){nav{display:grid;grid-template-columns:repeat(${mode === 'imports' ? 4 : 5},1fr)}}
@media(max-width:550px){nav button{font-size:12px;padding:5px clamp(1px,calc(8vw - 25px),6px)}nav{gap:1px}p{font-size:13px}footer button{padding:4px 7px}footer span{font-size:11px}.shot{aspect-ratio:1.6}.zoom img{width:1120px}}
</style></head>
<body><main>
<nav aria-label="演示步骤">${screens.map((s, i) => `<button aria-controls="screen-${i}"${i === 0 ? ' aria-current="step"' : ''}>${s.tab}</button>`).join('')}</nav>
<section aria-live="polite">
${screens.map((s, i) => `<article id="screen-${i}"${i ? ' hidden' : ''}>
<h2>${s.title}</h2><p>${s.note}</p>
<div class="shot${s.phone ? ' phone' : ''}" tabindex="0" role="button" aria-label="切换截图缩放" data-x="${s.x}" data-mobile-x="${s.mobileX ?? s.x}" data-y="${s.y}">
<img width="${s.phone ? 390 : 1440}" height="${s.phone ? 844 : mode === 'imports' ? 940 : 900}" src="${imagePath(s.name)}" alt="Nereus 实际页面 · ${s.tab}"></div></article>`).join('\n')}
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
  const mode = process.argv.includes('--imports') ? 'imports' : 'workflow';
  const html = walkthrough((name) => 'data:image/png;base64,' + readFileSync(resolve(dir, mode + '-' + name + '.png')).toString('base64'), mode);
  const file = resolve(dir, mode === 'imports' ? 'Nereus-imports.html' : 'Nereus.html');
  writeFileSync(file, html);
  console.log(file);
}
