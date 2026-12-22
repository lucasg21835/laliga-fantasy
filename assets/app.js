/* ==========================================================================
   LaLiga Fantasy — Lógica de visualización completa (solo lee ./datos.json)
   ========================================================================== */

(() => {
  "use strict";

  const PALETTE = [
    "#ff4b44", // coral LaLiga
    "#38bdf8", // azul cielo
    "#22c55e", // verde esmeralda
    "#f59e0b", // ámbar oro
    "#a855f7", // violeta
    "#ec4899", // rosa vibrante
    "#14b8a6", // turquesa
    "#f97316", // naranja
    "#84cc16", // lima
    "#6366f1", // índigo
    "#eab308", // amarillo
    "#06b6d4", // cian
  ];

  // Reglas económicas por jornada (en céntimos para evitar errores decimales)
  const FINES_CONFIG = {
    firstPayableWeek: 4, // J1-J3 fueron de iniciación (no se cuentan)
    lastCents: 150, // Último clasificado: 1,50 €
    secondLastCents: 50, // Segundo más bajo: 0,50 €
    inactiveFromWeekById: {
      "37291780": 8, // ALEXSZ___
    },
    inactiveFromWeekByPrefix: {
      ALEXSZ: 8,
    },
  };

  const state = {
    data: null,
    colors: {},
    formMap: {},
    selectedJornada: null,
    finesManagerFilter: "todos",
    finesResult: null,
    h2hA: null,
    h2hB: null,
    marketTypeFilter: "todos",
    marketManagerFilter: "todos",
    marketLimit: 12,
    sortKey: "puntos_totales",
    sortAsc: false,
    chartMode: "acumulados",
    efficiencyMode: "temporada", // 'temporada' | 'jornada'
    visibleManagers: new Set(),
    countdownInterval: null,
    charts: {
      evolucion: null,
      valor: null,
      jornada: null,
      eficiencia: null,
      h2h: null,
    },
  };

  // ---------- Formateadores ----------
  const fmtInt = (n) => new Intl.NumberFormat("es-ES").format(Math.round(Number(n) || 0));

  const fmtDec = (n, digits = 1) =>
    Number(n || 0).toLocaleString("es-ES", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });

  const fmtEuros = (cents) =>
    `${(cents / 100).toLocaleString("es-ES", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} €`;

  const fmtMillones = (euros) => {
    const val = Number(euros) || 0;
    const millones = val / 1_000_000;
    return `${millones.toLocaleString("es-ES", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} M€`;
  };

  const fmtFecha = (iso) => {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString("es-ES", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const fmtFechaCorta = (iso) => {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString("es-ES", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const getInitials = (name) => {
    const parts = String(name || "?").trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || "?").slice(0, 2).toUpperCase();
  };

  const escapeHtml = (str) =>
    String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function getInactiveFromWeek(team) {
    const byId = FINES_CONFIG.inactiveFromWeekById[String(team.equipo_id)];
    if (byId) return byId;
    const upper = String(team.manager || "").trim().toUpperCase();
    for (const [prefix, week] of Object.entries(FINES_CONFIG.inactiveFromWeekByPrefix)) {
      if (upper.startsWith(prefix.toUpperCase())) return week;
    }
    return null;
  }

  function isManagerActive(team) {
    return !getInactiveFromWeek(team);
  }

  function renderAvatarHtml(team, sizeStyle = "") {
    const color = state.colors[team.equipo_id] || "#38bdf8";
    const hasCustomAvatar = team.avatar && !team.avatar.includes("default.png");
    const inner = hasCustomAvatar
      ? `<img src="${escapeHtml(team.avatar)}" alt="${escapeHtml(team.manager)}" loading="lazy" />`
      : escapeHtml(getInitials(team.manager));
    return `<span class="avatar" style="background:${color}22; border-color:${color}; color:${color};${sizeStyle}">${inner}</span>`;
  }

  // ---------- Idea 1: Estado de forma (últimas 5 jornadas) ----------
  function computeFormMap(clasificacion, jornadas) {
    const recentWeeks = jornadas.slice(-5);
    const map = {};
    clasificacion.forEach((team) => {
      const scores = recentWeeks.map((j) => Number(team.puntos_por_jornada?.[String(j)] ?? 0));
      const avgRecent = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
      const seasonAvg = Number(team.media_por_jornada || 0);
      const diff = avgRecent - seasonAvg;
      let status = "steady";
      let icon = "➡️";
      if (!isManagerActive(team)) {
        status = "cold";
        icon = "⏸️";
      } else if (diff >= 5) {
        status = "hot";
        icon = "🔥";
      } else if (diff <= -5) {
        status = "cold";
        icon = "❄️";
      }
      map[team.equipo_id] = {
        avgRecent: Number(avgRecent.toFixed(1)),
        diff: Number(diff.toFixed(1)),
        status,
        icon,
        scores,
        weeks: recentWeeks,
      };
    });
    return map;
  }

  // ---------- Cálculo de posiciones por jornada ----------
  function computePositionsByWeek(clasificacion, jornadas) {
    const posByManager = {};
    clasificacion.forEach((t) => {
      posByManager[t.equipo_id] = {};
    });

    jornadas.forEach((j) => {
      const key = String(j);
      const ranked = [...clasificacion].sort((a, b) => {
        const pa = a.puntos_acumulados?.[key] ?? 0;
        const pb = b.puntos_acumulados?.[key] ?? 0;
        if (pb !== pa) return pb - pa;
        return a.posicion - b.posicion;
      });
      ranked.forEach((team, idx) => {
        posByManager[team.equipo_id][key] = idx + 1;
      });
    });

    return posByManager;
  }

  // ---------- Idea 7: Cuenta atrás hasta la próxima jornada ----------
  function initCountdown() {
    const info = state.data.meta?.proxima_jornada;
    const card = document.getElementById("countdown-card");
    if (!info || (!info.apertura_iso && !info.en_vivo)) {
      card.classList.add("hidden");
      return;
    }

    const labelEl = document.getElementById("countdown-label");
    const timerEl = document.getElementById("countdown-timer");
    const dateEl = document.getElementById("countdown-date");
    const jNum = info.numero || (state.data.meta.ultima_jornada + 1);

    card.classList.remove("hidden");

    const update = () => {
      const now = Date.now();
      const openTs = info.apertura_iso ? new Date(info.apertura_iso).getTime() : NaN;
      const closeTs = info.cierre_iso ? new Date(info.cierre_iso).getTime() : NaN;

      if (info.en_vivo || (!Number.isNaN(openTs) && now >= openTs && (!Number.isNaN(closeTs) ? now < closeTs : true))) {
        card.classList.add("is-live");
        labelEl.textContent = `🔴 Jornada ${jNum} en juego`;
        timerEl.textContent = "Alineaciones cerradas";
        dateEl.textContent = !Number.isNaN(closeTs) ? `Cierra: ${fmtFechaCorta(info.cierre_iso)}` : "Partidos en curso";
        return;
      }

      if (!Number.isNaN(openTs) && openTs > now) {
        card.classList.remove("is-live");
        const diffSec = Math.floor((openTs - now) / 1000);
        const days = Math.floor(diffSec / 86400);
        const hours = Math.floor((diffSec % 86400) / 3600);
        const mins = Math.floor((diffSec % 3600) / 60);
        const secs = diffSec % 60;
        const pad = (v) => String(v).padStart(2, "0");

        labelEl.textContent = `⏳ Inicio Jornada ${jNum}`;
        timerEl.textContent = days > 0
          ? `${days}d ${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`
          : `${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`;
        dateEl.textContent = fmtFechaCorta(info.apertura_iso);
      } else {
        card.classList.remove("is-live");
        labelEl.textContent = `📅 Jornada ${jNum}`;
        timerEl.textContent = "Pendiente de actualización";
        dateEl.textContent = info.apertura_iso ? fmtFechaCorta(info.apertura_iso) : "";
      }
    };

    update();
    if (state.countdownInterval) clearInterval(state.countdownInterval);
    state.countdownInterval = setInterval(update, 1000);
  }

  // ---------- Idea 5: Resumen listo para WhatsApp ----------
  function buildWhatsAppSummary() {
    const { meta, jornadas, clasificacion } = state.data;
    const ultimaJ = meta.ultima_jornada || (jornadas.length ? jornadas[jornadas.length - 1] : 0);
    const lastKey = String(ultimaJ);
    const ordered = [...clasificacion].sort((a, b) => a.posicion - b.posicion);

    const orderedLast = [...clasificacion].sort(
      (a, b) => (b.puntos_por_jornada?.[lastKey] ?? 0) - (a.puntos_por_jornada?.[lastKey] ?? 0)
    );
    const mvp = orderedLast[0];
    const mvpPts = mvp?.puntos_por_jornada?.[lastKey] ?? 0;

    const finesLast = state.finesResult?.weeklyBreakdown?.find((w) => w.jornada === Number(ultimaJ));
    const lastPayersTxt = finesLast?.lastPayers?.length
      ? finesLast.lastPayers.map((p) => `${p.team.manager} (${p.pts} pts)`).join(" y ")
      : "—";
    const secondPayersTxt = finesLast?.secondPayers?.length
      ? finesLast.secondPayers.map((p) => `${p.team.manager} (${p.pts} pts)`).join(" y ")
      : "—";

    const medals = ["🥇", "🥈", "🥉"];
    const podioLines = ordered.slice(0, 3).map(
      (t, i) => `${medals[i]} ${t.manager}: *${fmtInt(t.puntos_totales)} pts* (J${ultimaJ}: ${t.puntos_por_jornada?.[lastKey] ?? 0})`
    );

    const webUrl = window.location.hostname.includes("github.io")
      ? window.location.href.split("?")[0]
      : "https://lucasg21835.github.io/laliga-fantasy/";

    return [
      `⚽ *${meta.liga_nombre}* — Resumen Jornada ${ultimaJ}`,
      "",
      "🏆 *Podio actual:*",
      ...podioLines,
      "",
      `🔥 *MVP de la J${ultimaJ}:* ${mvp?.manager || "—"} (${mvpPts} pts)`,
      "",
      `💸 *Multas de la J${ultimaJ}:*`,
      `• 1,50 € → ${lastPayersTxt}`,
      `• 0,50 € → ${secondPayersTxt}`,
      `💰 *Bote acumulado:* ${fmtEuros(state.finesResult?.grandTotalCents || 0)}`,
      "",
      `📊 Clasificación y gráficas: ${webUrl}`,
    ].join("\n");
  }

  function bindWhatsAppButton() {
    const btn = document.getElementById("btn-whatsapp");
    const txt = document.getElementById("btn-whatsapp-text");
    btn.addEventListener("click", async () => {
      const msg = buildWhatsAppSummary();
      try {
        await navigator.clipboard.writeText(msg);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = msg;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      btn.classList.add("copied");
      txt.textContent = "✅ ¡Copiado! Pégalo en WhatsApp";
      setTimeout(() => {
        btn.classList.remove("copied");
        txt.textContent = "Copiar resumen WhatsApp";
      }, 2600);
    });
  }

  // ---------- Render: Header & KPIs ----------
  function renderHeaderAndKpis() {
    const { meta, jornadas, clasificacion } = state.data;
    const ultimaJ = meta.ultima_jornada || (jornadas.length ? jornadas[jornadas.length - 1] : 0);

    document.title = `${meta.liga_nombre} — LaLiga Fantasy`;
    document.getElementById("liga-nombre").textContent = meta.liga_nombre || "Mi Liga Fantasy";
    document.getElementById("meta-jornada").textContent = ultimaJ ? `Jornada ${ultimaJ}` : "Sin jornadas";
    document.getElementById("meta-participantes").textContent = `${clasificacion.length} participantes`;
    document.getElementById("meta-actualizado").textContent = `Actualizado: ${fmtFecha(meta.actualizado_en)}`;

    if (!clasificacion.length) return;

    const orderedByPts = [...clasificacion].sort((a, b) => b.puntos_totales - a.puntos_totales);
    const lider = orderedByPts[0];
    const segundo = orderedByPts[1];
    document.getElementById("kpi-lider-nombre").textContent = lider.manager;
    const diffText = segundo ? ` (+${fmtInt(lider.puntos_totales - segundo.puntos_totales)} sobre ${segundo.manager})` : "";
    document.getElementById("kpi-lider-sub").textContent = `${fmtInt(lider.puntos_totales)} pts${diffText}`;

    const lastKey = String(ultimaJ);
    const orderedLast = [...clasificacion].sort(
      (a, b) => (b.puntos_por_jornada?.[lastKey] ?? b.puntos_ultima_jornada ?? 0) - (a.puntos_por_jornada?.[lastKey] ?? a.puntos_ultima_jornada ?? 0)
    );
    const mvp = orderedLast[0];
    const mvpPts = mvp.puntos_por_jornada?.[lastKey] ?? mvp.puntos_ultima_jornada ?? 0;
    document.getElementById("kpi-mvp-nombre").textContent = mvp.manager;
    document.getElementById("kpi-mvp-sub").textContent = `${fmtInt(mvpPts)} pts en la J${ultimaJ}`;

    const orderedVal = [...clasificacion].sort((a, b) => b.valor_plantilla - a.valor_plantilla);
    const rico = orderedVal[0];
    document.getElementById("kpi-valor-nombre").textContent = rico.manager;
    document.getElementById("kpi-valor-sub").textContent = fmtMillones(rico.valor_plantilla);

    let recordPts = -Infinity;
    let recordManager = "—";
    let recordJ = "";
    clasificacion.forEach((team) => {
      jornadas.forEach((j) => {
        const pts = team.puntos_por_jornada?.[String(j)];
        if (typeof pts === "number" && pts > recordPts) {
          recordPts = pts;
          recordManager = team.manager;
          recordJ = j;
        }
      });
    });
    document.getElementById("kpi-record-nombre").textContent = recordManager;
    document.getElementById("kpi-record-sub").textContent =
      recordPts > -Infinity ? `${fmtInt(recordPts)} pts en la J${recordJ}` : "Sin datos";
  }

  // ---------- Render: Selector de jornada ----------
  function populateJornadaSelector() {
    const select = document.getElementById("selector-jornada");
    const jornadas = [...state.data.jornadas].reverse();
    select.innerHTML = "";

    if (!jornadas.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Sin jornadas";
      select.appendChild(opt);
      state.selectedJornada = null;
      return;
    }

    jornadas.forEach((j, idx) => {
      const opt = document.createElement("option");
      opt.value = String(j);
      opt.textContent = idx === 0 ? `Jornada ${j} (última)` : `Jornada ${j}`;
      select.appendChild(opt);
    });

    state.selectedJornada = String(jornadas[0]);
    select.value = state.selectedJornada;

    select.addEventListener("change", () => {
      state.selectedJornada = select.value;
      renderTable();
      renderJornadaBarChart();
      renderEfficiencyChart();
    });
  }

  // ---------- Render: Tabla de clasificación ----------
  function renderTable() {
    const tbody = document.getElementById("tabla-clasificacion");
    const thJornada = document.getElementById("th-jornada");
    const jKey = state.selectedJornada;
    thJornada.textContent = jKey ? `J${jKey}` : "Jornada";

    const list = [...state.data.clasificacion];
    const maxPts = Math.max(...list.map((t) => t.puntos_totales), 0);
    const maxVal = Math.max(...list.map((t) => t.valor_plantilla), 1);
    const maxJ = jKey ? Math.max(...list.map((t) => t.puntos_por_jornada?.[jKey] ?? 0), 0) : 0;

    list.sort((a, b) => {
      let va;
      let vb;
      if (state.sortKey === "jornada_sel") {
        va = jKey ? (a.puntos_por_jornada?.[jKey] ?? 0) : 0;
        vb = jKey ? (b.puntos_por_jornada?.[jKey] ?? 0) : 0;
      } else if (state.sortKey === "forma_reciente") {
        va = state.formMap[a.equipo_id]?.avgRecent ?? 0;
        vb = state.formMap[b.equipo_id]?.avgRecent ?? 0;
      } else {
        va = a[state.sortKey] ?? 0;
        vb = b[state.sortKey] ?? 0;
      }
      if (va === vb) return a.posicion - b.posicion;
      return state.sortAsc ? va - vb : vb - va;
    });

    tbody.innerHTML = list
      .map((team) => {
        const posClass =
          team.posicion === 1 ? "pos-1" : team.posicion === 2 ? "pos-2" : team.posicion === 3 ? "pos-3" : "";

        let trendHtml = '<span class="trend trend-flat" title="Sin cambios">—</span>';
        if (team.cambio_posicion > 0) {
          trendHtml = `<span class="trend trend-up" title="Subió ${team.cambio_posicion}">▲${team.cambio_posicion}</span>`;
        } else if (team.cambio_posicion < 0) {
          trendHtml = `<span class="trend trend-down" title="Bajó ${Math.abs(team.cambio_posicion)}">▼${Math.abs(team.cambio_posicion)}</span>`;
        }

        const gap = maxPts - team.puntos_totales;
        const gapText = gap === 0 ? "Líder" : `-${fmtInt(gap)} pts del líder`;

        const jPts = jKey ? (team.puntos_por_jornada?.[jKey] ?? 0) : 0;
        const jBadgeClass = jPts > 0 && jPts === maxJ ? "mvp" : jPts === 0 ? "zero" : "";

        const form = state.formMap[team.equipo_id];
        const formTooltip = form
          ? `Últimas ${form.weeks.length} jornadas (${form.weeks.map((w, i) => `J${w}: ${form.scores[i]}`).join(" · ")})`
          : "";
        const formCls = form ? `form-${form.status}` : "form-steady";
        const formText = form ? `${form.icon} ${fmtDec(form.avgRecent, 1)}` : "—";

        const pctVal = Math.max(3, Math.round((team.valor_plantilla / maxVal) * 100));
        const numJug = team.num_jugadores ?? team.plantilla?.length ?? 0;

        return `
          <tr class="clickable-row" data-team-id="${escapeHtml(team.equipo_id)}" title="Pulsa para ver la plantilla de ${escapeHtml(team.manager)}">
            <td class="col-pos">
              <div class="pos-wrap">
                <span class="pos-badge ${posClass}">${team.posicion}</span>
                ${trendHtml}
              </div>
            </td>
            <td>
              <div class="manager-cell">
                ${renderAvatarHtml(team)}
                <div class="manager-info">
                  <span class="manager-name">${escapeHtml(team.manager)}<span class="squad-hint">👕 ${numJug}</span></span>
                  <span class="manager-gap">${gapText}</span>
                </div>
              </div>
            </td>
            <td class="col-num"><span class="pts-total">${fmtInt(team.puntos_totales)}</span></td>
            <td class="col-num"><span class="pts-jornada ${jBadgeClass}">${fmtInt(jPts)}</span></td>
            <td class="col-num">
              <span class="form-pill ${formCls}" title="${escapeHtml(formTooltip)}">${formText}</span>
            </td>
            <td class="col-num hide-sm">${fmtDec(team.media_por_jornada, 1)}</td>
            <td class="col-num hide-sm">${fmtInt(team.mejor_jornada || 0)}</td>
            <td class="col-num">
              <div class="value-cell">
                <span class="value-amount">${fmtMillones(team.valor_plantilla)}</span>
                <div class="value-bar-track" aria-hidden="true">
                  <div class="value-bar-fill" style="width:${pctVal}%"></div>
                </div>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    // Idea 8: abrir modal de plantilla al hacer clic en cualquier fila
    tbody.querySelectorAll("tr.clickable-row").forEach((tr) => {
      tr.addEventListener("click", () => {
        const tid = tr.dataset.teamId;
        const found = state.data.clasificacion.find((t) => String(t.equipo_id) === String(tid));
        if (found) openSquadModal(found);
      });
    });
  }

  function bindTableSorting() {
    const headers = document.querySelectorAll(".standings-table th.sortable");
    headers.forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.dataset.sort;
        if (state.sortKey === key) {
          state.sortAsc = !state.sortAsc;
        } else {
          state.sortKey = key;
          state.sortAsc = key === "posicion";
        }
        headers.forEach((h) => h.classList.remove("active-sort", "asc"));
        th.classList.add("active-sort");
        if (state.sortAsc) th.classList.add("asc");
        renderTable();
      });
    });
  }

  // ---------- Idea 8: Modal de Plantilla ----------
  function openSquadModal(team) {
    const modal = document.getElementById("squad-modal");
    const color = state.colors[team.equipo_id] || "#38bdf8";

    const av = document.getElementById("modal-avatar");
    av.style.background = `${color}22`;
    av.style.borderColor = color;
    av.style.color = color;
    av.textContent = getInitials(team.manager);

    document.getElementById("modal-manager-name").textContent = team.manager;
    document.getElementById("modal-manager-meta").textContent =
      `${team.posicion}º en la liga · ${fmtInt(team.puntos_totales)} pts · Valor: ${fmtMillones(team.valor_plantilla)}`;

    const players = Array.isArray(team.plantilla) ? team.plantilla : [];
    const form = state.formMap[team.equipo_id];
    const totalClausulas = players.reduce((acc, p) => acc + (Number(p.clausula) || 0), 0);
    const fineRec = state.finesResult?.summaryList?.find((r) => r.team.equipo_id === team.equipo_id);

    document.getElementById("modal-summary-pills").innerHTML = `
      <span class="badge-pill">👕 ${players.length} jugadores</span>
      <span class="badge-pill">Media: ${fmtDec(team.media_por_jornada, 1)} pts/J</span>
      <span class="badge-pill">Forma 5J: ${form ? `${form.icon} ${fmtDec(form.avgRecent, 1)}` : "—"}</span>
      <span class="badge-pill">Cláusulas: ${fmtMillones(totalClausulas)}</span>
      <span class="badge-pill">💸 Bote: ${fmtEuros(fineRec?.totalCents || 0)}</span>
    `;

    const listEl = document.getElementById("modal-players-list");
    if (!players.length) {
      listEl.innerHTML = `<div class="loading-cell">No hay jugadores registrados en esta plantilla.</div>`;
    } else {
      const statusIcon = (st) => {
        if (st === "injured") return ' <span title="Lesionado">🚑</span>';
        if (st === "doubtful") return ' <span title="Duda">⚠️</span>';
        if (st === "suspended") return ' <span title="Sancionado">🟥</span>';
        return "";
      };

      listEl.innerHTML = players
        .map((p) => {
          const thumb = p.imagen
            ? `<img class="player-thumb player-thumb-sm" src="${escapeHtml(p.imagen)}" alt="${escapeHtml(p.nombre)}" loading="lazy" />`
            : `<span class="player-thumb player-thumb-sm" style="display:inline-flex;align-items:center;justify-content:center;font-size:0.8rem;">⚽</span>`;
          const pos = escapeHtml(p.posicion || "JUG");
          const clausulaTxt = p.clausula > 0 ? ` · Cláusula: ${fmtMillones(p.clausula)}` : "";

          return `
            <div class="squad-player-row">
              <div class="squad-player-left">
                ${thumb}
                <div>
                  <div class="squad-player-name">
                    <span class="pos-chip pos-${pos}">${pos}</span>${escapeHtml(p.nombre)}${statusIcon(p.estado)}
                  </div>
                  <div class="squad-player-sub">Valor: ${fmtMillones(p.valor)}${clausulaTxt}</div>
                </div>
              </div>
              <div class="squad-player-right">
                <div class="squad-player-pts">${fmtInt(p.puntos)} pts</div>
                <div class="squad-player-val">Media ${fmtDec(p.media, 1)}</div>
              </div>
            </div>
          `;
        })
        .join("");
    }

    modal.classList.remove("hidden");
    document.body.classList.add("modal-open");
  }

  function closeSquadModal() {
    document.getElementById("squad-modal").classList.add("hidden");
    document.body.classList.remove("modal-open");
  }

  function bindModalEvents() {
    document.getElementById("modal-close").addEventListener("click", closeSquadModal);
    document.getElementById("squad-modal").addEventListener("click", (ev) => {
      if (ev.target.id === "squad-modal") closeSquadModal();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") closeSquadModal();
    });
  }

  // ---------- Chips de mánagers para evolución ----------
  function renderManagerChips() {
    const container = document.getElementById("manager-chips");
    container.innerHTML = "";

    state.data.clasificacion.forEach((team) => {
      const color = state.colors[team.equipo_id];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "manager-chip";
      btn.dataset.id = team.equipo_id;
      btn.innerHTML = `<span class="chip-dot" style="background:${color}"></span>${escapeHtml(team.manager)}`;

      btn.addEventListener("click", () => {
        if (state.visibleManagers.has(team.equipo_id)) {
          if (state.visibleManagers.size > 1) state.visibleManagers.delete(team.equipo_id);
        } else {
          state.visibleManagers.add(team.equipo_id);
        }
        syncChipStyles();
        renderEvolutionChart();
      });

      container.appendChild(btn);
    });

    document.getElementById("btn-todos").addEventListener("click", () => {
      state.data.clasificacion.forEach((t) => state.visibleManagers.add(t.equipo_id));
      syncChipStyles();
      renderEvolutionChart();
    });

    document.getElementById("btn-top3").addEventListener("click", () => {
      state.visibleManagers.clear();
      state.data.clasificacion.slice(0, 3).forEach((t) => state.visibleManagers.add(t.equipo_id));
      syncChipStyles();
      renderEvolutionChart();
    });

    syncChipStyles();
  }

  function syncChipStyles() {
    document.querySelectorAll(".manager-chip").forEach((chip) => {
      const active = state.visibleManagers.has(chip.dataset.id);
      chip.classList.toggle("inactive", !active);
      chip.setAttribute("aria-pressed", String(active));
    });
  }

  // ---------- Gráfica 1: Evolución por jornada ----------
  function renderEvolutionChart() {
    const ctx = document.getElementById("chart-evolucion").getContext("2d");
    const { jornadas, clasificacion } = state.data;
    const labels = jornadas.map((j) => `J${j}`);
    const positionsMap = state.chartMode === "posicion" ? computePositionsByWeek(clasificacion, jornadas) : null;

    const subtitleEl = document.getElementById("subtitulo-evolucion");
    if (state.chartMode === "acumulados") {
      subtitleEl.textContent = "Carrera por el título: puntos acumulados de cada mánager";
    } else if (state.chartMode === "jornada") {
      subtitleEl.textContent = "Puntos conseguidos en cada jornada individual";
    } else {
      subtitleEl.textContent = "Evolución del puesto en la clasificación jornada a jornada";
    }

    const datasets = clasificacion
      .filter((team) => state.visibleManagers.has(team.equipo_id))
      .map((team) => {
        const color = state.colors[team.equipo_id];
        const values = jornadas.map((j) => {
          const key = String(j);
          if (state.chartMode === "acumulados") return team.puntos_acumulados?.[key] ?? 0;
          if (state.chartMode === "jornada") return team.puntos_por_jornada?.[key] ?? 0;
          return positionsMap[team.equipo_id][key];
        });

        return {
          label: team.manager,
          data: values,
          borderColor: color,
          backgroundColor: color + "26",
          borderWidth: 2.6,
          pointRadius: jornadas.length > 20 ? 2 : 3.5,
          pointHoverRadius: 6,
          pointBackgroundColor: color,
          pointBorderColor: "#0f172a",
          pointBorderWidth: 1.5,
          tension: state.chartMode === "posicion" ? 0.2 : 0.3,
          fill: false,
        };
      });

    if (state.charts.evolucion) state.charts.evolucion.destroy();

    const isPosition = state.chartMode === "posicion";

    state.charts.evolucion = new Chart(ctx, {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "rgba(9, 13, 22, 0.94)",
            borderColor: "rgba(148, 163, 184, 0.25)",
            borderWidth: 1,
            padding: 12,
            titleColor: "#f8fafc",
            bodyColor: "#e2e8f0",
            itemSort: (a, b) => (isPosition ? a.raw - b.raw : b.raw - a.raw),
            callbacks: {
              label: (context) => {
                const v = context.raw;
                return isPosition
                  ? ` ${context.dataset.label}: ${v}º puesto`
                  : ` ${context.dataset.label}: ${fmtInt(v)} pts`;
              },
            },
          },
        },
        scales: {
          x: {
            grid: { color: "rgba(148, 163, 184, 0.08)" },
            ticks: { color: "#94a3b8", font: { size: 11 } },
          },
          y: {
            reverse: isPosition,
            min: isPosition ? 1 : undefined,
            max: isPosition ? clasificacion.length : undefined,
            grid: { color: "rgba(148, 163, 184, 0.09)" },
            ticks: {
              color: "#94a3b8",
              autoSkip: !isPosition,
              stepSize: isPosition ? 1 : undefined,
              precision: 0,
              callback: (value) => (isPosition ? `${value}º` : `${value}`),
            },
          },
        },
      },
    });
  }

  function bindModeButtons() {
    const buttons = document.querySelectorAll('.segmented-control:not(#market-type-filter):not(#efficiency-mode-control) .seg-btn');
    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.chartMode = btn.dataset.mode;
        buttons.forEach((b) => {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        renderEvolutionChart();
      });
    });

    const effBtns = document.querySelectorAll("#efficiency-mode-control .seg-btn");
    effBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.efficiencyMode = btn.dataset.effMode;
        effBtns.forEach((b) => {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        renderEfficiencyChart();
      });
    });
  }

  // ---------- Gráfica 2: Valor de plantilla ----------
  function renderValueChart() {
    const ctx = document.getElementById("chart-valor").getContext("2d");
    const sorted = [...state.data.clasificacion].sort((a, b) => b.valor_plantilla - a.valor_plantilla);

    if (state.charts.valor) state.charts.valor.destroy();

    state.charts.valor = new Chart(ctx, {
      type: "bar",
      data: {
        labels: sorted.map((t) => t.manager),
        datasets: [
          {
            label: "Valor (M€)",
            data: sorted.map((t) => Number((t.valor_plantilla / 1_000_000).toFixed(2))),
            backgroundColor: sorted.map((t) => state.colors[t.equipo_id] + "cc"),
            borderColor: sorted.map((t) => state.colors[t.equipo_id]),
            borderWidth: 1.5,
            borderRadius: 8,
            borderSkipped: false,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "rgba(9, 13, 22, 0.94)",
            borderColor: "rgba(148, 163, 184, 0.25)",
            borderWidth: 1,
            padding: 10,
            callbacks: {
              label: (context) => {
                const raw = sorted[context.dataIndex].valor_plantilla;
                return ` ${fmtMillones(raw)} (${fmtInt(raw)} €)`;
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            grid: { color: "rgba(148, 163, 184, 0.08)" },
            ticks: { color: "#94a3b8", callback: (v) => `${v}M` },
          },
          y: {
            grid: { display: false },
            ticks: { color: "#f8fafc", font: { weight: "600", size: 12 } },
          },
        },
      },
    });
  }

  // ---------- Gráfica 3: Puntos de la jornada seleccionada ----------
  function renderJornadaBarChart() {
    const ctx = document.getElementById("chart-jornada").getContext("2d");
    const jKey = state.selectedJornada;
    document.getElementById("subtitulo-jornada-barras").textContent = jKey
      ? `Puntuación obtenida por cada equipo en la Jornada ${jKey}`
      : "Sin jornadas registradas";

    const sorted = [...state.data.clasificacion].sort((a, b) => {
      const pa = jKey ? (a.puntos_por_jornada?.[jKey] ?? 0) : 0;
      const pb = jKey ? (b.puntos_por_jornada?.[jKey] ?? 0) : 0;
      return pb - pa;
    });

    if (state.charts.jornada) state.charts.jornada.destroy();

    state.charts.jornada = new Chart(ctx, {
      type: "bar",
      data: {
        labels: sorted.map((t) => t.manager),
        datasets: [
          {
            label: jKey ? `Puntos J${jKey}` : "Puntos",
            data: sorted.map((t) => (jKey ? (t.puntos_por_jornada?.[jKey] ?? 0) : 0)),
            backgroundColor: sorted.map((t) => state.colors[t.equipo_id] + "cc"),
            borderColor: sorted.map((t) => state.colors[t.equipo_id]),
            borderWidth: 1.5,
            borderRadius: 8,
            borderSkipped: false,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "rgba(9, 13, 22, 0.94)",
            borderColor: "rgba(148, 163, 184, 0.25)",
            borderWidth: 1,
            padding: 10,
            callbacks: {
              label: (context) => ` ${fmtInt(context.raw)} pts`,
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            grid: { color: "rgba(148, 163, 184, 0.08)" },
            ticks: { color: "#94a3b8" },
          },
          y: {
            grid: { display: false },
            ticks: { color: "#f8fafc", font: { weight: "600", size: 12 } },
          },
        },
      },
    });
  }

  // ---------- Idea 3: Gráfica de Eficiencia calidad/precio del 11 titular ----------
  function getEfficiencyRanking(mode = "temporada") {
    const jKey = state.selectedJornada;
    return state.data.clasificacion
      .filter((t) => isManagerActive(t))
      .map((t) => {
        if (mode === "jornada" && jKey) {
          const xiVal = Number(t.valor_xi_por_jornada?.[jKey] ?? 0);
          const xiPts = Number(t.puntos_por_jornada?.[jKey] ?? 0);
          const val = t.eficiencia_por_jornada?.[jKey] !== undefined
            ? Number(t.eficiencia_por_jornada[jKey])
            : (xiVal > 0 ? Number((xiPts / (xiVal / 10_000_000)).toFixed(2)) : 0);
          return {
            team: t,
            ptsPer10M: val,
            xiValue: xiVal,
            xiPoints: xiPts,
          };
        }

        // Temporada completa: ∑ puntos del 11 / (∑ valor histórico del 11 / 10 M€)
        const val = typeof t.eficiencia_xi === "number" && t.eficiencia_xi > 0
          ? t.eficiencia_xi
          : (t.valor_plantilla > 0 ? Number((t.media_por_jornada / (t.valor_plantilla / 10_000_000)).toFixed(2)) : 0);
        return {
          team: t,
          ptsPer10M: val,
          xiValue: Number(t.valor_medio_xi || t.valor_plantilla || 0),
          xiPoints: Number(t.puntos_totales || 0),
        };
      })
      .sort((a, b) => b.ptsPer10M - a.ptsPer10M);
  }

  function renderEfficiencyChart() {
    const ctx = document.getElementById("chart-eficiencia").getContext("2d");
    const jKey = state.selectedJornada;
    const isWeek = state.efficiencyMode === "jornada" && Boolean(jKey);

    const btnWeek = document.getElementById("btn-eff-jornada");
    if (btnWeek) btnWeek.textContent = jKey ? `Jornada ${jKey}` : "Jornada";

    const subtitle = document.getElementById("subtitulo-eficiencia");
    if (subtitle) {
      subtitle.innerHTML = isWeek
        ? `Puntos del 11 titular en la <strong>Jornada ${escapeHtml(jKey)}</strong> por cada 10 M€ de su valor histórico ese día <span class="rule-note">(solo mánagers activos)</span>`
        : `Puntos por cada 10 M€ del valor histórico real del 11 alineado cada jornada <span class="rule-note">(∑ puntos ÷ ∑ valor del 11 · solo activos)</span>`;
    }

    const ranking = getEfficiencyRanking(isWeek ? "jornada" : "temporada");

    if (state.charts.eficiencia) state.charts.eficiencia.destroy();

    state.charts.eficiencia = new Chart(ctx, {
      type: "bar",
      data: {
        labels: ranking.map((r) => r.team.manager),
        datasets: [
          {
            label: "Pts / 10 M€ del 11 titular",
            data: ranking.map((r) => r.ptsPer10M),
            backgroundColor: ranking.map((r) => state.colors[r.team.equipo_id] + "cc"),
            borderColor: ranking.map((r) => state.colors[r.team.equipo_id]),
            borderWidth: 1.5,
            borderRadius: 8,
            borderSkipped: false,
          },
        ],
      },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "rgba(9, 13, 22, 0.94)",
            borderColor: "rgba(148, 163, 184, 0.25)",
            borderWidth: 1,
            padding: 10,
            callbacks: {
              label: (context) => {
                const item = ranking[context.dataIndex];
                if (isWeek) {
                  return ` ${fmtDec(item.ptsPer10M, 2)} pts / 10 M€ (${fmtInt(item.xiPoints)} pts con un 11 de ${fmtMillones(item.xiValue)})`;
                }
                return ` ${fmtDec(item.ptsPer10M, 2)} pts / 10 M€ por J. (XI medio: ${fmtMillones(item.xiValue)} · ${fmtInt(item.xiPoints)} pts totales)`;
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            grid: { color: "rgba(148, 163, 184, 0.08)" },
            ticks: { color: "#94a3b8", callback: (v) => `${v} pts` },
          },
          y: {
            grid: { display: false },
            ticks: { color: "#f8fafc", font: { weight: "600", size: 12 } },
          },
        },
      },
    });
  }

  // ---------- Idea 4: Sala de Trofeos y Récords ----------
  function renderTrophies() {
    const { clasificacion, jornadas } = state.data;
    const activeTeams = clasificacion.filter(isManagerActive);

    // 1. Más MVPs de jornada
    const mvpCounts = {};
    clasificacion.forEach((t) => {
      mvpCounts[t.equipo_id] = { team: t, count: 0, weeks: [] };
    });
    jornadas.forEach((j) => {
      const k = String(j);
      const maxPts = Math.max(...clasificacion.map((t) => Number(t.puntos_por_jornada?.[k] ?? 0)));
      if (maxPts <= 0) return;
      clasificacion.forEach((t) => {
        if (Number(t.puntos_por_jornada?.[k] ?? 0) === maxPts) {
          mvpCounts[t.equipo_id].count += 1;
          mvpCounts[t.equipo_id].weeks.push(`J${j}`);
        }
      });
    });
    const mvpTop = Object.values(mvpCounts).sort((a, b) => b.count - a.count || a.team.posicion - b.team.posicion)[0];

    // 2. Más regular (menor desviación típica entre jornadas con puntuación > 0 o totales de activos)
    const regList = activeTeams.map((t) => {
      const vals = jornadas.map((j) => Number(t.puntos_por_jornada?.[String(j)] ?? 0));
      const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1);
      const variance = vals.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (vals.length || 1);
      return { team: t, std: Math.sqrt(variance), mean };
    }).sort((a, b) => a.std - b.std);
    const mostRegular = regList[0];

    // 3. Mejor estado de forma (últimas 5 jornadas)
    const formTop = activeTeams
      .map((t) => ({ team: t, form: state.formMap[t.equipo_id] }))
      .sort((a, b) => (b.form?.avgRecent ?? 0) - (a.form?.avgRecent ?? 0))[0];

    // 4. Mejor eficiencia calidad/precio del 11 titular
    const effTop = getEfficiencyRanking("temporada")[0];

    // 5. Rey del 1,50 € y 6. Rey del 0,50 €
    const fines = state.finesResult?.summaryList || [];
    const kingLast = [...fines].sort((a, b) => b.lastCount - a.lastCount || b.totalCents - a.totalCents)[0];
    const kingSecond = [...fines].sort((a, b) => b.secondCount - a.secondCount || b.totalCents - a.totalCents)[0];

    const cards = [
      {
        icon: "🥇",
        title: "Más MVPs de jornada",
        winner: mvpTop ? mvpTop.team.manager : "—",
        detail: mvpTop ? `${mvpTop.count} jornadas ganadas (${mvpTop.weeks.join(", ")})` : "—",
        shame: false,
      },
      {
        icon: "📏",
        title: "El más regular",
        winner: mostRegular ? mostRegular.team.manager : "—",
        detail: mostRegular ? `Media ${fmtDec(mostRegular.mean, 1)} pts · desviación ±${fmtDec(mostRegular.std, 1)}` : "—",
        shame: false,
      },
      {
        icon: "🔥",
        title: "Mejor racha (últ. 5J)",
        winner: formTop ? formTop.team.manager : "—",
        detail: formTop ? `${fmtDec(formTop.form.avgRecent, 1)} pts/J de media reciente` : "—",
        shame: false,
      },
      {
        icon: "🧠",
        title: "Mejor calidad/precio (11)",
        winner: effTop ? effTop.team.manager : "—",
        detail: effTop ? `${fmtDec(effTop.ptsPer10M, 2)} pts/10 M€ por J. (XI medio: ${fmtMillones(effTop.xiValue)})` : "—",
        shame: false,
      },
      {
        icon: "💸",
        title: "Rey del 1,50 €",
        winner: kingLast ? kingLast.team.manager : "—",
        detail: kingLast ? `${kingLast.lastCount} veces último (desde J4) · ${fmtEuros(kingLast.totalCents)} total` : "—",
        shame: true,
      },
      {
        icon: "🪙",
        title: "Rey del 0,50 €",
        winner: kingSecond ? kingSecond.team.manager : "—",
        detail: kingSecond ? `${kingSecond.secondCount} veces penúltimo (desde J4) · ${fmtEuros(kingSecond.totalCents)} total` : "—",
        shame: true,
      },
    ];

    document.getElementById("trophy-grid").innerHTML = cards
      .map(
        (c) => `
          <article class="trophy-card ${c.shame ? "shame" : ""}">
            <div class="trophy-header"><span class="trophy-icon">${c.icon}</span>${escapeHtml(c.title)}</div>
            <div class="trophy-winner">${escapeHtml(c.winner)}</div>
            <div class="trophy-detail">${escapeHtml(c.detail)}</div>
          </article>
        `
      )
      .join("");
  }

  // ---------- Idea 2: Comparador Cara a Cara (1 vs 1) ----------
  function initHeadToHead() {
    const selA = document.getElementById("h2h-select-a");
    const selB = document.getElementById("h2h-select-b");
    const teams = state.data.clasificacion;
    if (teams.length < 2) return;

    const optionsHtml = teams
      .map((t) => `<option value="${escapeHtml(t.equipo_id)}">${t.posicion}º · ${escapeHtml(t.manager)}</option>`)
      .join("");
    selA.innerHTML = optionsHtml;
    selB.innerHTML = optionsHtml;

    state.h2hA = teams[0].equipo_id;
    state.h2hB = teams[1].equipo_id;
    selA.value = state.h2hA;
    selB.value = state.h2hB;

    selA.addEventListener("change", () => {
      if (selA.value === state.h2hB) {
        state.h2hB = state.h2hA;
        selB.value = state.h2hB;
      }
      state.h2hA = selA.value;
      renderHeadToHead();
    });

    selB.addEventListener("change", () => {
      if (selB.value === state.h2hA) {
        state.h2hA = state.h2hB;
        selA.value = state.h2hA;
      }
      state.h2hB = selB.value;
      renderHeadToHead();
    });

    renderHeadToHead();
  }

  function renderHeadToHead() {
    const teamA = state.data.clasificacion.find((t) => t.equipo_id === state.h2hA);
    const teamB = state.data.clasificacion.find((t) => t.equipo_id === state.h2hB);
    if (!teamA || !teamB) return;

    const jornadas = state.data.jornadas;
    let winsA = 0;
    let winsB = 0;
    let draws = 0;

    jornadas.forEach((j) => {
      const k = String(j);
      const pa = Number(teamA.puntos_por_jornada?.[k] ?? 0);
      const pb = Number(teamB.puntos_por_jornada?.[k] ?? 0);
      if (pa > pb) winsA += 1;
      else if (pb > pa) winsB += 1;
      else draws += 1;
    });

    const colorA = state.colors[teamA.equipo_id];
    const colorB = state.colors[teamB.equipo_id];

    document.getElementById("h2h-scoreboard").innerHTML = `
      <div class="h2h-side">
        ${renderAvatarHtml(teamA)}
        <div>
          <div class="h2h-name" style="color:${colorA}">${escapeHtml(teamA.manager)}</div>
          <div class="h2h-sub">${teamA.posicion}º · ${fmtInt(teamA.puntos_totales)} pts</div>
        </div>
      </div>
      <div class="h2h-score-center">
        <div class="h2h-score-nums">
          <span style="color:${colorA}">${winsA}</span>
          <span style="opacity:0.45"> – </span>
          <span style="color:${colorB}">${winsB}</span>
        </div>
        <div class="h2h-score-caption">Jornadas ganadas (${draws} empate${draws === 1 ? "" : "s"})</div>
      </div>
      <div class="h2h-side right">
        <div>
          <div class="h2h-name" style="color:${colorB}">${escapeHtml(teamB.manager)}</div>
          <div class="h2h-sub">${teamB.posicion}º · ${fmtInt(teamB.puntos_totales)} pts</div>
        </div>
        ${renderAvatarHtml(teamB)}
      </div>
    `;

    const fineA = state.finesResult?.summaryList?.find((r) => r.team.equipo_id === teamA.equipo_id)?.totalCents || 0;
    const fineB = state.finesResult?.summaryList?.find((r) => r.team.equipo_id === teamB.equipo_id)?.totalCents || 0;

    const statItems = [
      {
        label: "Puntos totales",
        a: fmtInt(teamA.puntos_totales),
        b: fmtInt(teamB.puntos_totales),
        winA: teamA.puntos_totales > teamB.puntos_totales,
        winB: teamB.puntos_totales > teamA.puntos_totales,
      },
      {
        label: "Media / jornada",
        a: fmtDec(teamA.media_por_jornada, 1),
        b: fmtDec(teamB.media_por_jornada, 1),
        winA: teamA.media_por_jornada > teamB.media_por_jornada,
        winB: teamB.media_por_jornada > teamA.media_por_jornada,
      },
      {
        label: "Valor plantilla",
        a: fmtMillones(teamA.valor_plantilla),
        b: fmtMillones(teamB.valor_plantilla),
        winA: teamA.valor_plantilla > teamB.valor_plantilla,
        winB: teamB.valor_plantilla > teamA.valor_plantilla,
      },
      {
        label: "Deuda en bote",
        a: fmtEuros(fineA),
        b: fmtEuros(fineB),
        winA: fineA < fineB,
        winB: fineB < fineA,
      },
    ];

    document.getElementById("h2h-stats").innerHTML = statItems
      .map(
        (s) => `
          <div class="h2h-stat-card">
            <div class="h2h-stat-label">${s.label}</div>
            <div class="h2h-stat-vals">
              <span class="${s.winA ? "h2h-win" : ""}">${s.a}</span>
              <span style="opacity:0.35">vs</span>
              <span class="${s.winB ? "h2h-win" : ""}">${s.b}</span>
            </div>
          </div>
        `
      )
      .join("");

    const ctx = document.getElementById("chart-h2h").getContext("2d");
    if (state.charts.h2h) state.charts.h2h.destroy();

    state.charts.h2h = new Chart(ctx, {
      type: "line",
      data: {
        labels: jornadas.map((j) => `J${j}`),
        datasets: [
          {
            label: teamA.manager,
            data: jornadas.map((j) => teamA.puntos_acumulados?.[String(j)] ?? 0),
            borderColor: colorA,
            backgroundColor: colorA + "22",
            borderWidth: 3,
            pointRadius: 3.5,
            tension: 0.3,
            fill: false,
          },
          {
            label: teamB.manager,
            data: jornadas.map((j) => teamB.puntos_acumulados?.[String(j)] ?? 0),
            borderColor: colorB,
            backgroundColor: colorB + "22",
            borderWidth: 3,
            pointRadius: 3.5,
            tension: 0.3,
            fill: false,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { labels: { color: "#e2e8f0", boxWidth: 12 } },
          tooltip: {
            backgroundColor: "rgba(9, 13, 22, 0.94)",
            borderColor: "rgba(148, 163, 184, 0.25)",
            borderWidth: 1,
            padding: 10,
            callbacks: {
              label: (context) => ` ${context.dataset.label}: ${fmtInt(context.raw)} pts`,
            },
          },
        },
        scales: {
          x: {
            grid: { color: "rgba(148, 163, 184, 0.08)" },
            ticks: { color: "#94a3b8", font: { size: 11 } },
          },
          y: {
            grid: { color: "rgba(148, 163, 184, 0.09)" },
            ticks: { color: "#94a3b8" },
          },
        },
      },
    });
  }

  // ---------- Idea 9: Muro de Fichajes y Clausulazos ----------
  function initMarketSection() {
    const mercado = state.data.mercado;
    const section = document.getElementById("market-section");
    if (!mercado) {
      section.classList.add("hidden");
      return;
    }

    document.getElementById("subtitulo-mercado").textContent =
      `${fmtInt(mercado.total_clausulazos)} clausulazos · ${fmtInt(mercado.total_fichajes)} fichajes · ${fmtInt(mercado.total_ventas)} ventas en toda la temporada`;

    // Banner clausulazo récord
    const rec = mercado.clausulazo_record;
    const banner = document.getElementById("record-buyout-banner");
    if (rec) {
      const thumb = rec.jugador_imagen
        ? `<img class="player-thumb" src="${escapeHtml(rec.jugador_imagen)}" alt="${escapeHtml(rec.jugador)}" loading="lazy" />`
        : "";
      banner.innerHTML = `
        <div class="record-buyout-left">
          ${thumb}
          <div>
            <div class="record-buyout-kicker">💥 Clausulazo récord de la temporada</div>
            <div class="record-buyout-title">${escapeHtml(rec.jugador)} · ${escapeHtml(rec.comprador)} se lo robó a ${escapeHtml(rec.vendedor)}</div>
            <div class="record-buyout-meta">${fmtFecha(rec.fecha)}</div>
          </div>
        </div>
        <div class="record-buyout-price">${fmtMillones(rec.importe)}</div>
      `;
      banner.classList.remove("hidden");
    }

    // Tabla ranking de clausulazos
    const tbody = document.getElementById("tabla-clausulazos");
    const resumen = mercado.resumen_managers || [];
    tbody.innerHTML = resumen
      .map((r) => {
        const team = state.data.clasificacion.find((t) => t.equipo_id === r.equipo_id) || {
          equipo_id: r.equipo_id,
          manager: r.manager,
          avatar: "",
        };
        return `
          <tr>
            <td>
              <div class="manager-cell">
                ${renderAvatarHtml(team)}
                <span class="manager-name">${escapeHtml(r.manager)}</span>
              </div>
            </td>
            <td class="col-num"><span class="fine-count ${r.clausulazos_hechos > 0 ? "fine-count-last" : "fine-count-zero"}">${r.clausulazos_hechos}</span></td>
            <td class="col-num"><span class="fine-count ${r.clausulazos_sufridos > 0 ? "fine-count-second" : "fine-count-zero"}">${r.clausulazos_sufridos}</span></td>
            <td class="col-num hide-sm">${fmtMillones(r.gastado_clausulas)}</td>
            <td class="col-num hide-sm">${fmtMillones(r.ingresado_clausulas)}</td>
            <td class="col-num">${r.fichajes_mercado} / ${r.ventas_mercado}</td>
          </tr>
        `;
      })
      .join("");

    // Poblar selector de mánager del muro
    const sel = document.getElementById("filtro-mercado-manager");
    sel.innerHTML = '<option value="todos">Todos los mánagers</option>';
    state.data.clasificacion.forEach((t) => {
      const opt = document.createElement("option");
      opt.value = t.equipo_id;
      opt.textContent = t.manager;
      sel.appendChild(opt);
    });
    sel.addEventListener("change", () => {
      state.marketManagerFilter = sel.value;
      state.marketLimit = 12;
      renderMarketFeed();
    });

    // Botones de tipo de movimiento
    const typeBtns = document.querySelectorAll("#market-type-filter .seg-btn");
    typeBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.marketTypeFilter = btn.dataset.type;
        state.marketLimit = 12;
        typeBtns.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        renderMarketFeed();
      });
    });

    document.getElementById("btn-market-more").addEventListener("click", () => {
      state.marketLimit += 15;
      renderMarketFeed();
    });

    renderMarketFeed();
  }

  function renderMarketFeed() {
    const feedEl = document.getElementById("market-feed");
    const moreBtn = document.getElementById("btn-market-more");
    const all = state.data.mercado?.ultimos_movimientos || [];

    const filtered = all.filter((m) => {
      if (state.marketTypeFilter !== "todos" && m.tipo !== state.marketTypeFilter) return false;
      if (state.marketManagerFilter !== "todos") {
        return m.comprador_id === state.marketManagerFilter || m.vendedor_id === state.marketManagerFilter;
      }
      return true;
    });

    if (!filtered.length) {
      feedEl.innerHTML = `<div class="loading-cell">No hay movimientos con este filtro.</div>`;
      moreBtn.classList.add("hidden");
      return;
    }

    const slice = filtered.slice(0, state.marketLimit);
    feedEl.innerHTML = slice
      .map((m) => {
        const thumb = m.jugador_imagen
          ? `<img class="player-thumb player-thumb-sm" src="${escapeHtml(m.jugador_imagen)}" alt="${escapeHtml(m.jugador)}" loading="lazy" />`
          : `<span class="player-thumb player-thumb-sm" style="display:inline-flex;align-items:center;justify-content:center;font-size:0.85rem;">⚽</span>`;
        const pos = escapeHtml(m.posicion || "JUG");

        let desc = "";
        if (m.tipo === "clausulazo") {
          desc = `⚡ <strong>${escapeHtml(m.comprador)}</strong> pagó la cláusula a <strong>${escapeHtml(m.vendedor)}</strong>`;
        } else if (m.tipo === "fichaje") {
          desc = `📥 <strong>${escapeHtml(m.comprador)}</strong> fichó del mercado`;
        } else if (m.tipo === "venta") {
          desc = `📤 <strong>${escapeHtml(m.comprador)}</strong> vendió al mercado`;
        } else {
          desc = `🛡️ <strong>${escapeHtml(m.comprador)}</strong> blindó al jugador`;
        }

        const priceTxt = m.importe > 0 ? fmtMillones(m.importe) : "Blindaje";

        return `
          <div class="market-item ${escapeHtml(m.tipo)}">
            <div class="market-item-left">
              ${thumb}
              <div class="market-item-info">
                <div class="market-item-title">
                  <span class="pos-chip pos-${pos}">${pos}</span>${escapeHtml(m.jugador)}
                </div>
                <div class="market-item-sub">${desc}</div>
              </div>
            </div>
            <div class="market-item-right">
              <div class="market-price">${priceTxt}</div>
              <div class="market-date">${fmtFechaCorta(m.fecha)}</div>
            </div>
          </div>
        `;
      })
      .join("");

    if (filtered.length > state.marketLimit) {
      moreBtn.textContent = `Ver más movimientos (${filtered.length - state.marketLimit} restantes)`;
      moreBtn.classList.remove("hidden");
    } else {
      moreBtn.classList.add("hidden");
    }
  }

  // ---------- Cálculo de bote y deudas por jornada ----------
  function computeFines(clasificacion, jornadas) {
    const summaryMap = {};
    clasificacion.forEach((team) => {
      summaryMap[team.equipo_id] = {
        team,
        inactiveFrom: getInactiveFromWeek(team),
        lastCount: 0,
        secondCount: 0,
        totalCents: 0,
      };
    });

    const weeklyBreakdown = [];
    let grandTotalCents = 0;

    jornadas.forEach((j) => {
      const jNum = Number(j);
      if (jNum < FINES_CONFIG.firstPayableWeek) return;
      const jKey = String(j);

      const activeEntries = clasificacion
        .filter((team) => {
          const inactiveFrom = summaryMap[team.equipo_id].inactiveFrom;
          return !inactiveFrom || jNum < inactiveFrom;
        })
        .map((team) => ({
          team,
          pts: Number(team.puntos_por_jornada?.[jKey] ?? 0),
        }));

      const uniqueScores = [...new Set(activeEntries.map((e) => e.pts))].sort((a, b) => a - b);
      const lowestScore = uniqueScores.length >= 1 ? uniqueScores[0] : null;
      const secondLowestScore = uniqueScores.length >= 2 ? uniqueScores[1] : null;

      const lastPayers = lowestScore !== null ? activeEntries.filter((e) => e.pts === lowestScore) : [];
      const secondPayers = secondLowestScore !== null ? activeEntries.filter((e) => e.pts === secondLowestScore) : [];

      let weekCents = 0;

      lastPayers.forEach(({ team }) => {
        const rec = summaryMap[team.equipo_id];
        rec.lastCount += 1;
        rec.totalCents += FINES_CONFIG.lastCents;
        weekCents += FINES_CONFIG.lastCents;
      });

      secondPayers.forEach(({ team }) => {
        const rec = summaryMap[team.equipo_id];
        rec.secondCount += 1;
        rec.totalCents += FINES_CONFIG.secondLastCents;
        weekCents += FINES_CONFIG.secondLastCents;
      });

      grandTotalCents += weekCents;
      weeklyBreakdown.push({ jornada: jNum, lastPayers, secondPayers, weekCents });
    });

    const summaryList = Object.values(summaryMap).sort((a, b) => {
      if (b.totalCents !== a.totalCents) return b.totalCents - a.totalCents;
      if (b.lastCount !== a.lastCount) return b.lastCount - a.lastCount;
      return a.team.posicion - b.team.posicion;
    });

    return { grandTotalCents, summaryList, weeklyBreakdown };
  }

  function renderFinesSection() {
    const result = state.finesResult;
    document.getElementById("bote-total-valor").textContent = fmtEuros(result.grandTotalCents);

    const tbodyResumen = document.getElementById("tabla-multas-resumen");
    const maxCents = Math.max(...result.summaryList.map((r) => r.totalCents), 1);

    tbodyResumen.innerHTML = result.summaryList
      .map((rec) => {
        const { team, inactiveFrom, lastCount, secondCount, totalCents } = rec;
        const inactiveHtml = inactiveFrom
          ? `<span class="inactive-tag" title="Excluido del recuento desde la jornada ${inactiveFrom} incluida">Inactivo desde J${inactiveFrom}</span>`
          : "";
        const pct = totalCents > 0 ? Math.max(6, Math.round((totalCents / maxCents) * 100)) : 0;

        return `
          <tr>
            <td>
              <div class="manager-cell">
                ${renderAvatarHtml(team)}
                <div class="manager-info">
                  <span class="manager-name">${escapeHtml(team.manager)}${inactiveHtml}</span>
                  <span class="manager-gap">${lastCount + secondCount} jornada(s) con multa</span>
                </div>
              </div>
            </td>
            <td class="col-num"><span class="fine-count ${lastCount > 0 ? "fine-count-last" : "fine-count-zero"}">${lastCount}×</span></td>
            <td class="col-num"><span class="fine-count ${secondCount > 0 ? "fine-count-second" : "fine-count-zero"}">${secondCount}×</span></td>
            <td class="col-num">
              <div class="debt-cell">
                <span class="debt-amount ${totalCents === 0 ? "zero" : ""}">${fmtEuros(totalCents)}</span>
                <div class="debt-bar-track" aria-hidden="true">
                  <div class="debt-bar-fill" style="width:${pct}%"></div>
                </div>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    const filterSelect = document.getElementById("filtro-multas-manager");
    filterSelect.innerHTML = '<option value="todos">Todos los mánagers</option>';
    result.summaryList.forEach(({ team }) => {
      const opt = document.createElement("option");
      opt.value = team.equipo_id;
      opt.textContent = team.manager;
      filterSelect.appendChild(opt);
    });
    filterSelect.value = state.finesManagerFilter;
    filterSelect.onchange = () => {
      state.finesManagerFilter = filterSelect.value;
      renderFinesBreakdown();
    };

    renderFinesBreakdown();
  }

  function renderFinesBreakdown() {
    const tbody = document.getElementById("tabla-multas-jornadas");
    const filterId = state.finesManagerFilter;
    const rows = [...state.finesResult.weeklyBreakdown].reverse();

    const filtered = filterId === "todos"
      ? rows
      : rows.filter(
          (w) =>
            w.lastPayers.some((p) => p.team.equipo_id === filterId) ||
            w.secondPayers.some((p) => p.team.equipo_id === filterId)
        );

    if (!filtered.length) {
      tbody.innerHTML = `
        <tr>
          <td colspan="4" class="loading-cell">Este mánager no ha tenido que pagar en ninguna jornada 🎉</td>
        </tr>
      `;
      return;
    }

    const renderPills = (payers, kind) => {
      if (!payers.length) return '<span class="trend-flat">—</span>';
      const cls = kind === "last" ? "payer-pill-last" : "payer-pill-second";
      const tieTag = payers.length > 1 ? '<span class="tie-badge">Empate</span>' : "";
      const items = payers
        .map(
          ({ team, pts }) =>
            `<span class="payer-pill ${cls}">${escapeHtml(team.manager)} <span class="pill-pts">(${fmtInt(pts)} pts)</span></span>`
        )
        .join("");
      return `<div class="payer-pills">${items}${tieTag}</div>`;
    };

    tbody.innerHTML = filtered
      .map((w) => {
        let amountCents = w.weekCents;
        if (filterId !== "todos") {
          const paidLast = w.lastPayers.some((p) => p.team.equipo_id === filterId);
          const paidSecond = w.secondPayers.some((p) => p.team.equipo_id === filterId);
          amountCents = (paidLast ? FINES_CONFIG.lastCents : 0) + (paidSecond ? FINES_CONFIG.secondLastCents : 0);
        }

        return `
          <tr>
            <td class="col-jornada"><span class="jornada-tag">J${w.jornada}</span></td>
            <td>${renderPills(w.lastPayers, "last")}</td>
            <td>${renderPills(w.secondPayers, "second")}</td>
            <td class="col-num"><span class="bote-jornada">${fmtEuros(amountCents)}</span></td>
          </tr>
        `;
      })
      .join("");
  }

  // ---------- Mostrar error amigable ----------
  function showError(message) {
    const banner = document.getElementById("error-banner");
    banner.innerHTML = message;
    banner.classList.remove("hidden");
  }

  // ---------- Inicialización ----------
  async function init() {
    try {
      const response = await fetch(`./datos.json?t=${Date.now()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!data || !Array.isArray(data.clasificacion)) {
        throw new Error("El formato de datos.json no es válido.");
      }

      state.data = data;
      data.clasificacion.forEach((team, idx) => {
        state.colors[team.equipo_id] = PALETTE[idx % PALETTE.length];
        state.visibleManagers.add(team.equipo_id);
      });

      state.formMap = computeFormMap(data.clasificacion, data.jornadas);
      state.finesResult = computeFines(data.clasificacion, data.jornadas);

      renderHeaderAndKpis();
      initCountdown();
      bindWhatsAppButton();
      bindModalEvents();
      populateJornadaSelector();
      bindTableSorting();
      bindModeButtons();
      renderTable();
      renderManagerChips();
      renderEvolutionChart();
      renderValueChart();
      renderJornadaBarChart();
      renderEfficiencyChart();
      renderTrophies();
      initHeadToHead();
      initMarketSection();
      renderFinesSection();
    } catch (err) {
      console.error("Error cargando datos.json:", err);
      const isFileProtocol = window.location.protocol === "file:";
      const hint = isFileProtocol
        ? "<br><br><strong>Consejo:</strong> Si abriste <code>index.html</code> con doble clic, ejecuta <code>python -m http.server 8000</code> en la terminal y entra en <code>http://localhost:8000</code>."
        : "";
      showError(`No se pudo cargar <code>datos.json</code> (${escapeHtml(err.message)}).${hint}`);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
