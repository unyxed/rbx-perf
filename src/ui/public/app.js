(() => {
  "use strict";

  const VIEW_LABELS = {
    experiences: "Experiences",
    live: "Live Monitor",
    hitches: "Hitch Inbox",
    memory: "Memory",
    diff: "Session Diff",
    workbench: "A/B Workbench",
  };

  const state = {
    theme: "dark",
    role: "client",
    view: "experiences",
    experiences: [],
    sessions: [],
    presets: [],
    activePreset: "low-end-mobile",
    scopeKnowledge: {},
    memoryOwnerFilter: "all",
    lastMemoryView: null,
    filterExp: null,
    filterPlace: null,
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

  function escapeHtml(str) {
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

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
    $("btn-theme-light").classList.toggle("active", state.theme === "light");
    $("btn-theme-dark").classList.toggle("active", state.theme === "dark");
    localStorage.setItem("rbx-perf-theme", state.theme);
    if (flameGraph) flameGraph.refreshTheme();
  }

  function updateBreadcrumb() {
    const parts = [];
    if (state.filterExp) {
      const exp = state.experiences.find((e) => e.slug === state.filterExp);
      parts.push(`<span class="crumb-root">${escapeHtml(exp?.name || state.filterExp)}</span>`);
      if (state.filterPlace) {
        const pl = exp?.places.find((p) => p.slug === state.filterPlace);
        parts.push(`<span class="crumb-sep">/</span><span>${escapeHtml(pl?.name || state.filterPlace)}</span>`);
      }
      parts.push(`<span class="crumb-sep">/</span>`);
    }
    parts.push(`<span class="crumb-current">${escapeHtml(VIEW_LABELS[state.view] || state.view)} · ${state.role === "server" ? "Server" : "Client"}</span>`);
    $("breadcrumb").innerHTML = parts.join(" ");
  }

  function setRole(role) {
    state.role = role === "server" ? "server" : "client";
    $("mode-switch")?.querySelectorAll("[data-role]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.role === state.role);
    });
    const isServer = state.role === "server";
    $("topbar-import-server")?.classList.toggle("hidden", !isServer);
    $("btn-capture")?.classList.toggle("hidden", isServer);
    $("btn-watch-toggle")?.classList.toggle("hidden", isServer);
    $("client-kpi-grid")?.classList.toggle("hidden", isServer);
    $("server-kpi-grid")?.classList.toggle("hidden", !isServer);
    $("mem-ram-gauges")?.classList.toggle("hidden", isServer);

    state.activePreset = isServer ? "server-60hz" : "low-end-mobile";
    if ($("preset-select")) $("preset-select").value = state.activePreset;
    state.selectedKey = null;

    populateSessionSelectors();
    renderExperiencesView();
    updateBreadcrumb();
    syncLiveStream();
    if (isServer && state.view === "live") void refreshBridge();
  }

  function setView(view) {
    state.view = view;
    document.querySelectorAll(".nav-item").forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    document.querySelectorAll(".view").forEach((sec) => {
      sec.classList.toggle("active", sec.id === `view-${view}`);
    });
    updateBreadcrumb();
    syncLiveStream();
  }

  function openModal(id) {
    $(id).classList.remove("hidden");
  }

  function closeModal(id) {
    $(id).classList.add("hidden");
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

  function drawSparkline(svgId, values, opts) {
    const svg = $(svgId);
    const w = 600;
    const h = 180;
    const padL = 36;
    const padR = 10;
    const padT = 14;
    const padB = 14;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const minVal = opts.min ?? 0;
    const maxVal = opts.max ?? Math.max(opts.minTop || 10, ...values, 1);
    const span = Math.max(1, maxVal - minVal);
    const toY = (v) => padT + plotH - ((Math.min(maxVal, Math.max(minVal, v)) - minVal) / span) * plotH;

    const axisLabels = [minVal, (minVal + maxVal) / 2, maxVal]
      .map(
        (v) =>
          `<text x="${padL - 6}" y="${(toY(v) + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--ink-muted)" font-family="ui-monospace, monospace">${Math.round(v)}</text>`,
      )
      .join("");

    const guides = (opts.guides || [])
      .filter((g) => g >= minVal && g <= maxVal)
      .map((g) => {
        const y = toY(g).toFixed(1);
        return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border-strong)" stroke-dasharray="4 4" stroke-width="1"/>`;
      })
      .join("");

    let shape = "";
    if (values.length >= 2) {
      const step = plotW / Math.max(1, values.length - 1);
      const pts = values.map((v, i) => `${(padL + i * step).toFixed(1)},${toY(v).toFixed(1)}`);
      const base = (padT + plotH).toFixed(1);
      const firstX = padL.toFixed(1);
      const lastX = (padL + (values.length - 1) * step).toFixed(1);
      shape =
        `<polygon points="${firstX},${base} ${pts.join(" ")} ${lastX},${base}" fill="${opts.fill}" />` +
        `<polyline fill="none" stroke="${opts.color}" stroke-width="2" stroke-linejoin="round" points="${pts.join(" ")}" />`;
    }
    svg.innerHTML = axisLabels + guides + shape;
  }

  async function refreshDoctor() {
    try {
      const res = await fetch("/api/doctor");
      const report = await res.json();
      const statusClass = report.exitCode === 0 ? "ready" : report.exitCode === 2 ? "warn" : "fail";
      $("header-dot").className = `status-dot ${statusClass}`;
      $("sidebar-device-dot").className = `status-dot ${statusClass}`;

      const infoCheck = report.checks.find((c) => c.id === "device.info");
      const tempCheck = report.checks.find((c) => c.id === "device.battery_temp");
      const mpCheck = report.checks.find((c) => c.id === "microprofiler.reachable");
      $("sidebar-device-name").textContent = infoCheck ? infoCheck.summary : report.ready ? "USB Ready" : "No Device";
      $("sidebar-device-meta").textContent = [
        tempCheck?.data?.batteryTempC != null ? `${tempCheck.data.batteryTempC}°C` : null,
        mpCheck?.status === "pass" ? ":1338 ON" : ":1338 OFF",
      ]
        .filter(Boolean)
        .join(" · ") || "Run doctor";

      const pills = $("doctor-pills");
      pills.innerHTML = report.checks
        .filter((c) =>
          ["adb.device", "device.info", "device.roblox", "device.battery_temp", "microprofiler.reachable", "parser.available"].includes(c.id),
        )
        .map(
          (c) =>
            `<span class="pill ${c.status}" title="${escapeHtml(c.hint || c.detail || "")}">${escapeHtml(c.summary)}</span>`,
        )
        .join("");
    } catch (err) {
      $("doctor-pills").innerHTML = `<span class="pill fail">doctor error: ${escapeHtml(err.message)}</span>`;
    }
  }

  async function refreshAll() {
    const [expRes, sessRes, presetRes] = await Promise.all([
      fetch("/api/experiences"),
      fetch("/api/sessions"),
      fetch("/api/presets"),
    ]);
    const expData = await expRes.json();
    const sessData = await sessRes.json();
    const presetData = await presetRes.json();
    state.experiences = expData.experiences || [];
    state.sessions = sessData.sessions || [];
    state.presets = presetData.presets || [];

    populatePresetSelector();
    renderSidebarTree();
    renderExperiencesView();
    populateConfigSelectors();
    populateSessionSelectors();
    updateBreadcrumb();
  }

  function populatePresetSelector() {
    const sel = $("preset-select");
    if (!sel) return;
    sel.innerHTML = state.presets
      .map(
        (p) =>
          `<option value="${escapeHtml(p.slug)}">${escapeHtml(p.name)}${p.builtin ? "" : " (custom)"}</option>`,
      )
      .join("");
    if (state.presets.some((p) => p.slug === state.activePreset)) {
      sel.value = state.activePreset;
    } else if (state.presets[0]) {
      state.activePreset = state.presets[0].slug;
      sel.value = state.activePreset;
    }
  }

  async function loadAudit(sessionId) {
    const card = $("audit-card");
    if (!sessionId || !card) return;
    const res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/audit?preset=${encodeURIComponent(state.activePreset)}`,
    );
    if (!res.ok) {
      card.classList.add("hidden");
      return;
    }
    const audit = await res.json();
    state.scopeKnowledge = {};
    for (const s of audit.topScopes || []) {
      if (s.knowledge) state.scopeKnowledge[s.name] = s.knowledge;
    }

    const statusCls = audit.verdict === "PASS" ? "pass" : audit.verdict === "WARN" ? "warn" : "fail";
    const checksHtml = (audit.checks || [])
      .map(
        (c) => `
        <div class="audit-check ${c.status === "skip" ? "" : c.status}">
          <div class="label">${escapeHtml(c.label)}</div>
          <div class="audit-check-val">${c.actual !== null ? escapeHtml(c.actual) : "—"}</div>
          <div class="muted small">Target ${escapeHtml(c.target)}</div>
        </div>`,
      )
      .join("");

    card.classList.remove("hidden");
    card.innerHTML = `
      <div class="audit-head">
        <div class="toolbar-group">
          <span class="pill ${statusCls}">AUDIT: ${escapeHtml(audit.verdict)}</span>
          <span class="pill">${escapeHtml(audit.bottleneck.toUpperCase())}</span>
          <span class="muted small">${escapeHtml(audit.bottleneckReason)}</span>
        </div>
        <span class="muted small mono">${audit.summary.pass} pass · ${audit.summary.warn} warn · ${audit.summary.fail} fail</span>
      </div>
      <div class="audit-checks">${checksHtml}</div>
    `;
  }

  function renderSidebarTree() {
    const tree = $("sidebar-tree");
    if (!state.experiences.length) {
      tree.innerHTML = `<div class="muted small" style="padding:4px 8px;">No experiences yet.</div>`;
      return;
    }

    tree.innerHTML = state.experiences
      .map(
        (exp) => `
        <div class="tree-exp">
          <button class="tree-exp-btn" data-exp="${escapeHtml(exp.slug)}" type="button">
            <span>${escapeHtml(exp.name)}</span>
            <span class="tree-count">${exp.sessionCount}</span>
          </button>
          ${exp.places
            .map(
              (pl) => `
            <button class="tree-place-btn ${state.filterExp === exp.slug && state.filterPlace === pl.slug ? "active" : ""}"
                    data-exp="${escapeHtml(exp.slug)}" data-place="${escapeHtml(pl.slug)}" type="button">
              <span>${escapeHtml(pl.name)}</span>
              <span class="tree-count">${pl.sessionCount}</span>
            </button>`,
            )
            .join("")}
        </div>`,
      )
      .join("");

    tree.querySelectorAll(".tree-exp-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterExp = btn.dataset.exp;
        state.filterPlace = null;
        renderSidebarTree();
        renderExperiencesView();
        updateBreadcrumb();
        setView("experiences");
      });
    });

    tree.querySelectorAll(".tree-place-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterExp = btn.dataset.exp;
        state.filterPlace = btn.dataset.place;
        renderSidebarTree();
        renderExperiencesView();
        populateConfigSelectors();
        populateSessionSelectors();
        updateBreadcrumb();
      });
    });
  }

  function renderExperiencesView() {
    const grid = $("experiences-grid");
    if (!state.experiences.length) {
      grid.innerHTML = `<div class="panel empty-state">Click <strong>+ New Experience</strong> to organize captures by Roblox experience and place.</div>`;
    } else {
      grid.innerHTML = state.experiences
        .map(
          (exp) => `
          <div class="exp-card">
            <div class="exp-card-head">
              <div>
                <h2 class="exp-title">${escapeHtml(exp.name)}</h2>
                <div class="exp-sub">${escapeHtml(exp.slug)}${exp.universeId ? ` · Universe ${escapeHtml(exp.universeId)}` : ""} · ${exp.sessionCount} sessions</div>
              </div>
              <button class="btn btn-secondary" type="button" data-add-place="${escapeHtml(exp.slug)}">+ Place</button>
            </div>
            <div class="place-rows">
              ${
                exp.places.length
                  ? exp.places
                      .map(
                        (pl) => `
                    <div class="place-row">
                      <div class="place-info">
                        <div class="place-name">${escapeHtml(pl.name)}</div>
                        <div class="place-metrics">
                          ${pl.sessionCount} runs
                          ${pl.latestFpsAvg !== null ? ` · ${pl.latestFpsAvg} FPS` : ""}
                          ${pl.latestGpuMs !== null ? ` · GPU ${pl.latestGpuMs} ms` : ""}
                          ${pl.defaults?.graphics ? ` · gfx ${escapeHtml(pl.defaults.graphics)}` : ""}
                        </div>
                      </div>
                      <div class="toolbar-group">
                        <button class="btn btn-ghost" type="button" data-open-place="${escapeHtml(exp.slug)}::${escapeHtml(pl.slug)}">Inbox</button>
                        <button class="btn btn-secondary" type="button" data-watch-place="${escapeHtml(exp.slug)}::${escapeHtml(pl.slug)}">Watch</button>
                      </div>
                    </div>`,
                      )
                      .join("")
                  : `<div class="muted small">No places added yet.</div>`
              }
            </div>
          </div>`,
        )
        .join("");

      grid.querySelectorAll("[data-add-place]").forEach((btn) => {
        btn.addEventListener("click", () => {
          $("place-exp-slug").value = btn.dataset.addPlace;
          $("place-name").value = "";
          $("place-id").value = "";
          openModal("modal-place");
        });
      });

      grid.querySelectorAll("[data-open-place]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const [exp, pl] = btn.dataset.openPlace.split("::");
          state.filterExp = exp;
          state.filterPlace = pl;
          renderSidebarTree();
          populateSessionSelectors();
          setView("hitches");
        });
      });

      grid.querySelectorAll("[data-watch-place]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const [exp, pl] = btn.dataset.watchPlace.split("::");
          state.filterExp = exp;
          state.filterPlace = pl;
          renderSidebarTree();
          populateConfigSelectors();
          setView("live");
        });
      });
    }

    // Filtered sessions table
    const filtered = state.sessions.filter((s) => {
      if (state.filterExp && s.experience !== state.filterExp) return false;
      if (state.filterPlace && s.place !== state.filterPlace) return false;
      return true;
    });

    const hasFilter = Boolean(state.filterExp || state.filterPlace);
    $("exp-sessions-filter").textContent = hasFilter
      ? `${state.filterExp || "all"}${state.filterPlace ? ` / ${state.filterPlace}` : ""}`
      : "All";
    $("btn-clear-filter").classList.toggle("hidden", !hasFilter);

    const tbody = $("exp-sessions-body");
    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-state">No sessions match this filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map(
        (s) => `
        <tr>
          <td class="mono">${escapeHtml(s.sessionId)}</td>
          <td class="mono small">${escapeHtml(s.experience)} / ${escapeHtml(s.place)}</td>
          <td>${escapeHtml(s.deviceModel || "—")}</td>
          <td class="mono">${escapeHtml(s.flags?.graphics || "—")}</td>
          <td class="mono">${s.fpsAvg !== null ? s.fpsAvg : "—"}</td>
          <td class="mono">${s.avgGpuMs !== null ? `${s.avgGpuMs} ms` : "—"}</td>
          <td class="mono">${s.hitchesCaptured ?? 0}</td>
          <td class="align-right">
            <button class="btn btn-ghost" type="button" data-inspect-session="${escapeHtml(s.sessionId)}">Inspect</button>
            <button class="btn btn-danger-ghost" type="button" data-delete-session="${escapeHtml(s.sessionId)}" title="Delete session">Delete</button>
          </td>
        </tr>`,
      )
      .join("");

    tbody.querySelectorAll("[data-inspect-session]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sid = btn.dataset.inspectSession;
        setView("hitches");
        $("session-select").value = sid;
        state.selectedKey = null;
        await loadSession(sid);
      });
    });

    tbody.querySelectorAll("[data-delete-session]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sid = btn.dataset.deleteSession;
        if (!confirm(`Delete session "${sid}" and its local captures?`)) return;
        const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" });
        if (res.ok) await refreshAll();
      });
    });
  }

  function populateConfigSelectors() {
    const expSel = $("cfg-exp");
    const opts = state.experiences.length
      ? state.experiences
          .filter((e) => e.slug !== "unassigned")
          .concat(state.experiences.filter((e) => e.slug === "unassigned"))
          .map((e) => `<option value="${escapeHtml(e.slug)}">${escapeHtml(e.name)}</option>`)
          .join("")
      : `<option value="unassigned">Unassigned</option>`;
    expSel.innerHTML = opts;
    if (state.filterExp) expSel.value = state.filterExp;
    updateConfigPlaces();
  }

  function updateConfigPlaces() {
    const expSlug = $("cfg-exp").value;
    const exp = state.experiences.find((e) => e.slug === expSlug);
    const placeSel = $("cfg-place");
    const places = exp?.places || [];
    placeSel.innerHTML = places.length
      ? places.map((p) => `<option value="${escapeHtml(p.slug)}">${escapeHtml(p.name)}</option>`).join("")
      : `<option value="default">Default</option>`;
    if (state.filterPlace && places.some((p) => p.slug === state.filterPlace)) {
      placeSel.value = state.filterPlace;
    }
    const activePlace = places.find((p) => p.slug === placeSel.value);
    if (activePlace?.defaults) {
      if (activePlace.defaults.graphics) $("cfg-graphics").value = activePlace.defaults.graphics;
      if (activePlace.defaults.graphicsMode) $("cfg-mode").value = activePlace.defaults.graphicsMode;
      if (activePlace.defaults.hitchMs) $("cfg-hitch-ms").value = String(activePlace.defaults.hitchMs);
      if (activePlace.defaults.frames) $("cfg-frames").value = String(activePlace.defaults.frames);
      if (typeof activePlace.defaults.video === "boolean") $("cfg-video").checked = activePlace.defaults.video;
    }
  }

  function populateSessionSelectors() {
    const scoped = state.sessions.filter((s) => {
      if ((s.role || "client") !== state.role) return false;
      if (state.filterExp && s.experience !== state.filterExp) return false;
      if (state.filterPlace && s.place !== state.filterPlace) return false;
      return true;
    });
    const list = scoped;
    const html = list.length
      ? list
          .map(
            (s) =>
              `<option value="${escapeHtml(s.sessionId)}">${escapeHtml(s.sessionId)} · ${escapeHtml(s.experience)}/${escapeHtml(s.place)}</option>`,
          )
          .join("")
      : `<option value="">No ${state.role} sessions yet</option>`;

    const prev = $("session-select").value;
    $("session-select").innerHTML = html;
    $("diff-baseline").innerHTML = html;
    $("diff-candidate").innerHTML = html;
    if ($("mem-session-select")) $("mem-session-select").innerHTML = html;
    if ($("mem-diff-base")) $("mem-diff-base").innerHTML = html;
    if ($("mem-diff-cand")) $("mem-diff-cand").innerHTML = html;

    if (prev && list.some((s) => s.sessionId === prev)) $("session-select").value = prev;
    if (list.length >= 2) {
      $("diff-baseline").value = list[1].sessionId;
      $("diff-candidate").value = list[0].sessionId;
      if ($("mem-diff-base")) $("mem-diff-base").value = list[1].sessionId;
      if ($("mem-diff-cand")) $("mem-diff-cand").value = list[0].sessionId;
    }
    if ($("session-select").value) {
      void loadSession($("session-select").value);
      if ($("mem-session-select")) {
        $("mem-session-select").value = $("session-select").value;
        void loadMemory($("session-select").value);
      }
    } else {
      state.currentSessionData = null;
      renderHitchList();
      $("audit-card")?.classList.add("hidden");
      $("mem-ownership-empty")?.classList.remove("hidden");
      $("mem-ownership-bar")?.classList.add("hidden");
      $("mem-ownership-legend")?.classList.add("hidden");
      if ($("mem-treemap")) {
        $("mem-treemap").innerHTML = `<div class="empty-state">No ${state.role} sessions recorded yet.${state.role === "server" ? " Click Import Server .html in the top bar." : ""}</div>`;
      }
      if ($("mem-alloc-scopes")) {
        $("mem-alloc-scopes").innerHTML = `<div class="empty-state">No ${state.role} allocation data yet.</div>`;
      }
    }
  }

  function renderMemoryTreemap() {
    const map = $("mem-treemap");
    const detail = $("mem-detail-bar");
    const view = state.lastMemoryView;
    if (!map || !view) return;
    const allCats = view.memory?.categories || [];
    const filtered = allCats.filter((c) => {
      if (state.memoryOwnerFilter === "all") return true;
      return c.ownership === state.memoryOwnerFilter;
    });
    const cats = filtered.slice(0, 18);
    if (!cats.length) {
      map.innerHTML = `<div class="empty-state">No memory categories match this ownership filter.</div>`;
      detail.classList.add("hidden");
      return;
    }
    map.innerHTML = cats
      .map(
        (c, idx) => `
          <button class="tm-tile group-${c.group}" data-cat-idx="${idx}" type="button" style="flex: ${Math.max(1, c.sharePct)} 1 ${Math.max(115, Math.min(360, c.sharePct * 12))}px;">
            <span class="tm-title">${escapeHtml(c.label)}</span>
            <span class="tm-val">${c.mb.toFixed(1)} MB · ${c.sharePct.toFixed(1)}% · ${escapeHtml(c.ownership || "roblox")}</span>
          </button>`,
      )
      .join("");
    map.querySelectorAll(".tm-tile").forEach((btn) => {
      btn.addEventListener("click", () => {
        map.querySelectorAll(".tm-tile").forEach((t) => t.classList.remove("active"));
        btn.classList.add("active");
        const c = cats[Number(btn.dataset.catIdx)];
        if (!c) return;
        detail.classList.remove("hidden");
        detail.innerHTML = `
          <div><strong>${escapeHtml(c.label)}</strong> <span class="mono muted">(${escapeHtml(c.path)})</span> — <span class="mono">${c.mb.toFixed(2)} MB (${c.sharePct.toFixed(1)}%)</span> <span class="pill">${escapeHtml(c.ownership === "game" ? "Your Game" : "Roblox App/Core")}</span></div>
          <div class="muted small">${escapeHtml(c.description)}</div>
          <div class="small"><strong>Check first:</strong> ${escapeHtml(c.checkFirst)}</div>
        `;
      });
    });
  }

  async function loadMemory(sessionId) {
    const map = $("mem-treemap");
    if (!sessionId || !map) return;
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/memory`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      map.innerHTML = `<div class="empty-state">${escapeHtml(err.error || "No memory data available for this session.")}</div>`;
      return;
    }
    const view = await res.json();
    state.lastMemoryView = view;
    const m = view.memory;
    $("mem-role-pill").textContent = (view.role || "client").toUpperCase();
    $("mem-observer-pill").textContent = `MP Buffer: ${m.microprofilerBufferMb ?? "—"} MB`;
    $("mem-game-mb").textContent = m.gameAppEstimatedMb !== null ? `${m.gameAppEstimatedMb} MB` : "—";
    $("mem-gpu-mb").textContent = m.gpuTotalMb !== null ? `${m.gpuTotalMb} MB` : "—";
    $("mem-script-mb").textContent = m.experienceScriptMb !== null ? `${m.experienceScriptMb} MB` : "—";
    $("mem-core-sub").textContent = `Core VM: ${m.coreScriptMb ?? "—"} MB`;
    $("mem-instances").textContent = m.instanceCount !== null ? m.instanceCount.toLocaleString() : "—";
    $("mem-parts-sub").textContent = `Parts: ${m.partCount !== null ? m.partCount.toLocaleString() : "—"}`;

    // 4-bucket ownership split bar (with client-side fallback if an older server omits ownershipSummary)
    let own = m.ownershipSummary;
    if (!own && Array.isArray(m.categories) && m.categories.length > 0) {
      const gameControllableMb = m.categories
        .filter((c) => c.ownership === "game")
        .reduce((sum, c) => sum + (c.mb || 0), 0);
      const robloxTrackedMb = m.categories
        .filter((c) => c.ownership !== "game")
        .reduce((sum, c) => sum + (c.mb || 0), 0);
      const observerBufferMb = m.microprofilerBufferMb ?? 0;
      const untrackedOsDriverMb =
        m.processUsedMb !== null
          ? Math.max(0, m.processUsedMb - (gameControllableMb + robloxTrackedMb + observerBufferMb))
          : null;
      own = { gameControllableMb, robloxTrackedMb, observerBufferMb, untrackedOsDriverMb };
    }
    const emptyEl = $("mem-ownership-empty");
    const barEl = $("mem-ownership-bar");
    const legEl = $("mem-ownership-legend");
    const procEl = $("mem-process-total");
    if (procEl) procEl.textContent = `Process Used: ${m.processUsedMb !== null ? `${m.processUsedMb.toFixed(1)} MB` : "—"}`;
    if (own && barEl && legEl) {
      emptyEl?.classList.add("hidden");
      barEl.classList.remove("hidden");
      legEl.classList.remove("hidden");
      const osMb = own.untrackedOsDriverMb ?? 0;
      const total = Math.max(1, own.gameControllableMb + own.robloxTrackedMb + own.observerBufferMb + osMb);
      const pct = (v) => ((v / total) * 100).toFixed(1);
      barEl.innerHTML = [
        { cls: "game", val: own.gameControllableMb, label: "Your Game" },
        { cls: "roblox", val: own.robloxTrackedMb, label: "Roblox App/Core" },
        { cls: "observer", val: own.observerBufferMb, label: "MP Buffer" },
        { cls: "os", val: osMb, label: "Untracked OS/Driver" },
      ]
        .filter((s) => s.val > 0)
        .map((s) => `<div class="own-seg ${s.cls}" style="width:${pct(s.val)}%" title="${s.label}: ${s.val.toFixed(1)} MB (${pct(s.val)}%)"></div>`)
        .join("");
      legEl.innerHTML = [
        { cls: "game", label: "Your Game", val: `${own.gameControllableMb.toFixed(1)} MB`, note: `${pct(own.gameControllableMb)}%` },
        { cls: "roblox", label: "Roblox App / Core", val: `${own.robloxTrackedMb.toFixed(1)} MB`, note: `${pct(own.robloxTrackedMb)}%` },
        { cls: "observer", label: "MicroProfiler Buffer", val: `${own.observerBufferMb.toFixed(1)} MB`, note: "Observer cost" },
        { cls: "os", label: "Untracked OS / Driver", val: own.untrackedOsDriverMb !== null ? `${osMb.toFixed(1)} MB` : "—", note: own.untrackedOsDriverMb !== null ? `${pct(osMb)}%` : "n/a" },
      ]
        .map(
          (item) => `
          <div class="own-item">
            <div class="own-item-head"><span class="own-swatch ${item.cls}"></span><span>${escapeHtml(item.label)}</span></div>
            <div class="own-val">${escapeHtml(item.val)}</div>
            <div class="muted small">${escapeHtml(item.note)}</div>
          </div>`,
        )
        .join("");
    } else if (emptyEl && barEl && legEl) {
      emptyEl.classList.remove("hidden");
      barEl.classList.add("hidden");
      legEl.classList.add("hidden");
    }

    // Per-scope X-Ray memory allocations
    const allocScopesEl = $("mem-alloc-scopes");
    const allocScopes = m.topAllocScopes || [];
    if (allocScopesEl) {
      if (!allocScopes.length) {
        allocScopesEl.innerHTML = `<div class="empty-state">No per-scope allocation events (EVENT_MEM_SCOPE_STATS) recorded in this dump.</div>`;
      } else {
        const maxSelf = Math.max(...allocScopes.map((s) => s.selfAllocBytes || s.allocBytes), 1);
        allocScopesEl.innerHTML = allocScopes
          .slice(0, 12)
          .map((s) => {
            const valBytes = s.selfAllocBytes || s.allocBytes;
            const pct = Math.max(3, Math.round((valBytes / maxSelf) * 100));
            const kb = state.scopeKnowledge[s.name];
            const popover = kb
              ? `<div class="scope-popover" role="tooltip">
                  <div class="pill" style="margin-bottom:5px;">${escapeHtml(kb.category)}</div>
                  <div>${escapeHtml(kb.summary)}</div>
                  <div class="muted small" style="margin-top:5px;"><strong>Check first:</strong> ${escapeHtml(kb.checkFirst)}</div>
                  <a href="${escapeHtml(kb.docsUrl)}" target="_blank" rel="noopener">Open Roblox Docs ↗</a>
                </div>`
              : "";
            return `
              <div class="scope-row">
                <div class="scope-name-wrap">
                  <button class="scope-trigger" type="button">${escapeHtml(s.name)}</button>
                  ${popover}
                </div>
                <div class="scope-track"><div class="scope-fill" style="width:${pct}%; background:var(--status-warn);"></div></div>
                <span class="mono align-right small">${s.selfAllocMb.toFixed(2)} MB · ${s.allocCount}</span>
              </div>`;
          })
          .join("");
        allocScopesEl.querySelectorAll(".scope-trigger").forEach((trigger) => {
          trigger.addEventListener("click", (e) => {
            e.stopPropagation();
            const wrap = trigger.closest(".scope-name-wrap");
            if (!wrap) return;
            const wasPinned = wrap.classList.contains("pinned");
            document.querySelectorAll(".scope-name-wrap.pinned").forEach((el) => el.classList.remove("pinned"));
            if (!wasPinned) wrap.classList.add("pinned");
          });
        });
      }
    }

    // Phone RAM gauges
    const gauges = view.ramGauges || [];
    $("mem-ram-gauges").innerHTML = gauges.length
      ? `<div class="panel-header"><span class="section-title">Phone RAM Budget (Game + App, excluding MP buffer)</span></div>
         <div class="ram-gauge-grid">${gauges
           .map(
             (g) => `
           <div class="ram-gauge">
             <div class="ram-gauge-head"><span>${escapeHtml(g.label)}</span><span class="mono">${g.usedPct}%</span></div>
             <div class="ram-track"><div class="ram-fill ${g.status}" style="width:${Math.min(100, g.usedPct)}%"></div></div>
           </div>`,
           )
           .join("")}</div>`
      : `<div class="muted small">RAM gauge unavailable (process memory counter missing).</div>`;

    renderMemoryTreemap();

    // X-Ray allocation bar chart
    const counts = m.allocations?.perFrameCounts || [];
    const svg = $("chart-allocs");
    if (counts.length) {
      const maxC = Math.max(...counts, 1);
      const bw = 580 / counts.length;
      svg.innerHTML = counts
        .map((val, i) => {
          const h = Math.max(2, (val / maxC) * 130);
          const x = 10 + i * bw;
          const y = 140 - h;
          const color = val >= maxC * 0.75 ? "var(--status-warn)" : "var(--accent)";
          return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(2, bw - 2).toFixed(1)}" height="${h.toFixed(1)}" fill="${color}" rx="1"/>`;
        })
        .join("");
    } else {
      svg.innerHTML = "";
    }

    // Attached Studio asset census
    const assetsEl = $("mem-assets-list");
    const assets = view.assetCensus?.assets || [];
    if (!assets.length) {
      assetsEl.innerHTML = `<div class="muted small">No Studio asset-ID census attached to this session yet.</div>`;
    } else {
      assetsEl.innerHTML = `<table class="data-table">
        <thead><tr><th>Kind</th><th>Asset ID</th><th>Uses</th><th>Sample Path</th><th></th></tr></thead>
        <tbody>${assets
          .slice(0, 40)
          .map(
            (a) => `
          <tr>
            <td><span class="pill">${escapeHtml(a.kind)}</span></td>
            <td class="mono small">${escapeHtml(a.assetId)}</td>
            <td class="mono">${a.count}</td>
            <td class="mono small muted">${escapeHtml(a.samplePath)}</td>
            <td class="align-right"><button class="btn btn-ghost copy-asset-btn" data-copy="${escapeHtml(a.assetId)}" type="button">Copy</button></td>
          </tr>`,
          )
          .join("")}</tbody></table>`;
      assetsEl.querySelectorAll(".copy-asset-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          void navigator.clipboard?.writeText(btn.dataset.copy);
          btn.textContent = "Copied";
          setTimeout(() => { btn.textContent = "Copy"; }, 1200);
        });
      });
    }
  }

  async function loadServerSession(sessionId) {
    const auditCard = $("srv-audit-card");
    const scopesEl = $("srv-scopes");
    const memEl = $("srv-memory-summary");
    const viewerWrap = $("srv-viewer-wrap");
    const viewerEmpty = $("srv-viewer-empty");
    const openLink = $("srv-viewer-open-link");
    const memBtn = $("btn-srv-open-memory");
    if (!sessionId) {
      if (auditCard) auditCard.classList.add("hidden");
      if (viewerWrap) viewerWrap.classList.add("hidden");
      if (viewerEmpty) viewerEmpty.classList.remove("hidden");
      if (openLink) openLink.classList.add("hidden");
      if (memBtn) memBtn.classList.add("hidden");
      return;
    }

    const [auditRes, sessRes, memRes] = await Promise.all([
      fetch(`/api/sessions/${encodeURIComponent(sessionId)}/audit?preset=server-60hz`),
      fetch(`/api/sessions/${encodeURIComponent(sessionId)}`),
      fetch(`/api/sessions/${encodeURIComponent(sessionId)}/memory`),
    ]);

    if (auditRes.ok && auditCard) {
      const audit = await auditRes.json();
      const statusCls = audit.verdict === "PASS" ? "pass" : audit.verdict === "WARN" ? "warn" : "fail";
      const checksHtml = (audit.checks || [])
        .map(
          (c) => `
          <div class="audit-check ${c.status === "skip" ? "" : c.status}">
            <div class="label">${escapeHtml(c.label)}</div>
            <div class="audit-check-val">${c.actual !== null ? escapeHtml(c.actual) : "—"}</div>
            <div class="muted small">Target ${escapeHtml(c.target)}</div>
          </div>`,
        )
        .join("");
      auditCard.classList.remove("hidden");
      auditCard.innerHTML = `
        <div class="audit-head">
          <div class="toolbar-group">
            <span class="pill ${statusCls}">SERVER AUDIT: ${escapeHtml(audit.verdict)}</span>
            <span class="pill">server-60hz</span>
            <span class="muted small">${escapeHtml(audit.bottleneckReason)}</span>
          </div>
          <span class="muted small mono">${audit.summary.pass} pass · ${audit.summary.warn} warn · ${audit.summary.fail} fail</span>
        </div>
        <div class="audit-checks">${checksHtml}</div>
      `;

      const scopes = audit.topScopes || [];
      if (scopesEl) {
        if (!scopes.length) {
          scopesEl.innerHTML = `<div class="empty-state">No decoded server CPU scopes found.</div>`;
        } else {
          const maxMs = Math.max(...scopes.map((s) => s.avgInclusiveMs), 1);
          scopesEl.innerHTML = scopes
            .slice(0, 8)
            .map((s) => {
              const pct = Math.max(3, Math.round((s.avgInclusiveMs / maxMs) * 100));
              const kb = s.knowledge;
              const popover = kb
                ? `<div class="scope-popover" role="tooltip">
                    <div class="pill" style="margin-bottom:5px;">${escapeHtml(kb.category)}</div>
                    <div>${escapeHtml(kb.summary)}</div>
                    <div class="muted small" style="margin-top:5px;"><strong>Check first:</strong> ${escapeHtml(kb.checkFirst)}</div>
                    <a href="${escapeHtml(kb.docsUrl)}" target="_blank" rel="noopener">Open Roblox Docs ↗</a>
                  </div>`
                : "";
              return `
                <div class="scope-row">
                  <div class="scope-name-wrap">
                    <button class="scope-trigger" type="button">${escapeHtml(s.name)}</button>
                    ${popover}
                  </div>
                  <div class="scope-track"><div class="scope-fill" style="width:${pct}%"></div></div>
                  <span class="mono align-right">${s.avgInclusiveMs.toFixed(2)} ms</span>
                </div>`;
            })
            .join("");
          scopesEl.querySelectorAll(".scope-trigger").forEach((trigger) => {
            trigger.addEventListener("click", (e) => {
              e.stopPropagation();
              const wrap = trigger.closest(".scope-name-wrap");
              if (!wrap) return;
              const wasPinned = wrap.classList.contains("pinned");
              document.querySelectorAll(".scope-name-wrap.pinned").forEach((el) => el.classList.remove("pinned"));
              if (!wasPinned) wrap.classList.add("pinned");
            });
          });
        }
      }
    }

    if (sessRes.ok) {
      const data = await sessRes.json();
      const firstHitch = data.hitches?.hitches?.[0];
      if (firstHitch && viewerWrap && viewerEmpty && openLink) {
        const viewerUrl = `/api/sessions/${encodeURIComponent(sessionId)}/capture/${encodeURIComponent(firstHitch.hitchId)}/viewer`;
        $("srv-inspector-iframe").src = viewerUrl;
        viewerWrap.classList.remove("hidden");
        viewerEmpty.classList.add("hidden");
        openLink.href = viewerUrl;
        openLink.classList.remove("hidden");
      }
    }

    if (memRes.ok && memEl) {
      const mv = await memRes.json();
      const m = mv.memory;
      const own = m.ownershipSummary;
      if (memBtn) {
        memBtn.classList.remove("hidden");
        memBtn.dataset.sessionId = sessionId;
      }
      memEl.innerHTML = `
        <div class="metric-tiles" style="grid-template-columns: repeat(2, minmax(0, 1fr));">
          <div class="metric-tile"><div class="label">Est. Game + App</div><div class="metric-tile-val">${m.gameAppEstimatedMb ?? "—"} MB</div></div>
          <div class="metric-tile"><div class="label">Experience Luau Heap</div><div class="metric-tile-val">${m.experienceScriptMb ?? "—"} MB</div></div>
          <div class="metric-tile"><div class="label">Your Game (Tracked)</div><div class="metric-tile-val">${own ? `${own.gameControllableMb.toFixed(1)} MB` : "—"}</div></div>
          <div class="metric-tile"><div class="label">Instances / Parts</div><div class="metric-tile-val">${m.instanceCount !== null ? m.instanceCount.toLocaleString() : "—"}</div></div>
        </div>
      `;
    } else if (memEl) {
      memEl.innerHTML = `<div class="empty-state">No memory counters in this server dump.</div>`;
    }
  }

  async function loadSession(sessionId) {
    if (!sessionId) return;
    const [sessRes] = await Promise.all([
      fetch(`/api/sessions/${encodeURIComponent(sessionId)}`),
      loadAudit(sessionId),
    ]);
    if (!sessRes.ok) return;
    state.currentSessionData = await sessRes.json();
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
      const maxSeverity = Math.max(...clusters.map((c) => c.severityScore), 1);
      list.innerHTML = clusters
        .map((c) => {
          const pct = Math.max(8, Math.round((c.severityScore / maxSeverity) * 100));
          return `
          <button class="list-item ${state.selectedKey === c.signature ? "selected" : ""}" data-kind="cluster" data-key="${escapeHtml(c.signature)}" type="button">
            <div class="item-title">${escapeHtml(c.signature)}</div>
            <div class="item-meta">${c.count}× · avg ${c.avgMs} ms · max ${c.maxMs} ms</div>
            <div class="severity-track"><div class="severity-fill" style="width:${pct}%"></div></div>
          </button>`;
        })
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
          <button class="list-item ${state.selectedKey === h.hitchId ? "selected" : ""}" data-kind="hitch" data-key="${escapeHtml(h.hitchId)}" type="button">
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
          const first = hitches.find((h) => cluster?.sampleHitchIds?.includes(h.hitchId));
          if (first) renderInspector(data.meta.sessionId, first);
        } else {
          const hitch = hitches.find((h) => h.hitchId === btn.dataset.key);
          if (hitch) renderInspector(data.meta.sessionId, hitch);
        }
      });
    });

    // Auto-select first item so the inspector isn't blank
    if (!state.selectedKey && (clusters.length || hitches.length)) {
      const firstBtn = list.querySelector(".list-item");
      if (firstBtn) firstBtn.click();
    }
  }

  function renderInspector(sessionId, hitch) {
    $("inspector-title").textContent = `${hitch.hitchId} — ${hitch.signature || "unparsed"}`;
    const peak = hitch.peakFrame;
    const scopes = peak?.topScopes || [];
    const maxScopeMs = Math.max(...scopes.map((s) => s.inclusiveMs), 1);

    const scopeBars = scopes
      .map((s) => {
        const pct = Math.max(3, Math.round((s.inclusiveMs / maxScopeMs) * 100));
        const kb = state.scopeKnowledge[s.name];
        const popover = kb
          ? `<div class="scope-popover" role="tooltip">
              <div class="pill" style="margin-bottom:5px;">${escapeHtml(kb.category)}</div>
              <div>${escapeHtml(kb.summary)}</div>
              <div class="muted small" style="margin-top:5px;"><strong>Check first:</strong> ${escapeHtml(kb.checkFirst)}</div>
              <a href="${escapeHtml(kb.docsUrl)}" target="_blank" rel="noopener">Open Roblox Docs ↗</a>
            </div>`
          : "";
        return `
        <div class="scope-row">
          <div class="scope-name-wrap">
            <button class="scope-trigger" type="button">${escapeHtml(s.name)}</button>
            ${popover}
          </div>
          <div class="scope-track"><div class="scope-fill" style="width:${pct}%"></div></div>
          <span class="mono align-right">${s.inclusiveMs.toFixed(2)} ms</span>
        </div>`;
      })
      .join("");

    $("inspector-meta").innerHTML = `
      <div class="metric-tiles">
        <div class="metric-tile"><div class="label">Total Frame</div><div class="metric-tile-val">${peak?.totalMs ?? "—"} ms</div></div>
        <div class="metric-tile"><div class="label">GPU Time</div><div class="metric-tile-val">${peak?.gpuMs ?? "—"} ms</div></div>
        <div class="metric-tile"><div class="label">waitOnGpu</div><div class="metric-tile-val">${peak?.cpuWaitsForGpuMs ?? "—"} ms</div></div>
        <div class="metric-tile"><div class="label">Parser</div><div class="metric-tile-val">${escapeHtml(hitch.parserUsed)}</div></div>
      </div>
      ${
        scopes.length
          ? `<div class="scope-bars">${scopeBars}</div>`
          : `<div class="muted">No decoded CPU scopes for this capture.</div>`
      }
    `;

    $("inspector-meta").querySelectorAll(".scope-trigger").forEach((trigger) => {
      trigger.addEventListener("click", (e) => {
        e.stopPropagation();
        const wrap = trigger.closest(".scope-name-wrap");
        if (!wrap) return;
        const wasPinned = wrap.classList.contains("pinned");
        document.querySelectorAll(".scope-name-wrap.pinned").forEach((el) => {
          el.classList.remove("pinned");
        });
        if (!wasPinned) wrap.classList.add("pinned");
      });
    });

    const clipWrap = $("inspector-clip-wrap");
    if (hitch.clipPath) {
      $("inspector-video").src = `/api/sessions/${encodeURIComponent(sessionId)}/clip/${encodeURIComponent(hitch.hitchId)}`;
      clipWrap.classList.remove("hidden");
    } else {
      clipWrap.classList.add("hidden");
      $("inspector-video").removeAttribute("src");
    }

    const viewerUrl = `/api/sessions/${encodeURIComponent(sessionId)}/capture/${encodeURIComponent(hitch.hitchId)}/viewer`;
    const timelineUrl = `/api/sessions/${encodeURIComponent(sessionId)}/capture/${encodeURIComponent(hitch.hitchId)}/timeline`;
    state.currentViewerUrl = viewerUrl;
    state.currentTimelineUrl = timelineUrl;

    $("inspector-viewer-wrap").classList.remove("hidden");
    $("btn-expand-viewer").classList.remove("hidden");
    const link = $("viewer-open-link");
    link.href = viewerUrl;
    link.classList.remove("hidden");

    applyRendererMode();
  }

  let flameGraph = null;
  function ensureFlameGraph() {
    if (!flameGraph && window.RbxFlameGraph && $("fg-canvas")) {
      flameGraph = new window.RbxFlameGraph($("fg-canvas"), $("fg-detail"), {
        getKnowledge: (name) => state.scopeKnowledge[name] || null,
      });
    }
    return flameGraph;
  }

  async function applyRendererMode() {
    const mode = state.rendererMode || "native";
    $("fg-renderer-switch")?.querySelectorAll("[data-renderer]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.renderer === mode);
    });
    const isNative = mode === "native";
    $("fg-native-wrap")?.classList.toggle("hidden", !isNative);
    $("fg-native-controls")?.classList.toggle("hidden", !isNative);
    $("inspector-iframe")?.classList.toggle("hidden", isNative);

    if (isNative) {
      // Unload raw iframe so Roblox's AutoRedraw loop stops burning CPU
      if ($("inspector-iframe")?.getAttribute("src")) {
        $("inspector-iframe").removeAttribute("src");
      }
      const fg = ensureFlameGraph();
      if (fg && state.currentTimelineUrl) {
        fg.resize();
        const url = state.currentTimelineUrl;
        const res = await fetch(url);
        if (res.ok && state.currentTimelineUrl === url) {
          fg.setData(await res.json());
        }
      }
    } else if (state.currentViewerUrl) {
      $("inspector-iframe").src = state.currentViewerUrl;
    }
  }

  function updateModeButtons() {
    $("btn-mode-clusters").classList.toggle("active", state.listMode === "clusters");
    $("btn-mode-timeline").classList.toggle("active", state.listMode === "timeline");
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
    const cls = (v, higherIsBetter) => {
      if (v === null || v === 0) return "";
      const good = higherIsBetter ? v > 0 : v < 0;
      return good ? "delta-pos" : "delta-neg";
    };

    const comp = diff.comparability || {};
    const clusterRows = (diff.clusterChanges || [])
      .map(
        (c) => `
        <tr>
          <td class="mono">${escapeHtml(c.signature)}</td>
          <td class="mono">${c.baselineCount}</td>
          <td class="mono">${c.candidateCount}</td>
          <td class="mono ${cls(c.deltaCount, false)}">${fmtDelta(c.deltaCount)}</td>
        </tr>`,
      )
      .join("");

    $("diff-result").innerHTML = `
      <div class="verdict-banner ${escapeHtml(diff.verdict)}">
        <span>VERDICT: ${escapeHtml(diff.verdict)}</span>
        <span class="small">${escapeHtml(diff.baselineId)} → ${escapeHtml(diff.candidateId)}</span>
      </div>
      <div class="status-pills" style="margin-bottom:10px;">
        <span class="pill ${comp.sameDevice ? "pass" : "warn"}">${comp.sameDevice ? "✓" : "!"} Same Device</span>
        <span class="pill ${comp.graphicsFlagMatch ? "pass" : "warn"}">${comp.graphicsFlagMatch ? "✓" : "!"} Graphics Match</span>
        <span class="pill ${comp.autoGraphicsDetected ? "warn" : "pass"}">${comp.autoGraphicsDetected ? "!" : "✓"} Manual Graphics</span>
        <span class="pill ${comp.thermalDriftExceeded ? "warn" : "pass"}">${comp.thermalDriftExceeded ? "!" : "✓"} Thermal Clean</span>
      </div>
      <ul>${(diff.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
      <table class="data-table">
        <thead><tr><th>Metric</th><th>Delta</th></tr></thead>
        <tbody>
          <tr><td>Average FPS</td><td class="mono ${cls(diff.deltas.fpsAvg, true)}">${fmtDelta(diff.deltas.fpsAvg)}</td></tr>
          <tr><td>1% Low FPS</td><td class="mono ${cls(diff.deltas.fpsLow1Pct, true)}">${fmtDelta(diff.deltas.fpsLow1Pct)}</td></tr>
          <tr><td>Average Frame ms</td><td class="mono ${cls(diff.deltas.frameMsAvg, false)}">${fmtDelta(diff.deltas.frameMsAvg, " ms")}</td></tr>
          <tr><td>Average GPU ms</td><td class="mono ${cls(diff.deltas.gpuMsAvg, false)}">${fmtDelta(diff.deltas.gpuMsAvg, " ms")}</td></tr>
          <tr><td>Jank Count</td><td class="mono ${cls(diff.deltas.jankCount, false)}">${fmtDelta(diff.deltas.jankCount)}</td></tr>
          <tr><td>Hitches Captured</td><td class="mono ${cls(diff.deltas.hitchCount, false)}">${fmtDelta(diff.deltas.hitchCount)}</td></tr>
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

  function getRunConfig() {
    return {
      experience: $("cfg-exp").value || "unassigned",
      place: $("cfg-place").value || "default",
      graphics: $("cfg-graphics").value || undefined,
      graphicsMode: $("cfg-mode").value || "manual",
      hitchMs: Number.parseFloat($("cfg-hitch-ms").value) || 45,
      frames: Number.parseInt($("cfg-frames").value, 10) || 60,
      video: $("cfg-video").checked,
    };
  }

  function renderFrameSample(s) {
    if (!s) return;
    $("kpi-fps").textContent = s.fps !== null ? s.fps.toFixed(1) : "—";
    $("kpi-framems").textContent = s.frameMsMax !== null ? `${s.frameMsMax.toFixed(1)} ms` : "—";
    state.framePoints.push(s.frameMsMax || s.frameMsAvg || 0);
    if (state.framePoints.length > 120) state.framePoints.shift();
    $("chart-framems-readout").textContent = `Latest: ${(s.frameMsMax || 0).toFixed(1)} ms`;
    drawSparkline("chart-framems", state.framePoints, {
      min: 0,
      minTop: 60,
      guides: [16.7, 33.3],
      color: "var(--accent)",
      fill: "var(--accent-fill)",
    });
  }

  function renderThermalSample(s) {
    if (!s) return;
    const validFreqs = Array.isArray(s.cpuFreqMhz)
      ? s.cpuFreqMhz.filter((f) => typeof f === "number" && f > 0)
      : [];
    const peakGhz = validFreqs.length > 0 ? `${(Math.max(...validFreqs) / 1000).toFixed(2)} GHz` : null;
    if (s.batteryTempC !== null) {
      $("kpi-temp").textContent = `${s.batteryTempC.toFixed(1)}°C`;
      const stateText = s.batteryTempC >= 42 ? "Throttling risk" : s.batteryTempC >= 38 ? "Warm" : "Cool";
      $("kpi-temp-sub").textContent = peakGhz ? `${stateText} · ${peakGhz}` : stateText;
      state.tempPoints.push(s.batteryTempC);
      if (state.tempPoints.length > 60) state.tempPoints.shift();
      $("chart-temp-readout").textContent = `Latest: ${s.batteryTempC.toFixed(1)}°C${peakGhz ? ` · CPU ${peakGhz}` : ""}`;
      drawSparkline("chart-temp", state.tempPoints, {
        min: 20,
        minTop: 48,
        guides: [38, 42],
        color: s.batteryTempC >= 38 ? "var(--status-warn)" : "var(--status-pass)",
        fill: s.batteryTempC >= 38 ? "var(--status-warn-fill)" : "var(--accent-fill)",
      });
    } else if (peakGhz) {
      $("kpi-temp-sub").textContent = `CPU ${peakGhz}`;
    }
  }

  let liveEventSource = null;
  function syncLiveStream() {
    const wantLive = state.view === "live" && state.role === "client" && !state.watching;
    if (wantLive && !liveEventSource) {
      liveEventSource = new EventSource("/api/live/stream");
      $("watch-state-label").textContent = "Connecting 10 Hz Live Stream…";
      liveEventSource.onmessage = (msg) => {
        try {
          const ev = JSON.parse(msg.data);
          if (ev.type === "frame") {
            renderFrameSample(ev.sample);
            $("watch-state-label").textContent = "Live 10 Hz Stream (click Start Watch to record hitches & clips)";
          } else if (ev.type === "thermal") {
            renderThermalSample(ev.sample);
          } else if (ev.type === "error") {
            $("watch-state-label").textContent = `Live stream: ${ev.message}`;
          }
        } catch {
          // ignore malformed SSE chunk
        }
      };
    } else if (!wantLive && liveEventSource) {
      liveEventSource.close();
      liveEventSource = null;
    }
  }

  function connectWatchEvents() {
    const es = new EventSource("/api/watch/events");
    es.onmessage = (msg) => {
      const ev = JSON.parse(msg.data);
      if (ev.type === "started") {
        state.watching = true;
        syncLiveStream();
        state.framePoints = [];
        state.tempPoints = [];
        state.hitchesCaptured = 0;
        state.suppressed = 0;
        $("btn-watch-toggle").textContent = "Stop Watch";
        $("watch-state-label").textContent = `Watching ${ev.sessionId}`;
        appendLog(`Watch started: ${ev.sessionId} (video=${ev.videoEnabled ? "on" : "off"})`, "pass");
      } else if (ev.type === "frame") {
        renderFrameSample(ev.sample);
      } else if (ev.type === "thermal") {
        renderThermalSample(ev.sample);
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
        void refreshAll();
        syncLiveStream();
      }
    };
  }

  // Bindings
  initTheme();
  $("btn-theme-light").addEventListener("click", () => { state.theme = "light"; applyTheme(); });
  $("btn-theme-dark").addEventListener("click", () => { state.theme = "dark"; applyTheme(); });

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => setView(btn.dataset.view));
  });
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.(".scope-name-wrap")) {
      document.querySelectorAll(".scope-name-wrap.pinned").forEach((el) => {
        el.classList.remove("pinned");
      });
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      document.querySelectorAll(".scope-name-wrap.pinned").forEach((el) => {
        el.classList.remove("pinned");
      });
    }
  });

  $("btn-refresh").addEventListener("click", () => {
    void refreshDoctor();
    void refreshAll();
  });
  $("btn-auto-organize")?.addEventListener("click", async () => {
    const btn = $("btn-auto-organize");
    btn.textContent = "Organizing…";
    btn.disabled = true;
    try {
      const res = await fetch("/api/sessions/auto-organize", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        btn.textContent = data.movedCount > 0 ? `Moved ${data.movedCount}` : "Up to date";
        await refreshAll();
      } else {
        btn.textContent = "Auto-Organize";
      }
    } catch {
      btn.textContent = "Auto-Organize";
    } finally {
      btn.disabled = false;
      setTimeout(() => { btn.textContent = "Auto-Organize"; }, 1800);
    }
  });
  $("btn-new-exp").addEventListener("click", () => { $("exp-name").value = ""; $("exp-universe").value = ""; openModal("modal-exp"); });
  $("btn-sidebar-new-exp").addEventListener("click", () => { $("exp-name").value = ""; $("exp-universe").value = ""; openModal("modal-exp"); });
  $("btn-clear-filter").addEventListener("click", () => {
    state.filterExp = null;
    state.filterPlace = null;
    renderSidebarTree();
    renderExperiencesView();
    populateSessionSelectors();
    updateBreadcrumb();
  });

  $("form-exp").addEventListener("submit", async (e) => {
    e.preventDefault();
    const res = await fetch("/api/experiences", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: $("exp-name").value.trim(),
        universeId: $("exp-universe").value.trim() || null,
      }),
    });
    if (res.ok) {
      closeModal("modal-exp");
      await refreshAll();
    }
  });

  $("form-place").addEventListener("submit", async (e) => {
    e.preventDefault();
    const expSlug = $("place-exp-slug").value;
    const res = await fetch(`/api/experiences/${encodeURIComponent(expSlug)}/places`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: $("place-name").value.trim(),
        placeId: $("place-id").value.trim() || null,
        defaults: {
          graphics: $("place-graphics").value,
          graphicsMode: "manual",
          hitchMs: Number.parseFloat($("place-hitch-ms").value) || 45,
          frames: Number.parseInt($("place-frames").value, 10) || 60,
          video: true,
        },
      }),
    });
    if (res.ok) {
      closeModal("modal-place");
      await refreshAll();
    }
  });

  $("cfg-exp").addEventListener("change", updateConfigPlaces);
  $("cfg-place").addEventListener("change", updateConfigPlaces);
  $("session-select").addEventListener("change", (e) => {
    state.selectedKey = null;
    void loadSession(e.target.value);
  });
  $("mem-session-select").addEventListener("change", (e) => {
    void loadMemory(e.target.value);
  });
  $("mem-ownership-filter")?.querySelectorAll("[data-owner]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.memoryOwnerFilter = btn.dataset.owner;
      $("mem-ownership-filter").querySelectorAll("[data-owner]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      renderMemoryTreemap();
    });
  });
  $("mode-switch")?.querySelectorAll("[data-role]").forEach((btn) => {
    btn.addEventListener("click", () => setRole(btn.dataset.role));
  });
  $("btn-mem-diff").addEventListener("click", async () => {
    const b = $("mem-diff-base").value;
    const c = $("mem-diff-cand").value;
    if (!b || !c) return;
    const res = await fetch(`/api/memory-diff?baseline=${encodeURIComponent(b)}&candidate=${encodeURIComponent(c)}`);
    const report = await res.json();
    const out = $("mem-diff-result");
    if (!res.ok) {
      out.textContent = report.error || "Memory diff failed.";
      return;
    }
    const rows = (report.categoryChanges || [])
      .slice(0, 6)
      .map((r) => `<tr><td class="mono small">${escapeHtml(r.label)}</td><td class="mono small">${r.baselineMb} → ${r.candidateMb} MB</td><td class="mono small ${r.deltaMb > 0 ? "delta-neg" : "delta-pos"}">${r.deltaMb > 0 ? "+" : ""}${r.deltaMb} MB</td></tr>`)
      .join("");
    out.innerHTML = `<div class="verdict-banner ${report.verdict === "IMPROVED" ? "IMPROVED" : report.verdict === "STABLE" ? "NO_CHANGE" : "INCONCLUSIVE_THERMAL"}"><span>${escapeHtml(report.verdict)}</span></div>
      <div>${(report.reasons || []).map((r) => escapeHtml(r)).join(" · ")}</div>
      ${rows ? `<table class="data-table" style="margin-top:8px;"><tbody>${rows}</tbody></table>` : ""}`;
  });
  $("input-import-server-dump").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const html = await file.text();
    const res = await fetch("/api/import-dump", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html, role: "server", label: file.name.replace(/\.html$/i, "") }),
    });
    if (res.ok) {
      const out = await res.json();
      setRole(out.flags?.role === "client" ? "client" : "server");
      await refreshAll();
      setView("memory");
      if ($("mem-session-select")) $("mem-session-select").value = out.sessionId;
      await loadMemory(out.sessionId);
    }
    e.target.value = "";
  });
  $("input-import-assets").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    const sid = $("mem-session-select").value;
    if (!file || !sid) return;
    const doc = JSON.parse(await file.text());
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/asset-census`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(doc),
    });
    if (res.ok) await loadMemory(sid);
    e.target.value = "";
  });
  $("preset-select").addEventListener("change", (e) => {
    state.activePreset = e.target.value;
    const sid = $("session-select").value;
    if (sid) void loadSession(sid);
  });
  $("btn-new-preset").addEventListener("click", () => {
    $("preset-name").value = "";
    openModal("modal-preset");
  });
  $("form-preset").addEventListener("submit", async (e) => {
    e.preventDefault();
    const res = await fetch("/api/presets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: $("preset-name").value.trim(),
        minFpsAvg: Number($("preset-fps-avg").value),
        minFpsLow1Pct: Number($("preset-fps-low").value),
        maxGpuMs: Number($("preset-gpu-ms").value),
        maxHitchMs: Number($("preset-hitch-ms").value),
        maxHitchesPerMin: Number($("preset-hitch-rate").value),
        maxTempC: Number($("preset-temp").value),
      }),
    });
    if (res.ok) {
      const created = await res.json();
      state.activePreset = created.slug;
      closeModal("modal-preset");
      await refreshAll();
    }
  });
  $("btn-mode-clusters").addEventListener("click", () => { state.listMode = "clusters"; updateModeButtons(); renderHitchList(); });
  $("btn-mode-timeline").addEventListener("click", () => { state.listMode = "timeline"; updateModeButtons(); renderHitchList(); });
  $("btn-expand-viewer").addEventListener("click", () => {
    const expanded = $("inspector-viewer-wrap").classList.toggle("expanded");
    $("btn-expand-viewer").textContent = expanded ? "Compact Height" : "Expand Height";
    if (flameGraph) flameGraph.resize();
  });
  $("fg-renderer-switch")?.querySelectorAll("[data-renderer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.rendererMode = btn.dataset.renderer;
      void applyRendererMode();
    });
  });
  $("fg-search")?.addEventListener("input", (e) => {
    if (flameGraph) flameGraph.setSearch(e.target.value);
  });
  $("fg-btn-peak")?.addEventListener("click", () => {
    if (flameGraph) flameGraph.jumpToPeak();
  });
  $("fg-btn-reset")?.addEventListener("click", () => {
    if (flameGraph) flameGraph.resetZoom();
  });
  $("btn-reparse").addEventListener("click", async () => {
    const id = $("session-select").value;
    if (!id) return;
    await fetch(`/api/sessions/${encodeURIComponent(id)}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reparse: true }),
    });
    state.selectedKey = null;
    await loadSession(id);
  });
  $("btn-run-diff").addEventListener("click", () => void runDiff());

  $("btn-capture").addEventListener("click", async () => {
    setView("live");
    appendLog("Requesting MicroProfiler capture…");
    const res = await fetch("/api/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(getRunConfig()),
    });
    const out = await res.json();
    if (!res.ok) {
      appendLog(`Capture failed: ${out.error}`, "fail");
      return;
    }
    appendLog(out.queuedInWatch ? `Bookmark queued in ${out.queuedInWatch}` : `Captured ${out.hitchId} -> ${out.sessionId}`, "pass");
    if (!out.queuedInWatch) await refreshAll();
  });

  $("btn-watch-toggle").addEventListener("click", async () => {
    setView("live");
    if (state.watching) {
      await fetch("/api/watch/stop", { method: "POST" });
    } else {
      const res = await fetch("/api/watch/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(getRunConfig()),
      });
      const out = await res.json();
      if (!res.ok) {
        $("watch-state-label").textContent = "Idle";
        appendLog(`Could not start watch: ${out.error}`, "fail");
      }
    }
  });

  drawSparkline("chart-framems", [], { min: 0, minTop: 60, guides: [16.7, 33.3], color: "var(--accent)", fill: "var(--accent-fill)" });
  drawSparkline("chart-temp", [], { min: 20, minTop: 48, guides: [38, 42], color: "var(--status-pass)", fill: "var(--accent-fill)" });

  connectWatchEvents();
  void refreshDoctor();
  void refreshAll();

  // Optional LAB PerfAgent bridge status polling (only active when A/B Workbench is visible)
  async function refreshBridge() {
    try {
      const res = await fetch("/api/bridge/status");
      if (!res.ok) return;
      const st = await res.json();
      const pill = $("bridge-status-pill");
      pill.textContent = st.connected ? `Connected (${st.clientId || "LAB"})` : "Bridge Disconnected";
      pill.className = `pill ${st.connected ? "pass" : ""}`;

      // Update Server Mode live telemetry strip
      const srvPill = $("srv-bridge-pill");
      if (srvPill) {
        srvPill.textContent = st.connected ? `LAB Telemetry: Live (${st.clientId || "LAB"})` : "LAB Telemetry: Disconnected";
        srvPill.className = `pill ${st.connected ? "pass" : ""}`;
      }
      const stats = st.stats || {};
      if ($("srv-kpi-hz")) $("srv-kpi-hz").textContent = stats.serverHeartbeatHz != null ? `${stats.serverHeartbeatHz} Hz` : "—";
      if ($("srv-kpi-physics")) $("srv-kpi-physics").textContent = stats.physicsFps != null ? `${stats.physicsFps}` : "—";
      if ($("srv-kpi-ram")) $("srv-kpi-ram").textContent = stats.serverMemoryMb != null ? `${stats.serverMemoryMb} MB` : "—";
      if ($("srv-kpi-players")) $("srv-kpi-players").textContent = stats.playerCount != null ? `${stats.playerCount}` : "—";
      if ($("srv-kpi-netsend")) $("srv-kpi-netsend").textContent = stats.dataSendKbps != null ? `${stats.dataSendKbps} Kbps` : "—";

      const wrap = $("bridge-toggles");
      const entries = Object.entries(st.toggles || {});
      if (!st.connected || entries.length === 0) return;
      wrap.innerHTML = entries
        .map(
          ([name, value]) => `
          <div class="place-row">
            <div class="place-info">
              <div class="place-name mono">${escapeHtml(name)}</div>
              <div class="place-metrics">Current: ${escapeHtml(JSON.stringify(value))}</div>
            </div>
            <button class="btn ${value ? "btn-primary" : "btn-secondary"}" type="button" data-toggle-name="${escapeHtml(name)}" data-toggle-val="${escapeHtml(JSON.stringify(!value))}">
              ${value ? "ON" : "OFF"}
            </button>
          </div>`,
        )
        .join("");
      wrap.querySelectorAll("[data-toggle-name]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const name = btn.dataset.toggleName;
          const value = JSON.parse(btn.dataset.toggleVal);
          await fetch("/api/bridge/toggle", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, value }),
          });
          void refreshBridge();
        });
      });
    } catch {
      // ignore offline
    }
  }

  $("bridge-endpoint-url").textContent = `${location.origin}/api/bridge/heartbeat`;
  $("btn-bench-run").addEventListener("click", async () => {
    const out = $("bench-result");
    out.classList.remove("hidden");
    out.innerHTML = `<div class="empty-state">Running 3-window baseline sandwich (baseline → test → baseline)…</div>`;
    const res = await fetch("/api/bench", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ windowSec: 10 }),
    });
    const report = await res.json();
    if (!res.ok) {
      out.innerHTML = `<div class="empty-state">${escapeHtml(report.error || "Benchmark failed")}</div>`;
      return;
    }
    out.innerHTML = `
      <div class="verdict-banner ${escapeHtml(report.verdict)}">
        <span>BENCH VERDICT: ${escapeHtml(report.verdict)}</span>
        <span class="small">Noise floor: ${report.noiseFloorFps ?? "—"} FPS · Drift: ${report.baselineDriftPct ?? "—"}%</span>
      </div>
      <ul>${(report.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
    `;
  });

  setInterval(() => {
    if (state.view === "workbench" || (state.view === "live" && state.role === "server")) void refreshBridge();
  }, 2500);
})();
