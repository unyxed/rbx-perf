(() => {
  "use strict";

  const state = {
    theme: "dark",
    view: "live",
    sessions: [],
    currentSessionData: null,
    listMode: "clusters",
    selectedKey: null,
    watching: false,
    framePoints: [],
    tempPoints: [],
    hitchesCaptured: 0,
    suppressed: 0,
  };

  const $ = (id) => document.getElementById(id);

  function initTheme() {
    const saved = localStorage.getItem("rbx-perf-theme");
    if (saved === "light" || saved === "dark") {
      state.theme = saved;
    } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
      state.theme = "light";
    }
    applyTheme();
  }

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    $("btn-theme").textContent = state.theme === "dark" ? "Light" : "Dark";
    localStorage.setItem("rbx-perf-theme", state.theme);
  }

  function setView(view) {
    state.view = view;
    document.querySelectorAll(".tab").forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    document.querySelectorAll(".view").forEach((sec) => {
      sec.classList.toggle("active", sec.id === `view-${view}`);
    });
  }

  function appendLog(text, level = "info") {
    const log = $("event-log");
    const empty = log.querySelector(".empty-state");
    if (empty) empty.remove();
    const row = document.createElement("div");
    row.className = "log-row";
    const time = new Date().toLocaleTimeString();
    const color =
      level === "fail"
        ? "var(--status-fail)"
        : level === "warn"
          ? "var(--status-warn)"
          : level === "pass"
            ? "var(--status-pass)"
            : "var(--ink-muted)";
    row.innerHTML = `<span style="color:${color}">[${time}]</span><span>${escapeHtml(text)}</span>`;
    log.prepend(row);
    while (log.children.length > 80) log.lastChild.remove();
  }

  function escapeHtml(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function drawSparkline(svgId, values, opts) {
    const svg = $(svgId);
    const w = 600;
    const h = 160;
    const pad = 12;
    const maxVal = opts.max ?? Math.max(opts.minTop || 10, ...values, 1);
    const minVal = opts.min ?? 0;
    const span = Math.max(1, maxVal - minVal);
    const toY = (v) => h - pad - ((Math.min(maxVal, Math.max(minVal, v)) - minVal) / span) * (h - pad * 2);

    const guides = (opts.guides || [])
      .filter((g) => g >= minVal && g <= maxVal)
      .map((g) => {
        const y = toY(g).toFixed(1);
        return `<line x1="0" y1="${y}" x2="${w}" y2="${y}" stroke="var(--border-strong)" stroke-dasharray="4 4" stroke-width="1"/>`;
      })
      .join("");

    let polyline = "";
    if (values.length >= 2) {
      const step = w / Math.max(1, values.length - 1);
      const pts = values.map((v, i) => `${(i * step).toFixed(1)},${toY(v).toFixed(1)}`).join(" ");
      polyline = `<polyline fill="none" stroke="${opts.color}" stroke-width="2" points="${pts}"/>`;
    }
    svg.innerHTML = guides + polyline;
  }

  async function refreshDoctor() {
    try {
      const res = await fetch("/api/doctor");
      const report = await res.json();
      const dot = $("header-dot");
      dot.className = "brand-dot " + (report.exitCode === 0 ? "ready" : report.exitCode === 2 ? "warn" : "fail");

      const pills = $("doctor-pills");
      pills.innerHTML = report.checks
        .filter((c) => ["adb.device", "device.info", "device.roblox", "device.battery_temp", "microprofiler.reachable", "parser.available"].includes(c.id))
        .map((c) => `<span class="pill ${c.status}" title="${escapeHtml(c.hint || c.detail || "")}">${escapeHtml(c.id)}: ${escapeHtml(c.summary)}</span>`)
        .join("");
    } catch (err) {
      $("doctor-pills").innerHTML = `<span class="pill fail">doctor error: ${escapeHtml(err.message)}</span>`;
    }
  }

  async function refreshSessions() {
    const res = await fetch("/api/sessions");
    const data = await res.json();
    state.sessions = data.sessions || [];

    const optionsHtml = state.sessions.length
      ? state.sessions
          .map((s) => `<option value="${escapeHtml(s.sessionId)}">${escapeHtml(s.sessionId)} (${escapeHtml(s.deviceModel || "unknown")})</option>`)
          .join("")
      : `<option value="">No sessions yet</option>`;

    const prevSession = $("session-select").value;
    $("session-select").innerHTML = optionsHtml;
    $("diff-baseline").innerHTML = optionsHtml;
    $("diff-candidate").innerHTML = optionsHtml;

    if (prevSession && state.sessions.some((s) => s.sessionId === prevSession)) {
      $("session-select").value = prevSession;
    }
    if (state.sessions.length >= 2) {
      $("diff-baseline").value = state.sessions[1].sessionId;
      $("diff-candidate").value = state.sessions[0].sessionId;
    }

    if ($("session-select").value) {
      await loadSession($("session-select").value);
    }
  }

  async function loadSession(sessionId) {
    if (!sessionId) return;
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`);
    if (!res.ok) return;
    state.currentSessionData = await res.json();
    renderHitchList();
  }

  function renderHitchList() {
    const data = state.currentSessionData;
    const list = $("hitch-list");
    if (!data || !data.hitches) {
      list.innerHTML = `<div class="empty-state">No hitches recorded.</div>`;
      $("list-pane-count").textContent = "0 items";
      return;
    }

    const clusters = data.hitches.clusters || [];
    const hitches = data.hitches.hitches || [];

    if (state.listMode === "clusters") {
      $("list-pane-title").textContent = "Hitch Clusters";
      $("list-pane-count").textContent = `${clusters.length} clusters`;
      if (!clusters.length && hitches.length) {
        state.listMode = "timeline";
        updateModeButtons();
        return renderHitchList();
      }
      if (!clusters.length) {
        list.innerHTML = `<div class="empty-state">No clusters yet.</div>`;
        return;
      }
      list.innerHTML = clusters
        .map(
          (c) => `
          <button class="list-item ${state.selectedKey === c.signature ? "selected" : ""}" data-kind="cluster" data-key="${escapeHtml(c.signature)}">
            <div class="item-title">${escapeHtml(c.signature)}</div>
            <div class="item-meta">${c.count}x · avg ${c.avgMs} ms · max ${c.maxMs} ms · severity ${c.severityScore}</div>
          </button>`,
        )
        .join("");
    } else {
      $("list-pane-title").textContent = "Capture Timeline";
      $("list-pane-count").textContent = `${hitches.length} captures`;
      if (!hitches.length) {
        list.innerHTML = `<div class="empty-state">No captures yet.</div>`;
        return;
      }
      list.innerHTML = hitches
        .map(
          (h) => `
          <button class="list-item ${state.selectedKey === h.hitchId ? "selected" : ""}" data-kind="hitch" data-key="${escapeHtml(h.hitchId)}">
            <div class="item-title">${escapeHtml(h.hitchId)} · ${escapeHtml(h.signature || "unparsed")}</div>
            <div class="item-meta">${h.trigger} · peak ${h.peakFrame?.totalMs ?? h.triggerFrameMs ?? "—"} ms · gpu ${h.peakFrame?.gpuMs ?? "—"} ms</div>
          </button>`,
        )
        .join("");
    }

    list.querySelectorAll(".list-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedKey = btn.dataset.key;
        renderHitchList();
        if (btn.dataset.kind === "cluster") {
          const cluster = clusters.find((c) => c.signature === btn.dataset.key);
          const firstHitch = hitches.find((h) => cluster?.sampleHitchIds?.includes(h.hitchId));
          if (firstHitch) renderInspector(data.meta.sessionId, firstHitch);
        } else {
          const hitch = hitches.find((h) => h.hitchId === btn.dataset.key);
          if (hitch) renderInspector(data.meta.sessionId, hitch);
        }
      });
    });
  }

  function renderInspector(sessionId, hitch) {
    $("inspector-title").textContent = `${hitch.hitchId} — ${hitch.signature || "unparsed"}`;
    const peak = hitch.peakFrame;
    const rows = (peak?.topScopes || [])
      .map(
        (s) => `
        <tr>
          <td class="mono">${escapeHtml(s.name)}</td>
          <td class="mono">${s.inclusiveMs.toFixed(2)} ms</td>
          <td class="mono">${s.selfMs !== null ? s.selfMs.toFixed(2) + " ms" : "—"}</td>
        </tr>`,
      )
      .join("");

    $("inspector-meta").innerHTML = `
      <div class="status-pills">
        <span class="pill">Total: ${peak?.totalMs ?? "—"} ms</span>
        <span class="pill">GPU: ${peak?.gpuMs ?? "—"} ms</span>
        <span class="pill">waitOnGpu: ${peak?.cpuWaitsForGpuMs ?? "—"} ms</span>
        <span class="pill">Parser: ${escapeHtml(hitch.parserUsed)}</span>
      </div>
      ${
        rows
          ? `<table class="data-table"><thead><tr><th>Top Scope</th><th>Inclusive</th><th>Self</th></tr></thead><tbody>${rows}</tbody></table>`
          : `<div class="muted">No decoded CPU scopes for this capture.</div>`
      }
    `;

    // Video clip
    const clipWrap = $("inspector-clip-wrap");
    if (hitch.clipPath) {
      $("inspector-video").src = `/api/sessions/${encodeURIComponent(sessionId)}/clip/${encodeURIComponent(hitch.hitchId)}`;
      clipWrap.classList.remove("hidden");
    } else {
      clipWrap.classList.add("hidden");
      $("inspector-video").removeAttribute("src");
    }

    // Embedded official LibMP 1.1 interactive flame-graph viewer
    const viewerUrl = `/api/sessions/${encodeURIComponent(sessionId)}/capture/${encodeURIComponent(hitch.hitchId)}/viewer`;
    $("inspector-iframe").src = viewerUrl;
    $("inspector-viewer-wrap").classList.remove("hidden");
    const link = $("viewer-open-link");
    link.href = viewerUrl;
    link.classList.remove("hidden");
  }

  function updateModeButtons() {
    $("btn-mode-clusters").classList.toggle("active-mode", state.listMode === "clusters");
    $("btn-mode-timeline").classList.toggle("active-mode", state.listMode === "timeline");
  }

  async function runDiff() {
    const baseline = $("diff-baseline").value;
    const candidate = $("diff-candidate").value;
    if (!baseline || !candidate) return;
    const res = await fetch(
      `/api/diff?baseline=${encodeURIComponent(baseline)}&candidate=${encodeURIComponent(candidate)}`,
    );
    const diff = await res.json();
    if (!res.ok) {
      $("diff-result").innerHTML = `<div class="empty-state">${escapeHtml(diff.error || "Diff failed")}</div>`;
      return;
    }

    const fmtDelta = (v, unit = "") => (v === null ? "—" : `${v > 0 ? "+" : ""}${v}${unit}`);
    const clusterRows = (diff.clusterChanges || [])
      .map(
        (c) => `
        <tr>
          <td class="mono">${escapeHtml(c.signature)}</td>
          <td class="mono">${c.baselineCount}</td>
          <td class="mono">${c.candidateCount}</td>
          <td class="mono">${fmtDelta(c.deltaCount)}</td>
        </tr>`,
      )
      .join("");

    $("diff-result").innerHTML = `
      <div class="verdict-banner ${escapeHtml(diff.verdict)}">
        <span>VERDICT: ${escapeHtml(diff.verdict)}</span>
        <span>${escapeHtml(diff.baselineId)} → ${escapeHtml(diff.candidateId)}</span>
      </div>
      <ul>${(diff.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
      <table class="data-table">
        <thead><tr><th>Metric</th><th>Delta</th></tr></thead>
        <tbody>
          <tr><td>Average FPS</td><td class="mono">${fmtDelta(diff.deltas.fpsAvg)}</td></tr>
          <tr><td>1% Low FPS</td><td class="mono">${fmtDelta(diff.deltas.fpsLow1Pct)}</td></tr>
          <tr><td>Average Frame ms</td><td class="mono">${fmtDelta(diff.deltas.frameMsAvg, " ms")}</td></tr>
          <tr><td>Average GPU ms</td><td class="mono">${fmtDelta(diff.deltas.gpuMsAvg, " ms")}</td></tr>
          <tr><td>Jank Count</td><td class="mono">${fmtDelta(diff.deltas.jankCount)}</td></tr>
          <tr><td>Hitches Captured</td><td class="mono">${fmtDelta(diff.deltas.hitchCount)}</td></tr>
          <tr><td>End Battery Temp Diff</td><td class="mono">${fmtDelta(diff.deltas.endTempDiffC, "°C")}</td></tr>
        </tbody>
      </table>
      ${
        clusterRows
          ? `<h3 class="section-title" style="margin:14px 0 6px;">Cluster Changes</h3>
             <table class="data-table"><thead><tr><th>Signature</th><th>Baseline</th><th>Candidate</th><th>Delta</th></tr></thead><tbody>${clusterRows}</tbody></table>`
          : ""
      }
    `;
  }

  function connectWatchEvents() {
    const es = new EventSource("/api/watch/events");
    es.onmessage = (msg) => {
      const ev = JSON.parse(msg.data);
      if (ev.type === "started") {
        state.watching = true;
        state.framePoints = [];
        state.tempPoints = [];
        state.hitchesCaptured = 0;
        state.suppressed = 0;
        $("btn-watch-toggle").textContent = "Stop Watch";
        $("watch-state-label").textContent = `Watching ${ev.sessionId}`;
        appendLog(`Watch started: ${ev.sessionId} (video=${ev.videoEnabled ? "on" : "off"})`, "pass");
      } else if (ev.type === "frame") {
        const s = ev.sample;
        $("kpi-fps").textContent = s.fps !== null ? s.fps.toFixed(1) : "—";
        $("kpi-framems").textContent = s.frameMsMax !== null ? `${s.frameMsMax.toFixed(1)} ms` : "—";
        state.framePoints.push(s.frameMsMax || s.frameMsAvg || 0);
        if (state.framePoints.length > 60) state.framePoints.shift();
        drawSparkline("chart-framems", state.framePoints, {
          min: 0,
          minTop: 60,
          guides: [16.7, 33.3],
          color: "var(--accent)",
        });
      } else if (ev.type === "thermal") {
        const s = ev.sample;
        if (s.batteryTempC !== null) {
          $("kpi-temp").textContent = `${s.batteryTempC.toFixed(1)}°C`;
          state.tempPoints.push(s.batteryTempC);
          if (state.tempPoints.length > 60) state.tempPoints.shift();
          drawSparkline("chart-temp", state.tempPoints, {
            min: 20,
            minTop: 48,
            guides: [38, 42],
            color: s.batteryTempC >= 38 ? "var(--status-warn)" : "var(--status-pass)",
          });
        }
      } else if (ev.type === "hitch_captured") {
        state.hitchesCaptured += 1;
        $("kpi-hitches").textContent = String(state.hitchesCaptured);
        appendLog(`Captured ${ev.hitch.hitchId}: ${ev.hitch.signature || "unknown"} (${ev.reason})`, "fail");
      } else if (ev.type === "hitch_suppressed") {
        state.suppressed = ev.count;
        $("kpi-suppressed").textContent = `${ev.count} suppressed`;
        appendLog(`Suppressed hitch during cooldown: ${ev.reason}`, "warn");
      } else if (ev.type === "capture_error") {
        appendLog(`Capture error: ${ev.message}`, "fail");
      } else if (ev.type === "stopped") {
        state.watching = false;
        $("btn-watch-toggle").textContent = "Start Watch";
        $("watch-state-label").textContent = "Idle";
        appendLog(`Watch finished: ${ev.summary.sessionId}`, "pass");
        void refreshSessions();
      }
    };
  }

  // Event bindings
  initTheme();
  $("btn-theme").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    applyTheme();
  });
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });
  $("btn-refresh").addEventListener("click", () => {
    void refreshDoctor();
    void refreshSessions();
  });
  $("session-select").addEventListener("change", (e) => {
    state.selectedKey = null;
    void loadSession(e.target.value);
  });
  $("btn-mode-clusters").addEventListener("click", () => {
    state.listMode = "clusters";
    updateModeButtons();
    renderHitchList();
  });
  $("btn-mode-timeline").addEventListener("click", () => {
    state.listMode = "timeline";
    updateModeButtons();
    renderHitchList();
  });
  $("btn-reparse").addEventListener("click", async () => {
    const id = $("session-select").value;
    if (!id) return;
    appendLog(`Re-parsing ${id} with LibMP…`);
    await fetch(`/api/sessions/${encodeURIComponent(id)}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reparse: true }),
    });
    await loadSession(id);
    appendLog(`Re-parsed ${id} successfully.`, "pass");
  });
  $("btn-run-diff").addEventListener("click", () => void runDiff());
  $("btn-capture").addEventListener("click", async () => {
    appendLog("Requesting MicroProfiler capture…");
    const res = await fetch("/api/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ frames: 60 }),
    });
    const out = await res.json();
    if (!res.ok) {
      appendLog(`Capture failed: ${out.error}`, "fail");
      return;
    }
    appendLog(out.queuedInWatch ? `Bookmark queued in ${out.queuedInWatch}` : `Captured ${out.hitchId} -> ${out.sessionId}`, "pass");
    if (!out.queuedInWatch) await refreshSessions();
  });
  $("btn-watch-toggle").addEventListener("click", async () => {
    if (state.watching) {
      await fetch("/api/watch/stop", { method: "POST" });
    } else {
      const res = await fetch("/api/watch/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hitchMs: 45, frames: 60 }),
      });
      const out = await res.json();
      if (!res.ok) {
        appendLog(`Could not start watch: ${out.error}`, "fail");
      }
    }
  });

  connectWatchEvents();
  void refreshDoctor();
  void refreshSessions();
})();
