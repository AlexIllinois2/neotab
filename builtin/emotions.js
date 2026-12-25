"use strict";
/* ---------- 数据：来自 doc/emoji.ods（列 C-J / M-AD 分左右象限，行 3-9 / 12-17 分上下象限） ----------
   注意：QUAD_DEFS 决定格位序号（第 i 个遍历到的格子 = slot i），
   因此改间距/字号参数不影响已保存布局；只有改这份数据才需要重建（自动指纹校验，无需手动升版本）。 */
const QUAD_DEFS = [
  { side:"L", rows:{ // 左上：痛苦 / 悲伤
    3:["J:💔"],
    4:["F:☠","G:💀","H:😵","I:😵‍💫","J:🫠"],
    5:["H:😭","I:🥹","J:🥺"],
    6:["H:😫","I:😩","J:😮‍💨"],
    7:["G:😖","H:😣","I:😞","J:😔"],
    8:["F:😓","G:😢","H:😥","I:🥲","J:😒"],
    9:["C:🤕","D:🤒","F:😷","G:🤮","H:🤢","I:🤧","J:🥶"]
  }},
  { side:"R", rows:{ // 右上：快乐 / 爱意
    3:["M:❤","N:💕","O:❤️‍🔥","P:💋"],
    4:["M:🥰","N:🤩","O:🤤","P:🥵"],
    5:["M:☺","N:😙","O:😚","P:😘","Q:😍","AD:😗"],
    6:["M:😋","N:😛","O:😝","P:😜","Q:🤪","R:🤗","S:👻","T:😈"],
    7:["M:😊","N:😁","O:😂","P:🤣","Q:😉"],
    8:["M:😌","N:😏","O:😎","P:🤠","Q:🤓","R:😇"],
    9:["M:🤭","N:😄","O:😆","P:😃","Q:😀"]
  }},
  { side:"L", rows:{ // 左下：生气 / 厌恶
    12:["F:🥸","G:🫥","H:😑","I:😐","J:😶"],
    13:["G:☹","H:🙁","I:🫤","J:😕"],
    14:["D:😅","F:🤡","G:💩","H:🙄","I:🙃","J:😬"],
    15:["G:🤬","H:😡","I:😠"],
    16:["D:👿","F:😤"]
  }},
  { side:"R", rows:{ // 右下：惊讶 / 恐惧
    12:["M:🥱","N:😴","O:😪","AD:🥴"],
    13:["M:😶‍🌫️","N:🫢","O:🫣","P:🤫","Q:🤐","R:🫡","T:🤑","U:🤥","AD:🥳"],
    14:["M:🤨","N:🤔","O:🧐","AD:😮"],
    15:["M:😳","N:😯","O:😲","P:🤯"],
    16:["M:😟","N:😦","O:😧"],
    17:["M:😨","N:😰","O:😱"]
  }}
];
/* ---------- 布局引擎 ----------
   重叠由容器结构性杜绝，只剩两类互不耦合的可调参数：
   · 尺度：FS_UNITS（字号/R）、ADV（字形盒/字号）—— 想要整体大一点小一点只动这两个；
   · 缝隙：GAP_H（行内相邻字形盒的缝）、GAP_V（行间缝）、AXIS_PAD（离中线的留白）——
     都是 flex gap 的硬下限，调大调小只会变挤/变松，永远不会互相叠上。
   JS 只算两个数：
   · 每行的纵向位置 d（唯一约束：该行按最小间距铺得下自己 → 往中线收；行间 ≥ 行距）；
   · 每行的弦长宽度（圆的几何，绕不开）。
   行内图标的横向分布完全交给 flex（space-between + gap）：
   放得下就均匀铺开；放不下按最小缝隙贴纵轴向外排开，宁可溢出圆边也不重叠。 */
const FS_UNITS = 0.08;   // 字号 / R
const ADV      = 1.3;     // 字形盒边长 / 字号
const GAP_H    = 0.35;    // 行内相邻字形盒的水平缝 / 字形盒（中心距 1.35 盒）
const GAP_V    = 0.30;    // 相邻行的垂直缝 / 字形盒（中心距 1.3 盒）
const AXIS_PAD = 0.045;   // 字形盒到中线的留白 / R

function colNum(s){ let n=0; for(const c of s) n = n*26 + (c.charCodeAt(0)-64); return n; }

/* ---------- 状态 ---------- */
let items = [], nextId = 1;
let R = 300, CX = 0, CY = 0, FS = 32, snapR = 0.08, stageRect = null, drag = null;
let skels = [], slots = [], defChs = [];

const stage   = document.getElementById("stage");
const world   = document.getElementById("world");
const circle  = document.getElementById("circle");
const halo    = document.getElementById("halo");
const trashEl = document.getElementById("trash");
const toastEl = document.getElementById("toast");
const overlay = document.getElementById("overlay");
const emoIn   = document.getElementById("emoInput");

/* ---------- 布局骨架 ---------- */
function buildSkeleton(){
  stage.querySelectorAll(".skel").forEach(e=>e.remove());
  skels = [];
  for(const q of QUAD_DEFS){
    const left = q.side === "L";
    const rks = Object.keys(q.rows).map(Number).sort((a,b)=>a-b);
    const top = rks[0] < 10;
    const box = document.createElement("div");
    box.className = "skel";
    /* 行顺序：内侧（贴横轴）在前 */
    const ordered = top ? rks.slice().reverse() : rks;
    for(const r of ordered){
      const rowEl = document.createElement("div");
      rowEl.className = "srow";
      /* 格顺序：内侧（贴纵轴）在前；左象限列号大者贴轴，右象限列号小者贴轴 */
      const cells = q.rows[r].map(s=>{
        const k = s.indexOf(":");
        return { c: colNum(s.slice(0,k)), ch: s.slice(k+1) };
      }).sort((a,b)=> left ? b.c-a.c : a.c-b.c);
      for(const cell of cells){
        const c = document.createElement("div");
        c.className = "scell"; c.dataset.ch = cell.ch;
        rowEl.appendChild(c);
      }
      if(left) rowEl.style.flexDirection = "row-reverse"; // 贴轴端对齐，放不下时向外溢出
      box.appendChild(rowEl);
    }
    world.appendChild(box);
    skels.push({ left, top, box });
  }
}

function relayout(){
  const W = stage.clientWidth, H = stage.clientHeight;
  R = Math.min(W,H)/2 * 0.99;
  FS = Math.max(15, Math.min(80, FS_UNITS*R));
  const G   = ADV*FS;            // 字形盒 px
  const IN  = AXIS_PAD*R;        // 中线留白 px
  /* 两侧最宽行的内容宽（含行内缝隙）；超出屏幕的部分把 world 撑宽，
     用 #stage 的横向滚动补看 —— 字号不缩，溢出的表情也能滚出来点到 */
  let cwL = 0, cwR = 0;
  for(const s of skels){
    for(const rw of s.box.querySelectorAll(".srow")){
      const n = rw.children.length;
      const cw = G*(n + (n-1)*GAP_H);
      if(s.left) cwL = Math.max(cwL, cw); else cwR = Math.max(cwR, cw);
    }
  }
  const padL = Math.max(0, IN + cwL - W/2);
  const padR = Math.max(0, IN + cwR - W/2);
  world.style.width  = (W + padL + padR)+"px";
  world.style.height = H+"px";
  CX = padL + W/2; CY = H/2;
  stage.scrollLeft = padL;       // 初始滚动让圆保持在屏幕正中
  circle.style.width = circle.style.height = (R*2)+"px";
  circle.style.left = (CX-R)+"px"; circle.style.top = (CY-R)+"px";
  const ghu = G/R;               // 字形盒（R 单位）
  const phu = ghu*(1+GAP_H);     // 行内最小中心距（R 单位）
  const pvu = ghu*(1+GAP_V);     // 行间最小中心距（R 单位）
  const dMax    = 1 - 0.8*ghu;             // 最外行中心界限
  const dInner  = 0.75*pvu;                // 最内行中心界限
  /* 行中心位于 d 时，最外格位允许的横向中心距离（按最外字形整角在圆内推导） */
  const xMax = d => Math.sqrt(Math.max(0, 1-(d+ghu/2)*(d+ghu/2))) - ghu/2;
  /* 该行 cnt 个图标按最小间距铺下时的最大 d；铺不下返回 -1 */
  const fitD = cnt => {
    const need = ghu/2 + AXIS_PAD + (cnt-1)*phu + ghu/2;
    return need >= 1 ? -1 : Math.sqrt(1 - need*need) - ghu/2;
  };
  for(const s of skels){
    const b = s.box.style;
    b.left = (s.left ? CX-R : CX)+"px";
    b.top  = (s.top  ? CY-R : CY)+"px";
    b.width = R+"px"; b.height = R+"px";
    const rows = [...s.box.querySelectorAll(".srow")];
    const n = rows.length;
    /* 行容量（DOM 序 = 内→外序） */
    const fit = rows.map(rw=>fitD(rw.children.length));
    const dOutIdeal = Math.min(fit[n-1] < 0 ? dMax : fit[n-1], dMax);
    /* 从最内行向外排：均匀分布为理想值；行距不够就向外挤（宁溢出圆边，绝不重叠）；
       某行按最小间距铺不下自己的弦宽时向中线收拢，但绝不挤进前一行的行距 */
    const ds = []; let yPrev = null;
    for(let j=0;j<n;j++){
      const ideal = n===1 ? dOutIdeal : dInner + (dOutIdeal - dInner) * j/(n-1);
      const pref = fit[j] >= 0 ? Math.min(ideal, fit[j]) : ideal;
      const d = (j===0 ? Math.max(pref, dInner) : Math.max(pref, yPrev + pvu));
      yPrev = d; ds.push(d);
    }
    rows.forEach((rw,j)=>{
      const d = ds[j];
      if(s.top) rw.style.top = (R - d*R - G/2)+"px";
      else      rw.style.top = (d*R - G/2)+"px";
      const w = Math.max(G, (xMax(d) + ghu/2 - AXIS_PAD)*R);
      rw.style.width = w+"px";
      if(s.left){ rw.style.right = IN+"px"; rw.style.left = "auto"; }
      else      { rw.style.left  = IN+"px"; rw.style.right = "auto"; }
      rw.style.gap = (GAP_H*G)+"px";
      [...rw.children].forEach(c=>{ c.style.width = c.style.height = G+"px"; });
    });
  }
  measureSlots();
  computeSnap();
  halo.style.width = halo.style.height = (FS*1.35)+"px";
  items.forEach(it=>{
    const el = stage.querySelector('.emo[data-id="'+it.id+'"]');
    if(el) applyPos(el, it);
  });
}

/* 骨架格位 → 圆心单位坐标（slots 序号 = QUAD_DEFS 遍历序，跨参数调整稳定） */
function measureSlots(){
  slots = []; defChs = [];
  const st = world.getBoundingClientRect();
  for(const s of skels){
    for(const rowEl of s.box.querySelectorAll(".srow")){
      for(const c of rowEl.children){
        const rct = c.getBoundingClientRect();
        slots.push({ x:(rct.left+rct.width/2-st.left-CX)/R,
                     y:(rct.top +rct.height/2-st.top -CY)/R });
        defChs.push(c.dataset.ch);
      }
    }
  }
}

function pos(it){ return it.slot!=null ? slots[it.slot] : {x:it.x, y:it.y}; }

/* 吸附半径：取格位间最小近邻距离的比例 */
function computeSnap(){
  let dmin = Infinity;
  for(let i=0;i<slots.length;i++){
    let best = Infinity;
    for(let j=0;j<slots.length;j++){
      if(i===j) continue;
      const d = Math.hypot(slots[i].x-slots[j].x, slots[i].y-slots[j].y);
      if(d<best) best=d;
    }
    if(best<dmin) dmin=best;
  }
  snapR = Math.min(0.18, dmin*0.7);
}

/* ---------- 渲染 ---------- */
function applyPos(el, it){
  const p = pos(it);
  el.style.left = (CX+p.x*R)+"px";
  el.style.top  = (CY+p.y*R)+"px";
  el.style.fontSize = FS+"px";
}
function renderItems(newId){
  stage.querySelectorAll(".emo").forEach(e=>e.remove());
  for(const it of items){
    const el = document.createElement("div");
    el.className = "emo" + (it.id===newId ? " new" : "");
    el.dataset.id = it.id; el.textContent = it.ch;
    applyPos(el, it);
    bindEmoji(el, it.id);
    world.appendChild(el);
    if(it.id===newId) setTimeout(()=>el.classList.remove("new"), 2200);
  }
}
function showHalo(i){
  const s = slots[i];
  halo.style.left = (CX+s.x*R)+"px";
  halo.style.top  = (CY+s.y*R)+"px";
  halo.style.display = "block";
}
function hideHalo(){ halo.style.display = "none"; }

/* ---------- 存储：指纹校验，规则/参数变更无需手动升版本 ----------
   布局以"格位序号"保存（slot = QUAD_DEFS 遍历序），间距字号随便调都不影响；
   只有 QUAD_DEFS 数据本身变化时指纹失配 → 默认表情回新默认位、自定义表情保留。 */
function hashStr(s){ let h=5381; for(const c of s) h = ((h*33) ^ c.codePointAt(0)) >>> 0; return h.toString(36); }
const FP     = hashStr(JSON.stringify(QUAD_DEFS) + "|slotmap1");
const LS_KEY = "emojiQuadLayout.data";
const LS_PREV   = ["emojiQuadLayout.v12"];
const LS_LEGACY = ["emojiQuadLayout.v12","emojiQuadLayout.v11","emojiQuadLayout.v10","emojiQuadLayout.v9",
                   "emojiQuadLayout.v8","emojiQuadLayout.v7","emojiQuadLayout.v6","emojiQuadLayout.v5",
                   "emojiQuadLayout.v4","emojiQuadLayout.v3","emojiQuadLayout.v2","emojiQuadLayout.v1"];

function save(){ localStorage.setItem(LS_KEY, JSON.stringify({fp:FP, items, nextId})); }

function loadData(){
  let restored = false;
  try{
    const d = JSON.parse(localStorage.getItem(LS_KEY));
    if(d && d.fp === FP && Array.isArray(d.items) && d.items.length &&
       d.items.every(it => it.slot==null || (Number.isInteger(it.slot) && it.slot>=0 && it.slot<slots.length))){
      items = d.items; nextId = d.nextId || items.length+1;
      restored = true;
    }
  }catch(e){}
  if(!restored){
    items = defChs.map((ch,i)=>({ id:i+1, ch, slot:i, x:null, y:null }));
    nextId = items.length + 1;
    /* 旧数据一次性迁移：默认表情回新默认位，用户添加的表情自由放置保留 */
    for(const prevKey of LS_PREV){
      try{
        const old = JSON.parse(localStorage.getItem(prevKey));
        if(!(old && Array.isArray(old.items) && old.items.length)) continue;
        const defSet = new Set(defChs);
        const oldSlots = Array.isArray(old.slots) ? old.slots : null;
        for(const o of old.items){
          if(defSet.has(o.ch)) continue;
          let px = null, py = null;
          if(o.slot != null && oldSlots && oldSlots[o.slot]){ px = oldSlots[o.slot].x; py = oldSlots[o.slot].y; }
          else if(o.x != null){ px = o.x; py = o.y; }
          const c = px != null ? clampPos(px, py) : { x: 0, y: 0 };
          items.push({ id: nextId++, ch: o.ch, slot: null, x: c.x, y: c.y });
        }
        break;                                   // 只认最近一个旧版本
      }catch(e){}
    }
    save();
  }
}

/* ---------- 交互：单击复制 / 长按拖动换位（手机桌面逻辑） / 拖入垃圾桶删除 ---------- */
function bindEmoji(el, id){
  let tid = null;
  const startDrag = ()=>{
    if(!drag || drag.active) return;
    drag.active = true;
    el.classList.add("dragging");
    trashEl.classList.add("show");
    if(navigator.vibrate) navigator.vibrate(20); // 手机长按震动反馈
  };
  const finishDrag = ()=>{
    el.classList.remove("dragging");
    trashEl.classList.remove("show","over");
    hideHalo();
    const it = drag.it;
    if(drag.overTrash){
      const ch = it.ch;
      items = items.filter(i=>i.id!==id);
      el.remove(); toast(NT.i18n.t("emoDeleted", [ch])); save();
      return;
    }
    if(drag.origin!=null){
      // 吸附回（可能已连续换位后的）目标格位
      it.slot = drag.origin;
      applyPos(el, it);
    }else if(drag.hover>=0){
      it.slot = drag.hover; it.x = null; it.y = null;
      applyPos(el, it);
    }else{
      // 自由落点：夹在圆内
      const nx=(parseFloat(el.style.left)-CX)/R, ny=(parseFloat(el.style.top)-CY)/R;
      const c = clampPos(nx,ny);
      it.x=c.x; it.y=c.y;
      el.style.left=(CX+c.x*R)+"px"; el.style.top=(CY+c.y*R)+"px";
    }
    save();
  };
  el.addEventListener("pointerdown", e=>{
    if(drag) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const it = items.find(i=>i.id===id); if(!it) return;
    stageRect = world.getBoundingClientRect();
    const p = pos(it);
    const cx = stageRect.left + CX + p.x*R;
    const cy = stageRect.top  + CY + p.y*R;
    drag = { it, el, active:false, overTrash:false, hover:-1, origin:it.slot,
             float0:(it.slot==null ? {x:p.x, y:p.y} : null),
             sx:e.clientX, sy:e.clientY,
             dx:e.clientX-cx, dy:e.clientY-cy };
    tid = setTimeout(startDrag, 350);
  });
  el.addEventListener("pointermove", e=>{
    if(!drag) return;
    if(!drag.active){
      // 长按生效前移动超过阈值：视为滑动浏览，取消长按（不拖动、也不触发复制）
      if(Math.hypot(e.clientX-drag.sx, e.clientY-drag.sy) > 10){
        clearTimeout(tid);
        drag.cancelled = true;
      }
      return;
    }
    // 表情自由跟随指针
    const px = e.clientX-drag.dx-stageRect.left;
    const py = e.clientY-drag.dy-stageRect.top;
    el.style.left = px+"px";
    el.style.top  = py+"px";
    checkTrash(e.clientX, e.clientY);
    if(drag.overTrash){ drag.hover=-1; hideHalo(); return; }
    // 悬停格位检测（stage 内坐标 -> 单位圆坐标）
    const hx = (px-CX)/R, hy = (py-CY)/R;
    let best=-1, bd=snapR;
    for(let i=0;i<slots.length;i++){
      const d = Math.hypot(slots[i].x-hx, slots[i].y-hy);
      if(d<bd){ bd=d; best=i; }
    }
    if(best!==drag.hover){
      drag.hover = best;
      if(best<0){ hideHalo(); }
      else{
        showHalo(best);
        const occ = items.find(o=>o.slot===best && o!==drag.it);
        if(occ){
          const occEl = stage.querySelector('.emo[data-id="'+occ.id+'"]');
          if(drag.origin!=null){
            occ.slot = drag.origin;      // 被占格的表情换到拖动方原来的格位
            drag.origin = best;          // 拖动方目标更新，可连续换位
          }else{
            // 自由拖动的表情挤开对方：对方浮到拖动方原来的自由位置
            occ.slot = null;
            occ.x = drag.float0 ? drag.float0.x : 0;
            occ.y = drag.float0 ? drag.float0.y : 0;
          }
          applyPos(occEl, occ);
        }
      }
    }
  });
  const up = ()=>{
    clearTimeout(tid);
    if(!drag) return;
    if(drag.active) finishDrag();
    else if(!drag.cancelled) copyEmoji(drag.it.ch);
    drag = null;
  };
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
}
function checkTrash(px,py){
  const r = trashEl.getBoundingClientRect();
  const over = px>=r.left-12 && px<=r.right+12 && py>=r.top-12 && py<=r.bottom+12;
  trashEl.classList.toggle("over", over);
  if(drag) drag.overTrash = over;
}
function clampPos(x,y){
  const l = Math.hypot(x,y);
  if(l>0.93){ x*=0.93/l; y*=0.93/l; }
  return {x,y};
}

/* ---------- 复制：Clipboard API → execCommand 兜底 → 弹窗手动复制 ----------
   手机浏览器首次点击时 clipboard.writeText 常 reject(NotAllowedError)，
   所以失败也要落到 execCommand，而不是直接报"复制失败"。 */
async function copyEmoji(ch){
  if(navigator.clipboard && navigator.clipboard.writeText){
    try{
      await navigator.clipboard.writeText(ch);
      toast(NT.i18n.t("emoCopied", [ch])); return;
    }catch(e){/* 落到兜底 */}
  }
  if(copyTextFallback(ch)){ toast(NT.i18n.t("emoCopied", [ch])); return; }
  manualCopy(ch);
}
function copyTextFallback(text){
  const t = document.createElement("textarea");
  t.value = text;
  t.setAttribute("readonly","");
  t.style.cssText = "position:fixed;top:0;left:0;font-size:16px;opacity:0;pointer-events:none";
  document.body.appendChild(t);
  let ok = false;
  try{
    if(/ipad|iphone|ipod/i.test(navigator.userAgent)){
      t.contentEditable = "true"; t.readOnly = false;
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(t);
      sel.removeAllRanges(); sel.addRange(range);
      t.setSelectionRange(0, text.length);
    }else{
      t.select(); t.setSelectionRange(0, text.length);
    }
    ok = document.execCommand("copy");
  }catch(e){}
  t.remove();
  window.getSelection && window.getSelection().removeAllRanges();
  return ok;
}
const copyOv  = document.getElementById("copyOverlay");
const copyIn  = document.getElementById("copyInput");
function manualCopy(ch){
  copyIn.value = ch;
  copyOv.classList.add("show");
  setTimeout(()=>{ copyIn.focus(); copyIn.select(); copyIn.setSelectionRange(0, ch.length); }, 60);
}
copyIn.addEventListener("click", ()=>{ copyIn.select(); copyIn.setSelectionRange(0, copyIn.value.length); });
document.getElementById("copyClose").addEventListener("click", ()=>copyOv.classList.remove("show"));
copyOv.addEventListener("click", e=>{ if(e.target===copyOv) copyOv.classList.remove("show"); });

/* ---------- 添加 / 删除 / 保存 ---------- */
/* 添加表情：优先放到离圆心最近的空闲格位；没有空格则自由放置 */
function addPosition(){
  const used = new Set(items.filter(i=>i.slot!=null).map(i=>i.slot));
  let bi=-1, bd=Infinity;
  slots.forEach((s,i)=>{
    if(used.has(i)) return;
    const d = Math.hypot(s.x,s.y);
    if(d<bd){ bd=d; bi=i; }
  });
  if(bi>=0) return {slot:bi};
  // 无空格：找与现有表情距离最大的随机点
  let best={x:0,y:0}, bs=-1;
  for(let k=0;k<260;k++){
    const a=Math.random()*Math.PI*2, rr=Math.sqrt(Math.random())*0.85;
    const x=Math.cos(a)*rr, y=Math.sin(a)*rr;
    let m=2;
    for(const it of items){
      const p=pos(it);
      const d=Math.hypot(p.x-x,p.y-y); if(d<m)m=d;
    }
    if(m>bs){ bs=m; best={x,y}; }
    if(bs>0.28) break;
  }
  return {slot:null, x:best.x, y:best.y};
}
let toastTimer = null;
function toast(msg){
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>toastEl.classList.remove("show"), 1500);
}

/* ---------- 工具栏 / 弹窗 ---------- */
document.getElementById("btnAdd").addEventListener("click", ()=>{
  emoIn.value=""; overlay.classList.add("show"); emoIn.focus();
});
document.getElementById("btnSave").addEventListener("click", ()=>{ save(); toast(NT.i18n.t("emoLayoutSaved")); });
document.getElementById("btnReset").addEventListener("click", ()=>{
  if(!confirm(NT.i18n.t("emoResetConfirm"))) return;
  localStorage.removeItem(LS_KEY);
  LS_LEGACY.forEach(k=>localStorage.removeItem(k));
  items = defChs.map((ch,i)=>({ id:i+1, ch, slot:i, x:null, y:null }));
  nextId = items.length+1;
  renderItems(); save(); toast(NT.i18n.t("emoResetDone"));
});
document.getElementById("dlgOk").addEventListener("click", addEmoji);
document.getElementById("dlgCancel").addEventListener("click", ()=>overlay.classList.remove("show"));
overlay.addEventListener("click", e=>{ if(e.target===overlay) overlay.classList.remove("show"); });
emoIn.addEventListener("keydown", e=>{
  if(e.key==="Enter") addEmoji();
  if(e.key==="Escape") overlay.classList.remove("show");
});
function addEmoji(){
  const ch = emoIn.value.trim();
  if(!ch){ toast(NT.i18n.t("emoInputEmpty")); return; }
  overlay.classList.remove("show");
  const id = nextId++;
  const p = addPosition();
  items.push({ id, ch, slot:p.slot, x:p.x!=null?p.x:null, y:p.y!=null?p.y:null });
  renderItems(id); save();
  toast(NT.i18n.t("emoAddedHint"));
}
stage.addEventListener("contextmenu", e=>e.preventDefault());
window.addEventListener("resize", relayout);

/* ---------- 启动 ---------- */
buildSkeleton();
relayout();
loadData();
renderItems();