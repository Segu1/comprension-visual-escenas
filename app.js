// Front de comprensión visual de escenas. Sin build: ES modules + @gradio/client desde CDN.
const CFG = window.APP_CONFIG || {};
const GRADIO_CLIENT = "https://cdn.jsdelivr.net/npm/@gradio/client@2.7.2/dist/index.min.js";

const POS_ES = {
  top_left: "arriba a la izquierda", top_center: "arriba al centro", top_right: "arriba a la derecha",
  middle_left: "al centro a la izquierda", center: "en el centro", middle_right: "al centro a la derecha",
  bottom_left: "abajo a la izquierda", bottom_center: "abajo al centro", bottom_right: "abajo a la derecha",
};
const SIZE_ES = { small: "chico", medium: "mediano", large: "grande" };
const PRED_ES = { left_of: "a la izquierda de", right_of: "a la derecha de", above: "por encima de", below: "por debajo de", overlaps: "se superpone con" };

let CATS = {}; // id -> {en, es}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function catName(id, scene) {
  const c = CATS[id];
  if (c) return c;
  const en = scene?.categories?.[id] ?? `cat ${id}`;
  return { en, es: en };
}

// color estable por categoría
function catColor(id) {
  const h = (id * 137.508) % 360;
  return { h, css: `hsl(${h} 72% 52%)`, rgb: hslToRgb(h / 360, 0.72, 0.52) };
}
function hslToRgb(h, s, l) {
  const f = (n) => { const k = (n + h * 12) % 12; const a = s * Math.min(l, 1 - l); return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return [f(0), f(8), f(4)];
}

// RLE no comprimido column-major (counts alterna fondo/objeto, empieza por fondo)
function decodeRLE(rle) {
  const [h, w] = rle.size;
  const out = new Uint8Array(h * w); // row-major
  let pos = 0;
  rle.counts.forEach((run, i) => {
    if (i % 2 === 1) {
      for (let p = pos; p < pos + run; p++) { const x = (p / h) | 0, y = p - x * h; out[y * w + x] = 1; }
    }
    pos += run;
  });
  return out;
}

// ---------------------------------------------------------------- motor determinista (port de execute_query de la pipeline)
function instances(scene, cat, minConf = 0) {
  return scene.objects.filter((o) => o.category_id === cat && o.confidence >= minConf).sort((a, b) => b.confidence - a.confidence);
}
function executeQuery(q, scene, th) {
  if (q.operation === "description") {
    const counts = new Map();
    scene.objects.filter((o) => o.confidence >= th).forEach((o) => { if (!counts.has(o.category_id)) counts.set(o.category_id, []); counts.get(o.category_id).push(o.id); });
    const ranked = [...counts.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 8);
    if (!ranked.length) return { value: "No se detectaron objetos con suficiente confianza.", evidence: [] };
    const parts = ranked.map(([c, ids]) => { const n = catName(c, scene); return `${ids.length} ${n.en} (${n.es})`; });
    return { value: "La escena contiene " + parts.join(", ") + ".", evidence: ranked.flatMap(([, ids]) => ids) };
  }
  const cat = q.category;
  if (q.operation === "count") { const o = instances(scene, cat, th); return { value: o.length, evidence: o.map((x) => x.id) }; }
  if (q.operation === "existence") { const o = instances(scene, cat, th); return { value: o.length ? "yes" : "no", evidence: o.slice(0, 1).map((x) => x.id) }; }
  if (q.operation === "position" || q.operation === "size") {
    const o = instances(scene, cat); if (!o.length) return { value: "unsupported", evidence: [] };
    return { value: o[0][q.operation], evidence: [o[0].id] };
  }
  if (q.operation === "relation") {
    const a = instances(scene, cat), b = instances(scene, q.category_b);
    if (!a.length || !b.length) return { value: "unsupported", evidence: [] };
    const [ax, ay] = a[0].centroid, [bx, by] = b[0].centroid;
    const t = { left_of: ax < bx, right_of: ax > bx, above: ay < by, below: ay > by }[q.predicate];
    return { value: t ? "yes" : "no", evidence: [a[0].id, b[0].id] };
  }
  return { value: "unsupported", evidence: [] };
}
function verbalize(op, v) {
  if (v === "unsupported") return "No hay información suficiente en el SceneJSON (no se detectó el objeto).";
  if (op === "description") return v;
  if (op === "count") return `Hay ${v} instancia(s).`;
  if (op === "existence" || op === "relation") return v === "yes" ? "Sí." : "No.";
  if (op === "position") return `Está ${POS_ES[v] ?? v}.`;
  if (op === "size") return `Es ${SIZE_ES[v] ?? v}.`;
  return String(v);
}

// ---------------------------------------------------------------- Space (gradio)
let clientP = null;
async function space() {
  if (!CFG.space) throw new Error("El Space todavía no está configurado (config.js).");
  if (!clientP) clientP = import(GRADIO_CLIENT).then((m) => m.Client.connect(CFG.space).then((c) => ({ c, m })));
  try { return await clientP; } catch (e) { clientP = null; throw e; }
}
const SPACE_URL = `https://huggingface.co/spaces/${CFG.space && !CFG.space.startsWith("http") ? CFG.space : "segudlq/comprension-visual-escenas"}`;
function spaceError(e) {
  const msg = String(e?.message || e || "");
  let text = "El modelo no pudo responder. Probá de nuevo en un rato.";
  if (/quota|runs limit|ZeroGPU/i.test(msg)) text = "Se agotó la cuota gratuita de GPU de esta página.";
  else if (/fetch|connect|config|503|502|sleep|building/i.test(msg)) text = "El modelo está despertando o actualizándose. Probá de nuevo en un minuto.";
  return `<span class="err">${esc(text)}</span><br><a class="btn hf-btn" href="${SPACE_URL}" target="_blank" rel="noopener">🤗 Probalo directo en Hugging Face</a>
    <span class="muted small">Con tu cuenta de Hugging Face usás tu propia cuota de GPU.</span>`;
}
function slimScene(scene) {
  return { ...scene, objects: scene.objects.map(({ mask, ...o }) => o) };
}

// ---------------------------------------------------------------- Viewer
class Viewer {
  constructor(host) {
    this.host = host;
    host.replaceChildren($("#viewer-tpl").content.cloneNode(true));
    this.el = host.firstElementChild;
    this.canvas = $(".canvas", this.el);
    this.ctx = this.canvas.getContext("2d");
    this.tip = $(".tip", this.el);
    this.layers = { masks: true, boxes: true, labels: false };
    this.hl = null;
    this.th = 0.45;
    this.bind();
  }

  bind() {
    $$(".chip", this.el).forEach((b) => b.addEventListener("click", () => {
      const k = b.dataset.layer; this.layers[k] = !this.layers[k]; b.classList.toggle("on", this.layers[k]); this.draw();
    }));
    const conf = $(".conf", this.el);
    conf.addEventListener("input", () => { this.th = +conf.value; $(".conf-out", this.el).textContent = this.th.toFixed(2); this.refresh(); });
    $$(".side-tabs button", this.el).forEach((b) => b.addEventListener("click", () => {
      $$(".side-tabs button", this.el).forEach((x) => x.setAttribute("aria-selected", x === b));
      $$(".side-body", this.el).forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.side));
    }));
    this.canvas.addEventListener("mousemove", (e) => this.hover(e));
    this.canvas.addEventListener("mouseleave", () => { this.setHl(null); this.tip.hidden = true; });
    $(".builder", this.el).addEventListener("submit", (e) => { e.preventDefault(); this.runBuilder(); });
    $(".b-op", this.el).addEventListener("change", () => this.builderUI());
    $(".free", this.el).addEventListener("submit", (e) => { e.preventDefault(); this.runFree(); });
    $(".dl-json", this.el).addEventListener("click", (e) => {
      e.preventDefault();
      const blob = new Blob([JSON.stringify(this.scene)], { type: "application/json" });
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${this.scene.image.id}.scene.json` });
      a.click(); URL.revokeObjectURL(a.href);
    });
  }

  async load(scene, imgSrc, { threshold, credit } = {}) {
    this.scene = scene;
    const cr = $(".credit", this.el);
    cr.hidden = !credit;
    if (credit) cr.innerHTML = `Foto: <a href="${esc(credit.source)}" target="_blank" rel="noopener">Flickr</a> vía COCO / LVIS · <a href="${esc(credit.license_url)}" target="_blank" rel="noopener">${esc(credit.license)}</a>`;
    if (threshold != null) { this.th = threshold; $(".conf", this.el).value = threshold; $(".conf-out", this.el).textContent = threshold.toFixed(2); }
    const img = new Image();
    img.src = imgSrc;
    await img.decode();
    this.img = img;
    const { width: W, height: H } = scene.image;
    this.canvas.width = W; this.canvas.height = H;
    // máscaras -> canvases coloreados
    this.objs = scene.objects.map((o) => {
      const col = catColor(o.category_id);
      const bits = o.mask ? decodeRLE(o.mask) : null;
      let layer = null;
      if (bits) {
        layer = document.createElement("canvas"); layer.width = W; layer.height = H;
        const lc = layer.getContext("2d"); const id = lc.createImageData(W, H);
        for (let i = 0; i < bits.length; i++) if (bits[i]) { const j = i * 4; id.data[j] = col.rgb[0]; id.data[j + 1] = col.rgb[1]; id.data[j + 2] = col.rgb[2]; id.data[j + 3] = 255; }
        lc.putImageData(id, 0, 0);
      }
      return { o, col, bits, layer, name: catName(o.category_id, scene) };
    });
    this.byId = Object.fromEntries(this.objs.map((x) => [x.o.id, x]));
    this.renderJSON();
    this.renderQA();
    this.refresh();
  }

  visible() { return this.objs.filter((x) => x.o.confidence >= this.th); }

  refresh() {
    const vis = this.visible();
    // mapa de etiquetas para el hover: gana el objeto más chico
    const { width: W, height: H } = this.scene.image;
    this.label = new Int32Array(W * H).fill(-1);
    const order = [...vis].sort((a, b) => b.o.area_ratio - a.o.area_ratio);
    order.forEach((x) => { const k = this.objs.indexOf(x); if (x.bits) for (let i = 0; i < x.bits.length; i++) if (x.bits[i]) this.label[i] = k; });
    this.renderObjects(vis);
    this.renderRelations(vis);
    this.builderOptions(vis);
    const d = executeQuery({ operation: "description" }, this.scene, this.th);
    $(".desc", this.el).textContent = this.scene.description && this.th === this.scene._th0 ? this.scene.description : d.value;
    this.draw();
  }

  draw() {
    const { ctx } = this; const { width: W, height: H } = this.scene.image;
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(this.img, 0, 0, W, H);
    const vis = this.visible().sort((a, b) => b.o.area_ratio - a.o.area_ratio);
    const hlSet = this.hl ? new Set(this.hl) : null;
    if (this.layers.masks) {
      vis.forEach((x) => {
        if (!x.layer) return;
        ctx.globalAlpha = hlSet ? (hlSet.has(x.o.id) ? 0.62 : 0.12) : 0.42;
        ctx.drawImage(x.layer, 0, 0);
      });
      ctx.globalAlpha = 1;
    }
    const lw = Math.max(1.5, W / 450);
    if (this.layers.boxes || hlSet) {
      vis.forEach((x) => {
        const on = hlSet?.has(x.o.id);
        if (!this.layers.boxes && !on) return;
        if (hlSet && !on) { ctx.globalAlpha = 0.25; }
        const [x0, y0, x1, y1] = x.o.bbox;
        ctx.lineWidth = on ? lw * 2 : lw; ctx.strokeStyle = x.col.css;
        ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
        ctx.globalAlpha = 1;
      });
    }
    if (this.layers.labels || hlSet) {
      const fs = Math.max(11, Math.round(W / 55));
      ctx.font = `600 ${fs}px Inter, sans-serif`; ctx.textBaseline = "top";
      vis.forEach((x) => {
        if (!this.layers.labels && !hlSet.has(x.o.id)) return;
        const t = `${x.name.es} ${x.o.confidence.toFixed(2)}`;
        const [x0, y0] = x.o.bbox; const tw = ctx.measureText(t).width;
        const ty = Math.max(0, y0 - fs - 4);
        ctx.fillStyle = x.col.css; ctx.fillRect(x0, ty, tw + 8, fs + 4);
        ctx.fillStyle = "#fff"; ctx.fillText(t, x0 + 4, ty + 2);
      });
    }
  }

  setHl(ids) {
    const key = ids ? ids.join() : null;
    if (key === (this.hl ? this.hl.join() : null)) return;
    this.hl = ids;
    $$(".objs li", this.el).forEach((li) => li.classList.toggle("hl", !!ids && ids.includes(li.dataset.id)));
    this.draw();
  }

  hover(e) {
    const r = this.canvas.getBoundingClientRect();
    const W = this.scene.image.width, H = this.scene.image.height;
    const x = Math.floor(((e.clientX - r.left) / r.width) * W), y = Math.floor(((e.clientY - r.top) / r.height) * H);
    let k = this.label[y * W + x];
    if (k < 0) { // sin máscara: la caja más chica que lo contiene
      const hit = this.visible().filter((v) => { const [a, b, c, d] = v.o.bbox; return x >= a && x <= c && y >= b && y <= d; }).sort((a, b) => a.o.area_ratio - b.o.area_ratio)[0];
      k = hit ? this.objs.indexOf(hit) : -1;
    }
    if (k < 0) { this.setHl(null); this.tip.hidden = true; return; }
    const v = this.objs[k];
    this.setHl([v.o.id]);
    this.tip.hidden = false;
    this.tip.style.left = `${e.clientX - r.left}px`; this.tip.style.top = `${e.clientY - r.top}px`;
    this.tip.innerHTML = `<b>${esc(v.name.es)}</b> (${esc(v.name.en)}) · ${v.o.confidence.toFixed(2)}<br>${POS_ES[v.o.position]} · ${SIZE_ES[v.o.size]} · ${(v.o.area_ratio * 100).toFixed(1)}%`;
  }

  renderObjects(vis) {
    $(".n-obj", this.el).textContent = vis.length;
    const ul = $(".objs", this.el);
    const sorted = [...this.objs].sort((a, b) => b.o.confidence - a.o.confidence);
    ul.innerHTML = sorted.map((x) => `
      <li data-id="${x.o.id}" class="${x.o.confidence >= this.th ? "" : "dim"}">
        <span class="sw" style="background:${x.col.css}"></span>
        <span class="nm">${esc(x.name.es)} <small>${esc(x.name.en)} · ${x.o.id}</small></span>
        <span class="cf">${x.o.confidence.toFixed(2)}</span>
        <span class="bar"><i style="width:${(x.o.confidence * 100).toFixed(0)}%"></i></span>
        <span class="meta">${POS_ES[x.o.position]} · ${SIZE_ES[x.o.size]} · ${(x.o.area_ratio * 100).toFixed(1)}% de la imagen</span>
      </li>`).join("") || `<li class="muted">Sin objetos.</li>`;
    $$("li[data-id]", ul).forEach((li) => {
      li.addEventListener("mouseenter", () => this.setHl([li.dataset.id]));
      li.addEventListener("mouseleave", () => this.setHl(null));
    });
  }

  renderRelations(vis) {
    const ok = new Set(vis.map((x) => x.o.id));
    const rels = (this.scene.relations || []).filter((r) => ok.has(r.subject) && ok.has(r.object));
    $(".n-rel", this.el).textContent = rels.length;
    const n = (id) => `${esc(this.byId[id]?.name.es ?? id)} <span class="muted small">${id}</span>`;
    const ul = $(".rels", this.el);
    ul.innerHTML = rels.map((r) => `<li data-a="${r.subject}" data-b="${r.object}">${n(r.subject)} <span class="pred">${esc(PRED_ES[r.predicate] ?? r.predicate)}</span> ${n(r.object)}</li>`).join("") || `<li class="muted">Sin relaciones con este umbral.</li>`;
    $$("li[data-a]", ul).forEach((li) => {
      li.addEventListener("mouseenter", () => this.setHl([li.dataset.a, li.dataset.b]));
      li.addEventListener("mouseleave", () => this.setHl(null));
    });
  }

  renderJSON() {
    const short = { ...this.scene, objects: this.scene.objects.map((o) => ({ ...o, mask: o.mask ? { size: o.mask.size, counts: `[${o.mask.counts.length} valores]` } : undefined })) };
    $(".json", this.el).textContent = JSON.stringify(short, null, 1);
  }

  renderQA() {
    const box = $(".bench", this.el);
    const qs = this.scene.questions || [];
    if (!qs.length) { box.innerHTML = ""; return; }
    const llm = Object.fromEntries((this.scene.questions_llm || []).map((a) => [a.question_id, a]));
    box.innerHTML = `<h3 style="margin-top:4px">Preguntas de ejemplo</h3>` + qs.map((q) => {
      const l = llm[q.question_id];
      return `<div class="qa" data-ev="${esc((q.evidence || []).join(","))}">
        <div class="q">${esc(q.question)}</div>
        <div class="row"><span class="lab">Determinista</span><span>${esc(q.answer)} <span class="nrm">${q.type !== "description" ? "→ " + esc(q.normalized_answer) : ""}</span></span></div>
        ${l ? `<div class="row"><span class="lab">LLM</span><span>${esc(l.answer)}</span></div>
        <details><summary>consulta interpretada por el LLM</summary><pre>${esc(JSON.stringify(l.interpreted_query, null, 1))}</pre></details>` : ""}
      </div>`;
    }).join("");
    $$(".qa", box).forEach((d) => {
      d.addEventListener("mouseenter", () => d.dataset.ev && this.setHl(d.dataset.ev.split(",")));
      d.addEventListener("mouseleave", () => this.setHl(null));
    });
  }

  builderOptions() {
    const present = [...new Set(this.objs.map((x) => x.o.category_id))];
    const all = Object.keys(CATS).length ? Object.keys(CATS).map(Number) : present;
    const opt = (id) => `<option value="${id}">${esc(catName(id, this.scene).es)}${present.includes(id) ? "" : " ·"}</option>`;
    const sorted = all.sort((a, b) => catName(a, this.scene).es.localeCompare(catName(b, this.scene).es, "es"));
    const pres = sorted.filter((i) => present.includes(i)), rest = sorted.filter((i) => !present.includes(i));
    const html = `<optgroup label="En la escena">${pres.map(opt).join("")}</optgroup><optgroup label="Otras categorías">${rest.map(opt).join("")}</optgroup>`;
    ["b-a", "b-b"].forEach((c) => { const s = $("." + c, this.el); const v = s.value; s.innerHTML = html; if (v) s.value = v; });
    this.builderUI();
  }

  builderUI() {
    const op = $(".b-op", this.el).value;
    $(".b-a", this.el).hidden = op === "description";
    $(".b-pred", this.el).hidden = $(".b-b", this.el).hidden = op !== "relation";
  }

  runBuilder() {
    const q = { operation: $(".b-op", this.el).value, category: +$(".b-a", this.el).value, category_b: +$(".b-b", this.el).value, predicate: $(".b-pred", this.el).value };
    const r = executeQuery(q, this.scene, this.th);
    const out = $(".b-out", this.el);
    out.innerHTML = `<div class="qa out"><div class="row"><span class="lab">Respuesta</span><span>${esc(verbalize(q.operation, r.value))}</span></div>
      <div class="row"><span class="lab">Normalizada</span><span class="nrm">${esc(typeof r.value === "string" && r.value.length > 40 ? "texto" : r.value)}</span></div>
      <div class="row"><span class="lab">Evidencia</span><span class="nrm">${esc(r.evidence.join(", ") || "—")}</span></div></div>`;
    this.setHl(r.evidence.length ? r.evidence : null);
  }

  async runFree() {
    const input = $(".free-q", this.el), out = $(".free-out", this.el), btn = $(".free .btn", this.el);
    const question = input.value.trim(); if (!question) return;
    btn.disabled = true;
    out.innerHTML = `<p class="muted small"><span class="spinner"></span>Interpretando con Qwen3 en el Space… (la primera vez puede tardar si estaba dormido)</p>`;
    try {
      const { c } = await space();
      const res = await c.predict("/preguntar", { scene_json: JSON.stringify(slimScene(this.scene)), question, threshold: this.th });
      const a = JSON.parse(res.data[0]);
      out.innerHTML = `<div class="qa out"><div class="q">${esc(question)}</div>
        <div class="row"><span class="lab">Respuesta</span><span>${esc(a.answer)}</span></div>
        <div class="row"><span class="lab">Motor</span><span class="nrm">${esc(typeof a.normalized_answer === "string" && a.normalized_answer.length > 40 ? "texto" : a.normalized_answer)} · ${a.seconds}s</span></div>
        <div class="row"><span class="lab">Interpretó</span><span class="nrm">${esc(a.llm || "LLM")}${/reglas/.test(a.llm || "") ? ` · <a href="${SPACE_URL}" target="_blank" rel="noopener">con LLM en Hugging Face</a>` : ""}</span></div>
        <details><summary>consulta interpretada</summary><pre>${esc(JSON.stringify(a.interpreted_query, null, 1))}</pre></details></div>`;
      this.setHl(a.evidence?.length ? a.evidence : null);
    } catch (e) {
      console.error(e); out.innerHTML = `<div class="out">${spaceError(e)}</div>`;
    } finally { btn.disabled = false; }
  }
}

// ---------------------------------------------------------------- Pestañas
function tabs() {
  const show = (name) => {
    $$(".tabs button").forEach((b) => b.setAttribute("aria-selected", b.dataset.tab === name));
    $$(".tab-panel").forEach((p) => (p.hidden = p.id !== `tab-${name}`));
    history.replaceState(null, "", `#${name}`);
  };
  $$(".tabs button").forEach((b) => b.addEventListener("click", () => show(b.dataset.tab)));
  const h = location.hash.slice(1); if (["galeria", "probar", "como"].includes(h)) show(h);
}

// ---------------------------------------------------------------- Galería
async function gallery() {
  const items = await fetch("data/gallery.json").then((r) => r.json());
  const viewer = new Viewer($("#viewer-galeria"));
  const thumbs = $("#thumbs");
  thumbs.innerHTML = items.map((it) => `<button class="thumb" data-id="${it.id}" title="${it.id}"><img src="data/thumbs/${it.id}.jpg" alt="${it.id}" loading="lazy"><span>${it.n}</span></button>`).join("");
  const open = async (id) => {
    $$(".thumb", thumbs).forEach((t) => t.setAttribute("aria-current", t.dataset.id === id));
    const scene = await fetch(`data/scenes/${id}.json`).then((r) => r.json());
    await viewer.load(scene, `data/img/${id}.jpg`, { threshold: CFG.galleryThreshold ?? 0.45, credit: items.find((i) => i.id === id) });
  };
  $$(".thumb", thumbs).forEach((t) => t.addEventListener("click", () => open(t.dataset.id)));
  if (items.length) open(items[0].id);
}

// ---------------------------------------------------------------- Probar
function probar() {
  const file = $("#file"), drop = $("#drop"), run = $("#run"), status = $("#status"), th = $("#th");
  let chosen = null, viewer = null;
  th.addEventListener("input", () => ($("#th-out").textContent = (+th.value).toFixed(2)));
  const card = $("#picked");
  let previewUrl = null;
  const pick = (f) => {
    if (!f) return;
    if (!f.type.startsWith("image/")) {
      card.hidden = false; card.className = "picked bad";
      card.innerHTML = `<div class="picked-body"><b>Ese archivo no es una imagen</b><span class="muted small">Elegí un JPG o PNG.</span></div>`;
      return;
    }
    chosen = f; run.disabled = false; status.textContent = "";
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(f);
    card.hidden = false; card.className = "picked";
    card.innerHTML = `<img src="${previewUrl}" alt="">
      <div class="picked-body"><b>✓ Imagen cargada</b>
        <span class="small picked-name">${esc(f.name)}</span>
        <span class="muted small"><span class="dims"></span>${(f.size / 1024).toFixed(0)} KB · ahora apretá <b>Analizar</b></span></div>`;
    const im = new Image();
    im.onload = () => { const d = $(".dims", card); if (d) d.textContent = `${im.naturalWidth}×${im.naturalHeight} px · `; };
    im.src = previewUrl;
  };
  file.addEventListener("change", () => pick(file.files[0]));
  ["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => pick(e.dataTransfer.files[0]));
  run.addEventListener("click", async () => {
    if (!chosen) return;
    run.disabled = true;
    const t0 = performance.now();
    const tick = setInterval(() => (status.innerHTML = `<span class="spinner"></span>Procesando en el Space… ${((performance.now() - t0) / 1000).toFixed(0)} s`), 500);
    try {
      const { c, m } = await space();
      const res = await c.predict("/analizar", { image: m.handle_file(chosen), threshold: +th.value });
      const scene = JSON.parse(res.data[0]);
      scene._th0 = +th.value;
      viewer ??= new Viewer($("#viewer-probar"));
      await viewer.load(scene, URL.createObjectURL(chosen), { threshold: +th.value });
      const dev = scene.models?.device === "CPU" ? "CPU (versión tiny)" : "GPU";
      status.innerHTML = `Listo: ${scene.objects.length} objetos · ${scene.timing?.total_s ?? "?"} s en ${dev}` +
        (scene.models?.aviso ? `<br><span class="muted">${esc(scene.models.aviso)} Para la versión con GPU, ` +
          `<a href="${SPACE_URL}" target="_blank" rel="noopener">probalo en Hugging Face</a> con tu cuenta.</span>` : "");
    } catch (e) {
      console.error(e); status.innerHTML = spaceError(e);
    } finally { clearInterval(tick); run.disabled = false; }
  });
}

// ---------------------------------------------------------------- Categorías
function categories() {
  const list = Object.values(CATS).sort((a, b) => a.es.localeCompare(b.es, "es"));
  const html = (q = "") => list
    .filter((c) => !q || (c.es + " " + c.en).toLowerCase().includes(q.toLowerCase()))
    .map((c) => `<span>${esc(c.es)}${c.en !== c.es ? `<small>${esc(c.en)}</small>` : ""}</span>`).join("");
  $("#cats-como").innerHTML = html();
  const dlg = $("#cats-dialog"), filter = $("#cats-filter");
  $$(".show-cats").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault(); filter.value = ""; $("#cats-dlg").innerHTML = html(); dlg.showModal(); filter.focus();
  }));
  filter.addEventListener("input", () => ($("#cats-dlg").innerHTML = html(filter.value)));
  $("#cats-close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
}

// ---------------------------------------------------------------- init
(async () => {
  tabs();
  try { CATS = await fetch("data/categories.json").then((r) => r.json()); } catch { CATS = {}; }
  categories();
  probar();
  gallery().catch((e) => ($("#viewer-galeria").innerHTML = `<p class="err">No se pudo cargar la galería: ${esc(e.message)}</p>`));
})();
