"""Self-contained HTML report (no external assets, no network)."""

from __future__ import annotations

import html
import json
import time
from typing import Any, Dict, List, Optional, Sequence

from . import moments as M
from .playback import keyframes, validate
from .recording import Recording
from .state import Analysis

CSS = """
:root{--bg:#070b12;--panel:#0d1420;--line:#1b2b3f;--fg:#d8e6f2;--dim:#7b91a8;
--accent:#37f28d;--warn:#ffb020;--err:#ff4d6d;--blue:#4aa8ff}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(1200px 600px at 70% -10%,#10243a 0%,var(--bg) 60%);
color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;padding:28px 32px 60px}
h1{font-size:22px;margin:0 0 4px;letter-spacing:.5px}
h2{font-size:15px;text-transform:uppercase;letter-spacing:1.6px;color:var(--accent);
margin:34px 0 12px;border-bottom:1px solid var(--line);padding-bottom:6px}
.sub{color:var(--dim);font-size:12px;margin-bottom:18px}
.cards{display:flex;flex-wrap:wrap;gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;
padding:12px 16px;min-width:130px}
.card .k{font-size:10px;letter-spacing:1.2px;color:var(--dim);text-transform:uppercase}
.card .v{font-size:20px;color:var(--accent);margin-top:3px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}
th{color:var(--dim);font-weight:400;font-size:11px;letter-spacing:1px;text-transform:uppercase}
tr.local td{color:var(--accent)}
.tag{display:inline-block;padding:1px 7px;border-radius:20px;font-size:10.5px;
border:1px solid var(--line);color:var(--dim);margin-right:6px}
.ok{color:var(--accent);border-color:#1d5c3f}
.bad{color:var(--err);border-color:#5c1d2b}
.warn{color:var(--warn);border-color:#5c4a1d}
.moment{display:flex;gap:12px;align-items:flex-start;padding:8px 0;border-bottom:1px dashed var(--line)}
.moment .t{color:var(--blue);min-width:64px;cursor:pointer}
.moment .ttl{color:var(--fg)}
.moment .det{color:var(--dim);font-size:12px}
.bar{height:8px;background:#12202f;border-radius:6px;overflow:hidden}
.bar>i{display:block;height:100%;background:linear-gradient(90deg,#1b8f5a,var(--accent))}
canvas{width:100%;height:190px;display:block}
.row{display:grid;grid-template-columns:1fr 1fr;gap:16px}
small{color:var(--dim)}
.foot{color:var(--dim);font-size:11px;margin-top:36px}
code{color:#9fe8c4}
"""

JS = """
const D = window.__DATA__;
const cv = document.getElementById('chart');
const ctx = cv.getContext('2d');
let hoverT = null;
function resize(){
  const r = cv.getBoundingClientRect();
  cv.width = Math.max(600, r.width * devicePixelRatio);
  cv.height = 190 * devicePixelRatio;
  draw();
}
function draw(){
  const W = cv.width, H = cv.height;
  const s = D.series, n = s.buckets;
  ctx.clearRect(0,0,W,H);
  const pad = 8*devicePixelRatio;
  // packets area
  const maxP = Math.max(1, ...s.packets);
  ctx.beginPath();
  s.packets.forEach((v,i)=>{
    const x = pad + (W-2*pad) * (i/Math.max(1,n-1));
    const y = H - pad - (H-2*pad) * (v/maxP);
    i? ctx.lineTo(x,y) : ctx.moveTo(x,y);
  });
  ctx.lineTo(W-pad, H-pad); ctx.lineTo(pad, H-pad); ctx.closePath();
  const g = ctx.createLinearGradient(0,0,0,H);
  g.addColorStop(0,'rgba(55,242,141,.35)'); g.addColorStop(1,'rgba(55,242,141,0)');
  ctx.fillStyle = g; ctx.fill();
  ctx.strokeStyle = '#37f28d'; ctx.lineWidth = 1.4*devicePixelRatio; ctx.stroke();
  // event markers
  const colors = {kill:'#ff4d6d', death:'#ffb020', level_up:'#4aa8ff',
                  wave:'#b07dff', mark:'#ffffff', alien_kill:'#7dff9f',
                  module_destroyed:'#ff7d4d', survival_start:'#ffe14d'};
  s.events.forEach(e=>{
    const x = pad + (W-2*pad) * (e.t/s.bucket_ms/Math.max(1,n-1));
    ctx.strokeStyle = colors[e.kind] || '#7b91a8';
    ctx.globalAlpha = .75; ctx.beginPath();
    ctx.moveTo(x, H-pad); ctx.lineTo(x, H-pad-26*devicePixelRatio); ctx.stroke();
    ctx.globalAlpha = 1;
  });
  // local score overlay
  if (s.local_score && s.local_score.length){
    const maxS = Math.max(1, ...s.local_score);
    ctx.beginPath();
    s.local_score.forEach((v,i)=>{
      const x = pad + (W-2*pad) * (i/Math.max(1,n-1));
      const y = H - pad - (H-2*pad) * (v/maxS) * .9;
      i? ctx.lineTo(x,y) : ctx.moveTo(x,y);
    });
    ctx.strokeStyle = 'rgba(74,168,255,.85)'; ctx.lineWidth = 1.2*devicePixelRatio; ctx.stroke();
  }
  if (hoverT !== null){
    const x = pad + (W-2*pad) * (hoverT/Math.max(1,(n-1)*s.bucket_ms/1000));
    ctx.strokeStyle='#d8e6f2'; ctx.globalAlpha=.4;
    ctx.beginPath(); ctx.moveTo(x,pad); ctx.lineTo(x,H-pad); ctx.stroke(); ctx.globalAlpha=1;
  }
  ctx.fillStyle='#7b91a8'; ctx.font = (10*devicePixelRatio)+'px ui-monospace';
  ctx.fillText('пакеты/с', pad, pad + 10*devicePixelRatio);
  ctx.fillText('счёт игрока', pad, pad + 24*devicePixelRatio);
}
cv.addEventListener('mousemove', e=>{
  const r = cv.getBoundingClientRect();
  const frac = (e.clientX - r.left) / r.width;
  hoverT = frac * (D.series.buckets-1) * D.series.bucket_ms/1000;
  document.getElementById('hover').textContent = hoverT.toFixed(1) + ' s';
  draw();
});
cv.addEventListener('mouseleave', ()=>{hoverT=null;
  document.getElementById('hover').textContent='';draw();});
window.addEventListener('resize', resize);
resize();
function seek(t){
  document.querySelectorAll('.moment').forEach(m=>m.style.background='');
  navigator.clipboard && navigator.clipboard.writeText(String(t));
  const el = document.getElementById('seeked');
  el.textContent = 't = ' + t.toFixed(2) + ' s (скопировано)';
}
"""

HTML = """<!DOCTYPE html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title}</title><style>{css}</style></head>
<body>
<h1>🎮 {name}</h1>
<div class="sub">{mode} · {duration} · {frames} кадров · сформировано {now}</div>

<div class="cards">
  <div class="card"><div class="k">длительность</div><div class="v">{duration}</div></div>
  <div class="card"><div class="k">кадры in/out</div><div class="v">{in_out}</div></div>
  <div class="card"><div class="k">кораблей</div><div class="v">{ships}</div></div>
  <div class="card"><div class="k">убийств</div><div class="v">{kills}</div></div>
  <div class="card"><div class="k">тик</div><div class="v">{tick_rate}</div></div>
  <div class="card"><div class="k">полезная нагрузка</div><div class="v">{payload}</div></div>
  <div class="card"><div class="k">моментов</div><div class="v">{moments}</div></div>
  <div class="card"><div class="k">реплей 1.8.8</div><div class="v">{replay}</div></div>
</div>

<h2>Таймлайн <small id="hover" style="margin-left:10px"></small></h2>
<div class="panel"><canvas id="chart"></canvas>
<div class="sub" style="margin:8px 0 0">зелёный — пакеты сервера/с · синий — счёт игрока · метки: <span class="tag bad">убийство</span>
<span class="tag warn">смерть</span><span class="tag">уровень</span><span class="tag">волна</span></div></div>
<div class="sub" id="seeked"></div>

<h2>Проверка пригодности к воспроизведению</h2>
<div class="panel"><table><tr><th>проверка</th><th>результат</th><th>что делать</th></tr>
{checks}
</table></div>

<h2>Моменты</h2>
<div class="panel">{moments_html}</div>

<h2>Игроки</h2>
<div class="panel"><table>
<tr><th>#</th><th>корабль</th><th>счёт</th><th>убийств</th><th>смертей</th><th>уровень</th><th>в игре</th></tr>
{ships_html}
</table></div>

<div class="row">
<h2 style="grid-column:1/-1">Диагностика</h2>
<div class="panel"><table>{diag_html}</table></div>
<div class="panel"><div class="sub" style="margin-top:0">Распределение пакетов</div>{hist_html}</div>
</div>

<div class="foot">sbrec · формат {fmt} · keyframes: {keyframes}<br>
Откройте <code>python -m sbrec moments FILE</code> для списка моментов и
<code>python -m sbrec clip FILE --auto --keyframe</code> для нарезки клипов.</div>
<script>window.__DATA__ = {data};</script>
<script>{js}</script>
</body></html>
"""


def _fmt_dur(ms: int) -> str:
    s = ms / 1000.0
    if s < 60:
        return "%.1f s" % s
    return "%d:%04.1f" % (int(s // 60), s % 60)


def build(rec: Recording, an: Analysis, mts: Sequence[M.Moment],
          path: Optional[str] = None) -> str:
    d = an.as_dict()
    series = an.series or {"bucket_ms": 1000, "buckets": 1, "packets": [0],
                           "events": [], "local_score": [], "ships": []}
    checks = validate(rec)
    hist = d["packet_histogram"]
    total_hist = max(1, sum(hist.values()))

    checks_html = "\n".join(
        "<tr><td>%s</td><td><span class='tag %s'>%s</span> %s</td><td><small>%s</small></td></tr>"
        % (html.escape(c.name),
           "ok" if c.ok else ("bad" if c.severity == "error" else "warn"),
           "ok" if c.ok else c.severity,
           html.escape(c.message), html.escape(c.fix))
        for c in checks)

    if mts:
        moments_html = "\n".join(
            "<div class='moment' onclick=\"seek(%f)\">"
            "<div class='t'>%s</div><div><div class='ttl'>%s <span class='tag'>%s</span>"
            "<span class='tag'>%.0f</span></div><div class='det'>%s</div></div></div>"
            % (m.anchor / 1000.0, _fmt_dur(m.anchor), html.escape(m.title),
               html.escape(m.kind), m.score, html.escape(m.detail))
            for m in mts)
    else:
        moments_html = "<small>Моменты не найдены. Если в записи есть бои — " \
                       "проверьте, что записаны оба направления (in+out).</small>"

    ships_html = "\n".join(
        "<tr class='%s'><td>%d</td><td>%s</td><td>%d</td><td>%d</td><td>%d</td>"
        "<td>%d</td><td>%.1f–%.1f s</td></tr>"
        % ("local" if s["local"] else "", i + 1,
           html.escape(s["name"]) + (" <span class='tag ok'>вы</span>"
                                     if s["local"] else ""),
           s["score"], s["kills"], s["deaths"], s["level"],
           s["first_s"], s["last_s"])
        for i, s in enumerate(d["ships"]))

    diag = d["diagnostics"]
    diag_rows = [
        ("кадров", diag["frames"]),
        ("бинарных/текстовых", "%d / %d" % (diag["binary_frames"],
                                            diag["text_frames"])),
        ("пакетов", diag["packets"]),
        ("ввод", diag["input_frames"]),
        ("битых пакетов", diag["truncated"]),
        ("тики назад", diag["tick_backwards"]),
        ("сбросов тиков", diag["tick_resets"]),
        ("разрывов >1с", len(diag["gaps"])),
        ("welcome / entered", "%s / %s" % (diag["has_welcome"],
                                           diag["has_entered"])),
        ("тик/с (оценка)", diag["estimated_tick_rate"] or "—"),
    ]
    diag_html = "".join("<tr><td>%s</td><td>%s</td></tr>"
                        % (html.escape(str(k)), html.escape(str(v)))
                        for k, v in diag_rows)

    hist_html = "".join(
        "<div style='margin:5px 0'><div style='display:flex;justify-content:space-between'>"
        "<span>%s</span><small>%d</small></div>"
        "<div class='bar'><i style='width:%.1f%%'></i></div></div>"
        % (html.escape(name), cnt, 100.0 * cnt / total_hist)
        for name, cnt in list(hist.items())[:14])

    counts = rec.count_by_dir()
    payload_kb = sum(len(f.bytes()) for f in rec.frames) / 1024.0
    kfs = keyframes(rec)
    from .playback import simulate_v1
    v1 = simulate_v1(rec)
    data = {
        "meta": rec.meta,
        "series": series,
        "moments": [m.as_dict() for m in mts],
        "duration_ms": rec.duration_ms,
    }
    out = HTML.format(
        title=html.escape(rec.name()),
        css=CSS, js=JS,
        name=html.escape(rec.name()),
        mode=html.escape(str((an.world.mode or {}).get("id") or "—")),
        duration=_fmt_dur(rec.duration_ms),
        frames=len(rec.frames),
        now=time.strftime("%Y-%m-%d %H:%M"),
        in_out="%d / %d" % (counts.get("in", 0), counts.get("out", 0)),
        ships=len(an.world.ships),
        kills=sum(1 for e in an.events if e.kind == "kill"),
        tick_rate=("%.0f Hz" % an.world.diag.estimated_tick_rate)
        if an.world.diag.estimated_tick_rate else "—",
        payload="%.0f KB" % payload_kb,
        moments=len(mts),
        replay=("дубли ×%d" % v1.duplicates) if v1 else "—",
        checks=checks_html,
        moments_html=moments_html,
        ships_html=ships_html,
        diag_html=diag_html,
        hist_html=hist_html,
        keyframes=", ".join("%.1fs/%s" % (k["t"] / 1000.0, k["kind"])
                            for k in kfs[:6]),
        fmt=rec.raw_format or "sbrec",
        data=json.dumps(data, ensure_ascii=False),
    )
    if path:
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(out)
    return out
