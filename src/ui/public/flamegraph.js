(() => {
  "use strict";

  const MINIMAP_H = 54;
  const RULER_H = 22;
  const HEADER_H = MINIMAP_H + RULER_H;
  const ROW_H = 18;
  const LANE_HEADER_H = 20;
  const LANE_GAP = 6;
  const LABEL_W = 152;
  const MIN_TEXT_W = 38;
  const MIN_SPAN_PX = 0.6;

  function readColors() {
    const cs = getComputedStyle(document.documentElement);
    const get = (k, fallback) => cs.getPropertyValue(k).trim() || fallback;
    return {
      bg: get("--bg-recessed", "#12151b"),
      surface: get("--bg-surface", "#181c23"),
      border: get("--border", "#262b35"),
      borderStrong: get("--border-strong", "#3c4454"),
      ink: get("--ink-primary", "#e8ecf2"),
      inkSec: get("--ink-secondary", "#9aa4b5"),
      inkMuted: get("--ink-muted", "#6c7689"),
      accent: get("--accent", "#5294e2"),
      pass: get("--status-pass", "#4cc07f"),
      warn: get("--status-warn", "#e2a43b"),
      fail: get("--status-fail", "#eb6a5f"),
    };
  }

  /**
   * Binary search: returns first index where spans[i][0] >= targetMs (or spans[i][1] > targetMs
   * when used with a small lookback).
   */
  function lowerBoundStart(spans, targetMs) {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid][0] < targetMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  class RbxFlameGraph {
    constructor(canvas, detailEl, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d", { alpha: false });
      this.detailEl = detailEl;
      this.getKnowledge = opts.getKnowledge || (() => null);

      this.data = null;
      this.search = "";
      this.viewStart = 0;
      this.viewEnd = 100;
      this.scrollY = 0;
      this.maxScrollY = 0;
      this.hovered = null;
      this.selected = null;
      this.mouseX = -1;
      this.mouseY = -1;
      this.dragging = false;
      this.dragStartX = 0;
      this.dragStartY = 0;
      this.dragViewStart = 0;
      this.dragViewEnd = 0;
      this.dragScrollY = 0;
      this.rafPending = false;
      this.charW = 6.5;
      this.colors = readColors();
      this.laneLayouts = [];

      this.bindEvents();
      this.resize();
    }

    setData(data) {
      this.data = data;
      this.hovered = null;
      this.selected = null;
      this.scrollY = 0;
      if (!data || !data.frames.length) {
        this.viewStart = 0;
        this.viewEnd = 100;
        this.laneLayouts = [];
        this.scheduleDraw();
        return;
      }
      this.colors = readColors();
      this.computeLaneLayouts();
      this.jumpToFrame(data.peakFrameIndex ?? 0);
    }

    refreshTheme() {
      this.colors = readColors();
      this.scheduleDraw();
    }

    setSearch(query) {
      this.search = (query || "").trim().toLowerCase();
      this.scheduleDraw();
    }

    resetZoom() {
      if (!this.data) return;
      this.viewStart = this.data.totalStartMs;
      this.viewEnd = Math.max(this.viewStart + 1, this.data.totalEndMs);
      this.scheduleDraw();
    }

    jumpToPeak() {
      if (!this.data) return;
      this.jumpToFrame(this.data.peakFrameIndex ?? 0);
    }

    jumpToFrame(index) {
      if (!this.data || !this.data.frames.length) return;
      const frame = this.data.frames[Math.max(0, Math.min(this.data.frames.length - 1, index))];
      const pad = Math.max(1.5, frame.totalMs * 0.12);
      this.viewStart = Math.max(this.data.totalStartMs, frame.startMs - pad);
      this.viewEnd = Math.min(this.data.totalEndMs, frame.endMs + pad);
      if (this.viewEnd <= this.viewStart) this.viewEnd = this.viewStart + 1;
      this.scheduleDraw();
    }

    computeLaneLayouts() {
      const threads = this.data?.threads || [];
      let y = 0;
      this.laneLayouts = threads.map((t) => {
        const cappedDepth = Math.min(18, Math.max(0, t.maxDepth));
        const h = LANE_HEADER_H + (cappedDepth + 1) * ROW_H + 6;
        const layout = { thread: t, top: y, height: h, bodyTop: y + LANE_HEADER_H };
        y += h + LANE_GAP;
        return layout;
      });
      this.totalContentH = y;
      this.updateMaxScroll();
    }

    updateMaxScroll() {
      const viewH = Math.max(0, this.cssH - HEADER_H);
      this.maxScrollY = Math.max(0, (this.totalContentH || 0) - viewH + 20);
      if (this.scrollY > this.maxScrollY) this.scrollY = this.maxScrollY;
      if (this.scrollY < 0) this.scrollY = 0;
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      const w = Math.max(200, Math.round(rect.width || 800));
      const h = Math.max(260, Math.round(rect.height || 520));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      this.cssW = w;
      this.cssH = h;
      this.dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.ctx.font = '11px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
      this.charW = Math.max(5.5, this.ctx.measureText("M").width);
      this.updateMaxScroll();
      this.scheduleDraw();
    }

    // Pure dirty-flag scheduling: ZERO idle requestAnimationFrame loop!
    scheduleDraw() {
      if (this.rafPending) return;
      this.rafPending = true;
      requestAnimationFrame(() => {
        this.rafPending = false;
        this.draw();
      });
    }

    bindEvents() {
      const c = this.canvas;
      c.addEventListener("mousedown", (e) => {
        if (!this.data) return;
        const rect = c.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;

        // Click on top minimap jumps straight to that frame
        if (y < MINIMAP_H && x >= LABEL_W) {
          const frac = (x - LABEL_W) / Math.max(1, this.cssW - LABEL_W);
          const targetMs =
            this.data.totalStartMs + frac * (this.data.totalEndMs - this.data.totalStartMs);
          const hit = this.data.frames.find((f) => targetMs >= f.startMs && targetMs <= f.endMs);
          if (hit) this.jumpToFrame(hit.index);
          return;
        }

        this.dragging = true;
        this.dragStartX = x;
        this.dragStartY = y;
        this.dragViewStart = this.viewStart;
        this.dragViewEnd = this.viewEnd;
        this.dragScrollY = this.scrollY;
        c.style.cursor = "grabbing";
      });

      window.addEventListener("mouseup", () => {
        if (!this.dragging) return;
        this.dragging = false;
        c.style.cursor = "crosshair";
      });

      c.addEventListener("mousemove", (e) => {
        const rect = c.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        this.mouseX = x;
        this.mouseY = y;

        if (!this.data) return;

        if (this.dragging) {
          const plotW = Math.max(1, this.cssW - LABEL_W);
          const span = this.dragViewEnd - this.dragViewStart;
          const dx = x - this.dragStartX;
          const dy = y - this.dragStartY;
          const dt = -(dx / plotW) * span;
          let ns = this.dragViewStart + dt;
          let ne = this.dragViewEnd + dt;
          const minS = this.data.totalStartMs;
          const maxE = Math.max(minS + 1, this.data.totalEndMs);
          if (ns < minS) {
            ne += minS - ns;
            ns = minS;
          }
          if (ne > maxE) {
            ns -= ne - maxE;
            ne = maxE;
          }
          this.viewStart = Math.max(minS, ns);
          this.viewEnd = Math.min(maxE, ne);
          this.scrollY = Math.max(0, Math.min(this.maxScrollY, this.dragScrollY - dy));
          this.scheduleDraw();
          return;
        }

        const hit = this.hitTest(x, y);
        const prev = this.hovered;
        const changed =
          (hit?.span !== prev?.span) || (hit?.thread !== prev?.thread);
        this.hovered = hit;
        if (changed) this.scheduleDraw();
      });

      c.addEventListener("mouseleave", () => {
        this.mouseX = -1;
        this.mouseY = -1;
        if (this.hovered) {
          this.hovered = null;
          this.scheduleDraw();
        }
      });

      c.addEventListener("click", (e) => {
        if (!this.data) return;
        const rect = c.getBoundingClientRect();
        const hit = this.hitTest(e.clientX - rect.left, e.clientY - rect.top);
        if (hit) {
          this.selected = hit;
          this.renderDetail(hit);
          this.scheduleDraw();
        }
      });

      c.addEventListener(
        "wheel",
        (e) => {
          if (!this.data) return;
          e.preventDefault();
          const rect = c.getBoundingClientRect();
          const x = e.clientX - rect.left;

          // Horizontal pan if shift held or horizontal trackpad scroll
          if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
            const plotW = Math.max(1, this.cssW - LABEL_W);
            const span = this.viewEnd - this.viewStart;
            const shift = ((e.deltaX || e.deltaY) / plotW) * span;
            this.viewStart = Math.max(this.data.totalStartMs, this.viewStart + shift);
            this.viewEnd = Math.min(this.data.totalEndMs, this.viewStart + span);
            this.scheduleDraw();
            return;
          }

          // Cursor-centered zoom
          const plotW = Math.max(1, this.cssW - LABEL_W);
          const frac = Math.max(0, Math.min(1, (x - LABEL_W) / plotW));
          const anchor = this.viewStart + frac * (this.viewEnd - this.viewStart);
          const factor = e.deltaY > 0 ? 1.22 : 1 / 1.22;
          const totalSpan = Math.max(1, this.data.totalEndMs - this.data.totalStartMs);
          const newSpan = Math.max(0.25, Math.min(totalSpan, (this.viewEnd - this.viewStart) * factor));
          let ns = anchor - frac * newSpan;
          let ne = ns + newSpan;
          if (ns < this.data.totalStartMs) {
            ns = this.data.totalStartMs;
            ne = Math.min(this.data.totalEndMs, ns + newSpan);
          }
          if (ne > this.data.totalEndMs) {
            ne = this.data.totalEndMs;
            ns = Math.max(this.data.totalStartMs, ne - newSpan);
          }
          this.viewStart = ns;
          this.viewEnd = ne;
          this.scheduleDraw();
        },
        { passive: false },
      );

      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.canvas);
    }

    hitTest(x, y) {
      if (!this.data || y < HEADER_H || x < LABEL_W) return null;
      const plotW = Math.max(1, this.cssW - LABEL_W);
      const spanMs = Math.max(0.001, this.viewEnd - this.viewStart);
      const timeAtX = this.viewStart + ((x - LABEL_W) / plotW) * spanMs;
      const contentY = y - HEADER_H + this.scrollY;

      for (const layout of this.laneLayouts) {
        if (contentY < layout.bodyTop || contentY > layout.top + layout.height) continue;
        const depth = Math.floor((contentY - layout.bodyTop) / ROW_H);
        const spans = layout.thread.spans;
        // Scan backwards from first span starting after timeAtX (bounded window for speed)
        const startIdx = Math.max(0, lowerBoundStart(spans, timeAtX) - 1);
        for (let i = startIdx; i >= 0 && i >= startIdx - 400; i -= 1) {
          const sp = spans[i];
          if (sp[2] !== depth) continue;
          if (timeAtX >= sp[0] && timeAtX <= sp[1]) {
            return { thread: layout.thread, span: sp };
          }
        }
        return null;
      }
      return null;
    }

    renderDetail(hit) {
      if (!this.detailEl || !hit || !this.data) return;
      const [s, e, depth, timerIdx, labelIdx] = hit.span;
      const timer = this.data.timers[timerIdx] || { name: "unknown", groupName: "" };
      const label = labelIdx >= 0 ? this.data.labels[labelIdx] : null;
      const dur = Math.max(0, e - s);
      const kb = this.getKnowledge(timer.name);
      this.detailEl.classList.remove("hidden");
      this.detailEl.innerHTML = `
        <div class="fg-detail-head">
          <strong>${escapeHtmlSimple(timer.name)}</strong>
          ${label ? `<span class="pill">${escapeHtmlSimple(label)}</span>` : ""}
          <span class="mono">${dur.toFixed(3)} ms</span>
          <span class="muted small">${escapeHtmlSimple(hit.thread.name)} · depth ${depth} · ${escapeHtmlSimple(timer.groupName || "Engine")}</span>
        </div>
        ${
          kb
            ? `<div class="muted small">${escapeHtmlSimple(kb.summary)}</div>
               <div class="small"><strong>Check first:</strong> ${escapeHtmlSimple(kb.checkFirst)}
               ${kb.docsUrl ? `<a href="${escapeHtmlSimple(kb.docsUrl)}" target="_blank" rel="noopener" style="margin-left:8px;color:var(--accent);">Roblox Docs ↗</a>` : ""}</div>`
            : ""
        }
      `;
    }

    draw() {
      const ctx = this.ctx;
      const w = this.cssW;
      const h = this.cssH;
      const col = this.colors;

      ctx.fillStyle = col.bg;
      ctx.fillRect(0, 0, w, h);

      if (!this.data || !this.data.frames.length) {
        ctx.fillStyle = col.inkMuted;
        ctx.font = '12px Inter, sans-serif';
        ctx.textAlign = "center";
        ctx.fillText("Select a hitch capture to render the native timeline.", w / 2, h / 2);
        ctx.textAlign = "left";
        return;
      }

      const plotW = Math.max(1, w - LABEL_W);
      const spanMs = Math.max(0.001, this.viewEnd - this.viewStart);
      const pxPerMs = plotW / spanMs;

      // 1. Frame History Minimap
      ctx.fillStyle = col.surface;
      ctx.fillRect(0, 0, w, MINIMAP_H);
      ctx.fillStyle = col.inkSec;
      ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillText("FRAMES (click)", 10, 20);
      ctx.fillStyle = col.inkMuted;
      ctx.fillText(`${this.data.frames.length} · peak #${this.data.peakFrameIndex}`, 10, 36);

      const totalMs = Math.max(1, this.data.totalEndMs - this.data.totalStartMs);
      const maxFrameMs = Math.max(33.3, ...this.data.frames.map((f) => f.totalMs));
      for (const f of this.data.frames) {
        const fx = LABEL_W + ((f.startMs - this.data.totalStartMs) / totalMs) * plotW;
        const fw = Math.max(1.5, ((f.endMs - f.startMs) / totalMs) * plotW - 1);
        const fh = Math.max(3, (f.totalMs / maxFrameMs) * (MINIMAP_H - 12));
        ctx.fillStyle =
          f.totalMs > 33.3 ? col.fail : f.totalMs > 16.7 ? col.warn : col.pass;
        ctx.fillRect(fx, MINIMAP_H - 4 - fh, fw, fh);
        if (f.index === this.data.peakFrameIndex) {
          ctx.strokeStyle = col.ink;
          ctx.lineWidth = 1;
          ctx.strokeRect(fx, MINIMAP_H - 4 - fh, fw, fh);
        }
      }

      // Minimap viewport brush
      const vx1 = LABEL_W + ((this.viewStart - this.data.totalStartMs) / totalMs) * plotW;
      const vx2 = LABEL_W + ((this.viewEnd - this.data.totalStartMs) / totalMs) * plotW;
      ctx.fillStyle = "rgba(82, 148, 226, 0.16)";
      ctx.fillRect(vx1, 0, Math.max(2, vx2 - vx1), MINIMAP_H);
      ctx.strokeStyle = col.accent;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(vx1, 0.5, Math.max(2, vx2 - vx1), MINIMAP_H - 1);

      // 2. Time Ruler
      ctx.fillStyle = col.bg;
      ctx.fillRect(0, MINIMAP_H, w, RULER_H);
      ctx.strokeStyle = col.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, HEADER_H - 0.5);
      ctx.lineTo(w, HEADER_H - 0.5);
      ctx.stroke();

      const targetTicks = 8;
      const rawStep = spanMs / targetTicks;
      const mag = Math.pow(10, Math.floor(Math.log10(Math.max(0.01, rawStep))));
      const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= rawStep) || rawStep;
      const firstTick = Math.ceil(this.viewStart / step) * step;
      ctx.fillStyle = col.inkMuted;
      ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
      for (let t = firstTick; t <= this.viewEnd; t += step) {
        const tx = LABEL_W + (t - this.viewStart) * pxPerMs;
        ctx.fillStyle = col.border;
        ctx.fillRect(tx, MINIMAP_H + 14, 1, 8);
        ctx.fillStyle = col.inkMuted;
        ctx.fillText(`${t.toFixed(step < 1 ? 2 : 1)} ms`, tx + 3, MINIMAP_H + 13);
      }

      // 3. Thread Lanes & Spans (clipped below header)
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, HEADER_H, w, h - HEADER_H);
      ctx.clip();

      const timers = this.data.timers;
      const q = this.search;

      for (const layout of this.laneLayouts) {
        const laneTop = HEADER_H + layout.top - this.scrollY;
        const laneBot = laneTop + layout.height;
        if (laneBot < HEADER_H || laneTop > h) continue;

        // Lane background + header strip
        ctx.fillStyle = col.surface;
        ctx.fillRect(LABEL_W, laneTop, plotW, layout.height);
        ctx.fillStyle = col.bg;
        ctx.fillRect(0, laneTop, LABEL_W, layout.height);
        ctx.strokeStyle = col.border;
        ctx.strokeRect(0.5, laneTop + 0.5, w - 1, LANE_HEADER_H);

        ctx.fillStyle = layout.thread.isGpu ? col.accent : col.ink;
        ctx.font = '600 11px "JetBrains Mono", ui-monospace, monospace';
        const shortName =
          layout.thread.name.length > 20
            ? layout.thread.name.slice(0, 19) + "…"
            : layout.thread.name;
        ctx.fillText(shortName, 8, laneTop + 14);

        // Draw visible spans using bounds skip
        const spans = layout.thread.spans;
        const bodyY = HEADER_H + layout.bodyTop - this.scrollY;
        ctx.font = '11px "JetBrains Mono", ui-monospace, monospace';

        // Start slightly before viewStart to catch wide parent spans that began earlier
        const firstIdx = Math.max(0, lowerBoundStart(spans, this.viewStart - Math.min(200, spanMs * 2)));
        for (let i = firstIdx; i < spans.length; i += 1) {
          const sp = spans[i];
          if (sp[0] > this.viewEnd) break;
          if (sp[1] < this.viewStart) continue;
          const depth = sp[2];
          if (depth > 18) continue;

          const x1 = LABEL_W + Math.max(0, (sp[0] - this.viewStart) * pxPerMs);
          const x2 = LABEL_W + Math.min(plotW, (sp[1] - this.viewStart) * pxPerMs);
          const bw = x2 - x1;
          if (bw < MIN_SPAN_PX) continue;

          const timer = timers[sp[3]] || { name: "", color: "#5f7490" };
          const dimmed = q && !timer.name.toLowerCase().includes(q);
          ctx.globalAlpha = dimmed ? 0.2 : 1;
          ctx.fillStyle = timer.color;
          const ry = bodyY + depth * ROW_H;
          ctx.fillRect(x1, ry + 1, Math.max(1, bw - 0.5), ROW_H - 2);

          if (this.selected?.span === sp || this.hovered?.span === sp) {
            ctx.globalAlpha = 1;
            ctx.strokeStyle = col.ink;
            ctx.lineWidth = 1.5;
            ctx.strokeRect(x1 + 0.5, ry + 1.5, Math.max(1, bw - 1), ROW_H - 3);
          }

          if (bw >= MIN_TEXT_W && !dimmed) {
            const maxChars = Math.floor((bw - 8) / this.charW);
            if (maxChars >= 3) {
              const name = timer.name;
              const text = name.length > maxChars ? name.slice(0, maxChars - 1) + "…" : name;
              ctx.fillStyle = "#ffffff";
              ctx.fillText(text, x1 + 4, ry + 13);
            }
          }
        }
        ctx.globalAlpha = 1;
      }

      // Frame separator lines inside timeline
      ctx.strokeStyle = col.borderStrong;
      ctx.lineWidth = 1;
      for (const f of this.data.frames) {
        if (f.startMs < this.viewStart || f.startMs > this.viewEnd) continue;
        const fx = LABEL_W + (f.startMs - this.viewStart) * pxPerMs;
        ctx.beginPath();
        ctx.moveTo(fx, HEADER_H);
        ctx.lineTo(fx, h);
        ctx.stroke();
      }
      ctx.restore();

      // 4. Lightweight floating hover tooltip
      if (this.hovered && this.mouseX >= 0 && this.mouseY >= 0 && !this.dragging) {
        const [s, e, , timerIdx] = this.hovered.span;
        const timer = timers[timerIdx] || { name: "unknown" };
        const txt = `${timer.name}  (${(e - s).toFixed(2)} ms)`;
        ctx.font = '11px "JetBrains Mono", ui-monospace, monospace';
        const tw = txt.length * this.charW + 16;
        const th = 24;
        let tx = this.mouseX + 12;
        let ty = this.mouseY - 30;
        if (tx + tw > w - 6) tx = this.mouseX - tw - 12;
        if (ty < 6) ty = this.mouseY + 14;
        ctx.fillStyle = col.surface;
        ctx.fillRect(tx, ty, tw, th);
        ctx.strokeStyle = col.borderStrong;
        ctx.strokeRect(tx + 0.5, ty + 0.5, tw - 1, th - 1);
        ctx.fillStyle = col.ink;
        ctx.fillText(txt, tx + 8, ty + 15);
      }
    }
  }

  function escapeHtmlSimple(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  window.RbxFlameGraph = RbxFlameGraph;
})();
