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
    activePage: "clasificacion", // 'clasificacion' | 'analisis' | 'mercado' | 'bote' | 'apuestas'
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
    radarSort: "subida", // 'subida' | 'bajada' | 'valor' | 'puntos'
    radarQuery: "",
    radarOwnerFilter: "todos", // 'todos' | 'libres' | 'liga'
    radarPosFilter: "todas",
    radarPage: 1,
    radarPageSize: 10,
    radarExpandedPlayerId: null,
    radarHistoryRange: "14d", // '14d' | 'all'
    radarHistoryData: null, // lazy-loaded desde ./historial_mercado.json
    radarHistoryLoading: false,
    radarPlayers: [],
    sortKey: "puntos_totales",
    sortAsc: false,
    chartMode: "acumulados",
    efficiencyMode: "temporada", // 'temporada' | 'jornada'
    pitchMode: "manager", // 'manager' | 'ideal'
    pitchJornada: null,
    pitchManagerId: null,
    achievementsManagerId: null,
    deferredInstallPrompt: null,
    visibleManagers: new Set(),
    countdownInterval: null,
    betting: {
      url: "",
      anonKey: "",
      auth: null, // { equipo_id, manager_name, pin, balance }
      mode: "single", // 'single' | 'combo'
      activeCategory: "liga", // 'liga' | 'partidos' | 'jugadores' | 'historial'
      wallets: [],
      markets: [],
      bets: [],
      comboBets: [],
      selectedOptionByMarket: {},
      comboSelections: {},
      jornadaFilter: "todas",
    },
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
      let icon = "→";
      if (!isManagerActive(team)) {
        status = "cold";
        icon = "—";
      } else if (diff >= 5) {
        status = "hot";
        icon = "↗";
      } else if (diff <= -5) {
        status = "cold";
        icon = "↘";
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

        labelEl.textContent = `Inicio Jornada ${jNum}`;
        timerEl.textContent = days > 0
          ? `${days}d ${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`
          : `${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`;
        dateEl.textContent = fmtFechaCorta(info.apertura_iso);
      } else {
        card.classList.remove("is-live");
        labelEl.textContent = `Jornada ${jNum}`;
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
      txt.textContent = "Copiado para WhatsApp";
      setTimeout(() => {
        btn.classList.remove("copied");
        txt.textContent = "Resumen WhatsApp";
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
    const jNum = jKey ? Number(jKey) : 0;
    const isTeamActiveForWeek = (team) => {
      const inactiveFrom = getInactiveFromWeek(team);
      return !inactiveFrom || !jNum || jNum < inactiveFrom;
    };
    const activeWeekScores = jKey
      ? list.filter(isTeamActiveForWeek).map((t) => Number(t.puntos_por_jornada?.[jKey] ?? 0))
      : [];
    const maxJ = activeWeekScores.length ? Math.max(...activeWeekScores, 0) : 0;
    const uniqueLowScores = [...new Set(activeWeekScores)].sort((a, b) => a - b);
    const lowestJ = uniqueLowScores.length >= 1 ? uniqueLowScores[0] : null;
    const secondLowestJ = uniqueLowScores.length >= 2 ? uniqueLowScores[1] : null;

    // Diferencia de puntos respecto al puesto inmediatamente anterior en la clasificación general (0 para el 1º)
    const orderedByRank = [...list].sort(
      (a, b) => a.posicion - b.posicion || b.puntos_totales - a.puntos_totales
    );
    const stepGapByTeamId = {};
    orderedByRank.forEach((t, idx) => {
      if (idx === 0) {
        stepGapByTeamId[t.equipo_id] = { diff: 0, prevName: null, prevPos: null };
      } else {
        const prev = orderedByRank[idx - 1];
        const diff = Math.max(0, Number(prev.puntos_totales || 0) - Number(t.puntos_totales || 0));
        stepGapByTeamId[t.equipo_id] = { diff, prevName: prev.manager, prevPos: prev.posicion };
      }
    });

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

        const stepInfo = stepGapByTeamId[team.equipo_id] || { diff: 0, prevName: null, prevPos: null };
        const stepGapText = stepInfo.diff === 0 ? "0" : `-${fmtInt(stepInfo.diff)}`;
        const stepGapTitle = stepInfo.prevName
          ? `Diferencia con ${stepInfo.prevName} (${stepInfo.prevPos}º): ${stepGapText} pts`
          : "1º de la clasificación (0 pts de diferencia)";

        const jPts = jKey ? Number(team.puntos_por_jornada?.[jKey] ?? 0) : 0;
        const activeThisWeek = isTeamActiveForWeek(team);
        let jBadgeClass = "";
        if (!activeThisWeek) {
          jBadgeClass = jPts === 0 ? "zero" : "";
        } else if (jPts > 0 && jPts === maxJ) {
          jBadgeClass = "mvp";
        } else if (lowestJ !== null && jPts === lowestJ && lowestJ !== maxJ) {
          jBadgeClass = "worst";
        } else if (secondLowestJ !== null && jPts === secondLowestJ && secondLowestJ !== maxJ) {
          jBadgeClass = "second-worst";
        } else if (jPts === 0) {
          jBadgeClass = "zero";
        }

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
                  <span class="manager-name">${escapeHtml(team.manager)}<span class="squad-hint">${numJug} jug.</span></span>
                  <span class="manager-gap">${gapText}</span>
                </div>
              </div>
            </td>
            <td class="col-num">
              <div class="pts-total-wrap" title="${escapeHtml(stepGapTitle)}">
                <span class="pts-total">${fmtInt(team.puntos_totales)}</span>
                <span class="pts-step-gap ${stepInfo.diff === 0 ? "is-zero" : ""}">${stepGapText}</span>
              </div>
            </td>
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
      <span class="badge-pill">${players.length} jugadores</span>
      <span class="badge-pill">Media: ${fmtDec(team.media_por_jornada, 1)} pts/J</span>
      <span class="badge-pill">Forma 5J: ${form ? `${form.icon} ${fmtDec(form.avgRecent, 1)}` : "—"}</span>
      <span class="badge-pill">Cláusulas: ${fmtMillones(totalClausulas)}</span>
      <span class="badge-pill">💸 Bote: ${fmtEuros(fineRec?.totalCents || 0)}</span>
    `;

    // Mostrar logros desbloqueados del mánager dentro de su ficha (compacto: solo icono + nivel)
    const badgesStrip = document.getElementById("modal-badges-strip");
    if (badgesStrip) {
      const unlocked = computeAchievementsForTeam(team)
        .filter((a) => a.level > 0)
        .sort((a, b) => b.level - a.level);
      badgesStrip.innerHTML = unlocked.length
        ? unlocked
            .map(
              (a) =>
                `<span class="mini-ach-pill tier-${a.level}" title="${escapeHtml(`${a.title} · Nivel ${a.level}/9 (${a.currentText})`)}" aria-label="${escapeHtml(`${a.title} Nivel ${a.level}`)}"><span class="mini-ach-ico">${a.icon}</span><span class="mini-tier-tag">Nv.${a.level}</span></span>`
            )
            .join("")
        : `<span class="rule-note" style="font-size:0.78rem;">Sin logros desbloqueados todavía</span>`;
    }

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
          pointBorderColor: "#13151a",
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
            backgroundColor: "rgba(19, 21, 26, 0.96)",
            borderColor: "rgba(255, 255, 255, 0.14)",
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
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: { color: "#9ca3af", font: { size: 11 } },
          },
          y: {
            reverse: isPosition,
            min: isPosition ? 1 : undefined,
            max: isPosition ? clasificacion.length : undefined,
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: {
              color: "#9ca3af",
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
    const buttons = document.querySelectorAll('.segmented-control:not(#market-type-filter):not(#efficiency-mode-control):not(#bet-mode-control):not(#pitch-mode-control):not(#radar-sort-control) .seg-btn');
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
            backgroundColor: "rgba(19, 21, 26, 0.96)",
            borderColor: "rgba(255, 255, 255, 0.14)",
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
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: { color: "#9ca3af", callback: (v) => `${v}M` },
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
            backgroundColor: "rgba(19, 21, 26, 0.96)",
            borderColor: "rgba(255, 255, 255, 0.14)",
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
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: { color: "#9ca3af" },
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
            backgroundColor: "rgba(19, 21, 26, 0.96)",
            borderColor: "rgba(255, 255, 255, 0.14)",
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
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: { color: "#9ca3af", callback: (v) => `${v} pts` },
          },
          y: {
            grid: { display: false },
            ticks: { color: "#f8fafc", font: { weight: "600", size: 12 } },
          },
        },
      },
    });
  }

  // ---------- Idea 2: Campo de fútbol visual (11 titular y Once Ideal) ----------
  function initPitchSection() {
    const jSel = document.getElementById("pitch-jornada-select");
    const mSel = document.getElementById("pitch-manager-select");
    if (!jSel || !mSel) return;

    const jornadasDesc = [...state.data.jornadas].reverse();
    jSel.innerHTML = jornadasDesc
      .map((j, i) => `<option value="${j}">${i === 0 ? `Jornada ${j} (última)` : `Jornada ${j}`}</option>`)
      .join("");
    state.pitchJornada = jornadasDesc.length ? String(jornadasDesc[0]) : null;
    if (state.pitchJornada) jSel.value = state.pitchJornada;

    mSel.innerHTML = state.data.clasificacion
      .map((t) => `<option value="${escapeHtml(t.equipo_id)}">${t.posicion}º · ${escapeHtml(t.manager)}</option>`)
      .join("");
    state.pitchManagerId = state.data.clasificacion[0]?.equipo_id || null;
    if (state.pitchManagerId) mSel.value = state.pitchManagerId;

    jSel.addEventListener("change", () => {
      state.pitchJornada = jSel.value;
      renderPitch();
    });

    mSel.addEventListener("change", () => {
      state.pitchManagerId = mSel.value;
      renderPitch();
    });

    const modeBtns = document.querySelectorAll("#pitch-mode-control .seg-btn");
    modeBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.pitchMode = btn.dataset.pitchMode;
        modeBtns.forEach((b) => {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        mSel.classList.toggle("hidden", state.pitchMode === "ideal");
        renderPitch();
      });
    });

    renderPitch();
  }

  function buildIdealXiForWeek(jKey) {
    const meta = state.data.jugadores_meta || {};
    const pool = [];
    const seen = new Set();

    state.data.clasificacion.forEach((team) => {
      const lineup = team.alineaciones_por_jornada?.[jKey] || [];
      lineup.forEach(([pid, pts]) => {
        const key = String(pid);
        if (seen.has(key)) return;
        seen.add(key);
        const info = meta[key] || [`Jugador #${key}`, 3, ""];
        pool.push({
          id: key,
          nombre: info[0],
          posId: Number(info[1]) || 3,
          imagen: info[2] || "",
          pts: Number(pts) || 0,
          owner: team.manager,
        });
      });
    });

    const byPos = (pid) => pool.filter((p) => p.posId === pid).sort((a, b) => b.pts - a.pts);
    const gks = byPos(1);
    const defs = byPos(2);
    const mids = byPos(3);
    const fwds = byPos(4);

    // Escoger la mejor formación válida (1 POR + 3-5 DEF + 3-5 MED + 1-3 DEL = 11)
    const formations = [
      [3, 4, 3],
      [3, 5, 2],
      [4, 3, 3],
      [4, 4, 2],
      [4, 5, 1],
      [5, 3, 2],
      [5, 4, 1],
    ];
    let bestXi = [];
    let bestScore = -Infinity;

    formations.forEach(([d, m, f]) => {
      if (gks.length < 1 || defs.length < d || mids.length < m || fwds.length < f) return;
      const candidate = [gks[0], ...defs.slice(0, d), ...mids.slice(0, m), ...fwds.slice(0, f)];
      const sum = candidate.reduce((acc, p) => acc + p.pts, 0);
      if (sum > bestScore) {
        bestScore = sum;
        bestXi = candidate;
      }
    });

    if (!bestXi.length) {
      bestXi = pool.sort((a, b) => b.pts - a.pts).slice(0, 11);
    }
    return bestXi;
  }

  function renderPitch() {
    const pitchEl = document.getElementById("football-pitch");
    const summaryEl = document.getElementById("pitch-summary-bar");
    const subEl = document.getElementById("subtitulo-campo");
    if (!pitchEl) return;

    const jKey = state.pitchJornada;
    const meta = state.data.jugadores_meta || {};
    let players = [];
    let pillsHtml = "";

    if (state.pitchMode === "ideal") {
      players = buildIdealXiForWeek(jKey);
      const totalPts = players.reduce((acc, p) => acc + p.pts, 0);
      const countsByOwner = {};
      players.forEach((p) => {
        countsByOwner[p.owner] = (countsByOwner[p.owner] || 0) + 1;
      });
      const topContrib = Object.entries(countsByOwner)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name, c]) => `${name} (${c})`)
        .join(" · ");

      subEl.textContent = `Los 11 mejores titulares alineados entre todos los mánagers de vuestra liga en la Jornada ${jKey}`;
      pillsHtml = `
        <span class="badge-pill">⭐ Once Ideal J${escapeHtml(jKey)}</span>
        <span class="badge-pill">🏆 ${fmtInt(totalPts)} pts combinados</span>
        ${topContrib ? `<span class="badge-pill">👥 Más aportes: ${escapeHtml(topContrib)}</span>` : ""}
      `;
    } else {
      const team = state.data.clasificacion.find((t) => String(t.equipo_id) === String(state.pitchManagerId));
      const rawLineup = team?.alineaciones_por_jornada?.[jKey] || [];
      players = rawLineup.map(([pid, pts]) => {
        const info = meta[String(pid)] || [`Jugador #${pid}`, 3, ""];
        return {
          id: String(pid),
          nombre: info[0],
          posId: Number(info[1]) || 3,
          imagen: info[2] || "",
          pts: Number(pts) || 0,
          owner: "",
        };
      });

      const oficialPts = team?.puntos_por_jornada?.[jKey] ?? 0;
      const xiVal = team?.valor_xi_por_jornada?.[jKey] ?? 0;
      const dCount = players.filter((p) => p.posId === 2).length;
      const mCount = players.filter((p) => p.posId === 3).length;
      const fCount = players.filter((p) => p.posId === 4).length;

      subEl.textContent = `11 titular de ${team?.manager || "—"} en la Jornada ${jKey}`;
      pillsHtml = `
        <span class="badge-pill">${escapeHtml(team?.manager || "—")} · J${escapeHtml(jKey)}</span>
        <span class="badge-pill">⚽ Puntos oficiales: ${fmtInt(oficialPts)} pts</span>
        <span class="badge-pill">📐 Formación: ${dCount}-${mCount}-${fCount}</span>
        ${xiVal > 0 ? `<span class="badge-pill">💶 Valor del 11 ese día: ${fmtMillones(xiVal)}</span>` : ""}
      `;
    }

    summaryEl.innerHTML = pillsHtml;

    if (!players.length) {
      pitchEl.innerHTML = `<div class="loading-cell" style="color:#fff;position:relative;z-index:2;margin:auto;">No hubo jugadores alineados en esta jornada.</div>`;
      return;
    }

    const ptsClass = (p) => {
      if (p >= 10) return "ppts-elite";
      if (p >= 6) return "ppts-good";
      if (p >= 3) return "ppts-mid";
      if (p >= 1) return "ppts-low";
      return "ppts-bad";
    };

    const renderPlayerCard = (p) => {
      const imgHtml = p.imagen
        ? `<img src="${escapeHtml(p.imagen)}" alt="${escapeHtml(p.nombre)}" loading="lazy" />`
        : `<span style="font-size:1.25rem;">⚽</span>`;
      const ownerHtml = p.owner ? `<div class="pitch-player-owner">${escapeHtml(p.owner)}</div>` : "";
      return `
        <div class="pitch-player">
          <div class="pitch-avatar-wrap">
            ${imgHtml}
            <span class="pitch-pts-badge ${ptsClass(p.pts)}">${p.pts}</span>
          </div>
          <div class="pitch-player-name" title="${escapeHtml(p.nombre)}">${escapeHtml(p.nombre)}</div>
          ${ownerHtml}
        </div>
      `;
    };

    const rows = [
      players.filter((p) => p.posId === 4), // DEL arriba
      players.filter((p) => p.posId === 3), // MED
      players.filter((p) => p.posId === 2), // DEF
      players.filter((p) => p.posId === 1), // POR abajo
    ];
    const others = players.filter((p) => ![1, 2, 3, 4].includes(p.posId));
    if (others.length) rows[1].push(...others);

    pitchEl.innerHTML = `
      <div class="pitch-box-top" aria-hidden="true"></div>
      <div class="pitch-box-bottom" aria-hidden="true"></div>
      ${rows
        .map((r) => `<div class="pitch-row" data-count="${r.length}">${r.map(renderPlayerCard).join("")}</div>`)
        .join("")}
    `;
  }

  // ---------- Idea 4: Logros e Insignias por niveles (Tier 1 Amarillo -> Tier 9 Morado) ----------
  const ACHIEVEMENT_TIER_NAMES = [
    "",
    "Nivel 1",
    "Nivel 2",
    "Nivel 3",
    "Nivel 4",
    "Nivel 5",
    "Nivel 6",
    "Nivel 7",
    "Nivel 8",
    "Nivel 9",
  ];

  function evaluateTierBadge({
    id,
    icon,
    title,
    desc,
    value,
    tiers,
    direction = "gte",
    eligible = true,
    formatValue,
    formatTarget,
    shame = false,
  }) {
    let level = 0;
    if (eligible) {
      for (let i = 0; i < tiers.length; i++) {
        const hit = direction === "lte" ? value <= tiers[i] : value >= tiers[i];
        if (hit) level = i + 1;
        else break;
      }
    }

    const maxLevel = tiers.length;
    const isMax = level >= maxLevel;
    const nextTarget = isMax ? null : tiers[level];

    // Progreso porcentual dentro del tramo actual hacia el siguiente nivel
    let pctToNext = 0;
    if (isMax) {
      pctToNext = 100;
    } else if (eligible) {
      if (direction === "gte") {
        const prev = level > 0 ? tiers[level - 1] : 0;
        const span = Math.max(1e-9, nextTarget - prev);
        pctToNext = Math.max(0, Math.min(100, ((value - prev) / span) * 100));
      } else {
        // Para métricas "menor es mejor" (desviación típica)
        const prev = level > 0 ? tiers[level - 1] : tiers[0] + 10;
        const span = Math.max(1e-9, prev - nextTarget);
        pctToNext = Math.max(0, Math.min(100, ((prev - value) / span) * 100));
      }
    }

    const currentText = formatValue(value);
    const nextText = isMax
      ? "¡Nivel máximo alcanzado!"
      : `Nv. ${level + 1}: ${formatTarget(nextTarget)}`;

    return {
      id,
      icon,
      title,
      desc,
      level,
      maxLevel,
      unlocked: level > 0,
      isMax,
      tiers,
      tierLabels: tiers.map((t, idx) => ({ lvl: idx + 1, label: formatTarget(t) })),
      currentText,
      nextText,
      pctToNext: Math.round(pctToNext),
      shame,
    };
  }

  function computeAchievementsForTeam(team) {
    const { clasificacion, jornadas, mercado } = state.data;
    const tid = String(team.equipo_id);
    const active = isManagerActive(team);

    // Contar MVPs de jornada ganados
    let mvpCount = 0;
    jornadas.forEach((j) => {
      const k = String(j);
      const hi = Math.max(...clasificacion.map((t) => Number(t.puntos_por_jornada?.[k] ?? 0)));
      if (hi > 0 && Number(team.puntos_por_jornada?.[k] ?? 0) === hi) mvpCount += 1;
    });

    // Desviación típica (regularidad)
    const scores = jornadas.map((j) => Number(team.puntos_por_jornada?.[String(j)] ?? 0));
    const mean = scores.reduce((a, b) => a + b, 0) / (scores.length || 1);
    const std = Math.sqrt(scores.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (scores.length || 1));

    // Mercado / clausulazos
    const mStats = (mercado?.resumen_managers || []).find((r) => String(r.equipo_id) === tid) || {};
    const hechos = Number(mStats.clausulazos_hechos || 0);
    const sufridos = Number(mStats.clausulazos_sufridos || 0);

    // Bote
    const fineRec = state.finesResult?.summaryList?.find((r) => String(r.team.equipo_id) === tid);
    const debtCents = Number(fineRec?.totalCents || 0);
    const lastTimes = Number(fineRec?.lastCount || 0);

    // Eficiencia XI
    const eff = Number(team.eficiencia_xi || 0);

    // Apuestas en vivo (Supabase)
    const wallet = state.betting.wallets.find((w) => String(w.equipo_id) === tid);
    const balance = Number(wallet?.balance || 0);
    const bestComboOdds = state.betting.comboBets
      .filter((c) => String(c.equipo_id) === tid && c.status === "won")
      .reduce((mx, c) => Math.max(mx, Number(c.combined_odds || 0)), 0);

    return [
      evaluateTierBadge({
        id: "galactico",
        icon: "💎",
        title: "Galáctico",
        desc: "Valor total de plantilla (de +200 M€ a +1.000 M€)",
        value: Number(team.valor_plantilla || 0),
        tiers: [
          200_000_000, 300_000_000, 400_000_000, 500_000_000, 600_000_000,
          700_000_000, 800_000_000, 900_000_000, 1_000_000_000,
        ],
        formatValue: (v) => fmtMillones(v),
        formatTarget: (t) => `+${fmtInt(Math.round(t / 1_000_000))} M€`,
      }),
      evaluateTierBadge({
        id: "tiburon",
        icon: "🦈",
        title: "Tiburón del mercado",
        desc: "Clausulazos realizados durante la temporada",
        value: hechos,
        tiers: [10, 20, 30, 40, 50, 60, 75, 90, 110],
        formatValue: (v) => `${fmtInt(v)} clausulazos`,
        formatTarget: (t) => `+${fmtInt(t)} clausulazos`,
      }),
      evaluateTierBadge({
        id: "en_llamas",
        icon: "🔥",
        title: "En llamas",
        desc: "Mejor puntuación conseguida en una sola jornada",
        value: Number(team.mejor_jornada || 0),
        tiers: [50, 55, 60, 65, 70, 75, 80, 90, 100],
        formatValue: (v) => `${fmtInt(v)} pts (récord)`,
        formatTarget: (t) => `+${fmtInt(t)} pts`,
      }),
      evaluateTierBadge({
        id: "rey_jornada",
        icon: "👑",
        title: "Rey de la jornada",
        desc: "Número de veces ganador del MVP semanal",
        value: mvpCount,
        tiers: [1, 2, 3, 4, 5, 6, 8, 10, 12],
        formatValue: (v) => `${fmtInt(v)} ${v === 1 ? "MVP" : "MVPs"}`,
        formatTarget: (t) => `${fmtInt(t)} ${t === 1 ? "MVP" : "MVPs"}`,
      }),
      evaluateTierBadge({
        id: "reloj_suizo",
        icon: "📏",
        title: "Reloj suizo",
        desc: "Regularidad semanal (menor desviación típica)",
        value: std,
        tiers: [20, 18, 16, 14, 12, 10.5, 9, 7.5, 6],
        direction: "lte",
        eligible: active && jornadas.length >= 2,
        formatValue: (v) => (active ? `±${fmtDec(v, 1)} pts` : "Inactivo"),
        formatTarget: (t) => `≤ ±${fmtDec(t, 1)} pts`,
      }),
      evaluateTierBadge({
        id: "mago_eff",
        icon: "🧠",
        title: "Mago calidad/precio",
        desc: "Puntos obtenidos por cada 10 M€ de 11 titular",
        value: eff,
        tiers: [1.4, 1.65, 1.9, 2.15, 2.4, 2.75, 3.1, 3.5, 4.0],
        eligible: active && eff > 0,
        formatValue: (v) => `${fmtDec(v, 2)} pts/10M€`,
        formatTarget: (t) => `+${fmtDec(t, 2)} pts/10M€`,
      }),
      evaluateTierBadge({
        id: "superviviente",
        icon: "🛡️",
        title: "Superviviente",
        desc: "Clausulazos sufridos sin rendirse en la liga",
        value: sufridos,
        tiers: [10, 20, 30, 40, 50, 60, 75, 90, 110],
        formatValue: (v) => `${fmtInt(v)} sufridos`,
        formatTarget: (t) => `+${fmtInt(t)} sufridos`,
      }),
      evaluateTierBadge({
        id: "francotirador",
        icon: "🎯",
        title: "Francotirador",
        desc: "Mayor cuota acertada en una apuesta combinada",
        value: bestComboOdds,
        tiers: [2, 4, 6, 10, 15, 25, 50, 100, 250],
        formatValue: (v) => (v > 0 ? `×${fmtDec(v, 2)} acertada` : "Sin combinada ganada"),
        formatTarget: (t) => `cuota ×${fmtInt(t)}`,
      }),
      evaluateTierBadge({
        id: "high_roller",
        icon: "🎰",
        title: "High Roller",
        desc: "Saldo acumulado en La Casa de Apuestas",
        value: balance,
        tiers: [1200, 1500, 2000, 3000, 5000, 8000, 12000, 20000, 50000],
        eligible: Boolean(wallet),
        formatValue: (v) => (wallet ? `${fmtInt(v)} 🪙` : "Sin saldo aún"),
        formatTarget: (t) => `${fmtInt(t)} 🪙`,
      }),
      evaluateTierBadge({
        id: "patrocinador_bote",
        icon: "🏦",
        title: "Patrocinador del bote",
        desc: "Total acumulado en multas del bote de la liga",
        value: debtCents,
        tiers: [150, 300, 450, 600, 800, 1000, 1250, 1500, 2000],
        formatValue: (v) => `${fmtEuros(v)} aportados`,
        formatTarget: (t) => fmtEuros(t),
        shame: true,
      }),
      evaluateTierBadge({
        id: "iman_150",
        icon: "💸",
        title: "Imán del 1,50 €",
        desc: "Veces farolillo rojo de la jornada (desde J4)",
        value: lastTimes,
        tiers: [1, 2, 3, 4, 5, 6, 8, 10, 12],
        formatValue: (v) => `${fmtInt(v)} ${v === 1 ? "vez" : "veces"} último`,
        formatTarget: (t) => `${fmtInt(t)}× último`,
        shame: true,
      }),
    ];
  }

  function initAchievementsSection() {
    const sel = document.getElementById("achievements-manager-select");
    if (!sel) return;
    sel.innerHTML = state.data.clasificacion
      .map((t) => `<option value="${escapeHtml(t.equipo_id)}">${escapeHtml(t.manager)}</option>`)
      .join("");
    state.achievementsManagerId = state.data.clasificacion[0]?.equipo_id || null;
    if (state.achievementsManagerId) sel.value = state.achievementsManagerId;

    // Leyenda visual del degradado de niveles 1 (amarillo) -> 9 (morado)
    const legendEl = document.getElementById("achievements-tier-legend");
    if (legendEl) {
      legendEl.innerHTML = `
        <span class="ach-legend-label">Grados:</span>
        <div class="ach-legend-steps">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9]
            .map((n) => `<span class="ach-legend-dot tier-${n}" title="Nivel ${n} de 9">Nv.${n}</span>`)
            .join("")}
        </div>
      `;
    }

    sel.addEventListener("change", () => {
      state.achievementsManagerId = sel.value;
      renderAchievementsSection();
    });

    renderAchievementsSection();
  }

  function renderAchievementsSection() {
    const lbEl = document.getElementById("achievements-leaderboard");
    const gridEl = document.getElementById("achievements-grid");
    const sel = document.getElementById("achievements-manager-select");
    if (!lbEl || !gridEl) return;

    const ranked = state.data.clasificacion
      .map((t) => {
        const list = computeAchievementsForTeam(t);
        const totalLevels = list.reduce((sum, a) => sum + a.level, 0);
        const maxLevels = list.reduce((sum, a) => sum + a.maxLevel, 0);
        const unlockedCount = list.filter((a) => a.level > 0).length;
        return { team: t, list, totalLevels, maxLevels, unlockedCount, total: list.length };
      })
      .sort((a, b) => b.totalLevels - a.totalLevels || b.unlockedCount - a.unlockedCount || a.team.posicion - b.team.posicion);

    if (!state.achievementsManagerId && ranked.length) {
      state.achievementsManagerId = ranked[0].team.equipo_id;
    }

    lbEl.innerHTML = ranked
      .map(
        (r) => `
          <button
            type="button"
            class="ach-lb-pill ${String(r.team.equipo_id) === String(state.achievementsManagerId) ? "active" : ""}"
            data-ach-tid="${escapeHtml(r.team.equipo_id)}"
          >
            <span>${escapeHtml(r.team.manager)}</span>
            <span class="ach-lb-count">⭐ ${r.totalLevels}/${r.maxLevels} <small>(${r.unlockedCount}/${r.total})</small></span>
          </button>
        `
      )
      .join("");

    lbEl.querySelectorAll(".ach-lb-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.achievementsManagerId = btn.dataset.achTid;
        if (sel) sel.value = state.achievementsManagerId;
        renderAchievementsSection();
      });
    });

    const selectedRec = ranked.find((r) => String(r.team.equipo_id) === String(state.achievementsManagerId)) || ranked[0];
    if (!selectedRec) return;

    const orderedBadges = [...selectedRec.list].sort(
      (a, b) => b.level - a.level || b.pctToNext - a.pctToNext
    );

    gridEl.innerHTML = orderedBadges
      .map((b) => {
        const tierCls = b.level > 0 ? `unlocked tier-${b.level}` : "locked tier-0";
        const badgeLabel = b.level > 0 ? `NV. ${b.level}/${b.maxLevel}` : "BLOQUEADA";
        const pipsHtml = b.tierLabels
          .map(
            (tl) =>
              `<span class="ach-pip tier-${tl.lvl} ${tl.lvl <= b.level ? "filled" : ""}" title="Nivel ${tl.lvl}: ${escapeHtml(tl.label)}"></span>`
          )
          .join("");
        const tiersListHtml = b.tierLabels
          .map(
            (tl) =>
              `<span class="ach-tier-chip tier-${tl.lvl} ${tl.lvl <= b.level ? "reached" : ""}"><strong>Nv.${tl.lvl}</strong> ${escapeHtml(tl.label)}</span>`
          )
          .join("");

        return `
          <article class="ach-card ${tierCls}" data-ach-id="${escapeHtml(b.id)}">
            <div class="ach-card-top">
              <div class="ach-icon-box">
                <span>${b.icon}</span>
                ${b.level > 0 ? `<span class="ach-icon-lvl">${b.level}</span>` : ""}
              </div>
              <div class="ach-card-body">
                <div class="ach-title-row">
                  <div class="ach-title">${escapeHtml(b.title)}</div>
                  <span class="ach-tier-pill">${badgeLabel}</span>
                </div>
                <div class="ach-desc">${escapeHtml(b.desc)}</div>
                <div class="ach-progress-line">
                  <span class="ach-current">${escapeHtml(b.currentText)}</span>
                  <span class="ach-next">${b.isMax ? "✨ Máximo" : escapeHtml(b.nextText)}</span>
                </div>
              </div>
            </div>

            <div class="ach-pips-bar" aria-label="Nivel ${b.level} de ${b.maxLevel}">
              ${pipsHtml}
            </div>

            <details class="ach-tiers-details">
              <summary>Ver los 9 niveles</summary>
              <div class="ach-tiers-grid">${tiersListHtml}</div>
            </details>
          </article>
        `;
      })
      .join("");
  }

  // ---------- PWA: Registro Service Worker e Instalar App ----------
  function initPwaSupport() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }

    const installBtn = document.getElementById("btn-install-app");
    const installModal = document.getElementById("install-modal");
    const closeBtn = document.getElementById("install-modal-close");

    // Si ya está abierta como app instalada en pantalla completa, ocultar botón
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    if (isStandalone && installBtn) {
      installBtn.classList.add("hidden");
    }

    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      state.deferredInstallPrompt = ev;
    });

    installBtn?.addEventListener("click", async () => {
      if (state.deferredInstallPrompt) {
        state.deferredInstallPrompt.prompt();
        await state.deferredInstallPrompt.userChoice.catch(() => {});
        state.deferredInstallPrompt = null;
      } else if (installModal) {
        installModal.classList.remove("hidden");
        document.body.classList.add("modal-open");
      }
    });

    const closeInstall = () => {
      installModal?.classList.add("hidden");
      document.body.classList.remove("modal-open");
    };
    closeBtn?.addEventListener("click", closeInstall);
    installModal?.addEventListener("click", (ev) => {
      if (ev.target.id === "install-modal") closeInstall();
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
            backgroundColor: "rgba(19, 21, 26, 0.96)",
            borderColor: "rgba(255, 255, 255, 0.14)",
            borderWidth: 1,
            padding: 10,
            callbacks: {
              label: (context) => ` ${context.dataset.label}: ${fmtInt(context.raw)} pts`,
            },
          },
        },
        scales: {
          x: {
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: { color: "#9ca3af", font: { size: 11 } },
          },
          y: {
            grid: { color: "rgba(255, 255, 255, 0.06)" },
            ticks: { color: "#9ca3af" },
          },
        },
      },
    });
  }

  // ---------- Radar diario de todos los jugadores de LaLiga Fantasy ----------
  const IMG_PLAYERS_PREFIX = "https://assets-fantasy.llt-services.com/players/";
  const POS_NAMES = { 1: "POR", 2: "DEF", 3: "MED", 4: "DEL", 5: "ENT" };
  const STATUS_CODES = { 0: "ok", 1: "doubtful", 2: "injured", 3: "suspended" };

  const normalizeSearch = (str) =>
    String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();

  function fmtDeltaEuros(delta) {
    const n = Number(delta) || 0;
    if (n === 0) return "0 €";
    const sign = n > 0 ? "+" : "-";
    const abs = Math.abs(n);
    if (abs >= 1_000_000) {
      return `${sign}${(abs / 1_000_000).toLocaleString("es-ES", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} M€`;
    }
    if (abs >= 1_000) {
      return `${sign}${Math.round(abs / 1_000).toLocaleString("es-ES")} k€`;
    }
    return `${sign}${fmtInt(abs)} €`;
  }

  function initMarketRadar() {
    const raw = state.data.mercado_jugadores;
    const section = document.getElementById("radar-section");
    if (!section) return;
    if (!Array.isArray(raw) || !raw.length) {
      section.classList.add("hidden");
      return;
    }

    const clubs = state.data.clubes || {};
    state.radarPlayers = raw.map((row) => {
      const [id, nombre, posId, clubId, valor, d24, d7, puntos, media, stCode, owner, imgRel] = row;
      const club = clubs[String(clubId)] || `Equipo #${clubId}`;
      const pos = POS_NAMES[posId] || "JUG";
      const img = imgRel ? (imgRel.startsWith("http") ? imgRel : IMG_PLAYERS_PREFIX + imgRel) : "";
      const ownerStr = owner || "";
      return {
        id: String(id),
        nombre: String(nombre || ""),
        posId: Number(posId) || 0,
        pos,
        clubId: Number(clubId) || 0,
        club,
        valor: Number(valor) || 0,
        d24: Number(d24) || 0,
        d7: Number(d7) || 0,
        puntos: Number(puntos) || 0,
        media: Number(media) || 0,
        estado: STATUS_CODES[stCode] || "ok",
        owner: ownerStr,
        img,
        searchBlob: normalizeSearch(`${nombre} ${club} ${ownerStr || "libre"} ${pos}`),
      };
    });

    document.getElementById("subtitulo-radar").textContent =
      `${fmtInt(state.radarPlayers.length)} jugadores de LaLiga Fantasy · Top 10 según criterio o busca cualquiera por nombre/club`;

    const sortBtns = document.querySelectorAll("#radar-sort-control .seg-btn");
    sortBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.radarSort = btn.dataset.radarSort;
        state.radarPage = 1;
        state.radarExpandedPlayerId = null;
        sortBtns.forEach((b) => {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        renderMarketRadar();
      });
    });

    const searchInput = document.getElementById("radar-search-input");
    const clearBtn = document.getElementById("radar-search-clear");
    searchInput.addEventListener("input", () => {
      state.radarQuery = searchInput.value;
      state.radarPage = 1;
      state.radarExpandedPlayerId = null;
      clearBtn.classList.toggle("hidden", !state.radarQuery.trim());
      renderMarketRadar();
    });
    clearBtn.addEventListener("click", () => {
      searchInput.value = "";
      state.radarQuery = "";
      state.radarPage = 1;
      state.radarExpandedPlayerId = null;
      clearBtn.classList.add("hidden");
      searchInput.focus();
      renderMarketRadar();
    });

    document.getElementById("radar-owner-filter").addEventListener("change", (ev) => {
      state.radarOwnerFilter = ev.target.value;
      state.radarPage = 1;
      state.radarExpandedPlayerId = null;
      renderMarketRadar();
    });

    document.getElementById("radar-pos-filter").addEventListener("change", (ev) => {
      state.radarPosFilter = ev.target.value;
      state.radarPage = 1;
      state.radarExpandedPlayerId = null;
      renderMarketRadar();
    });

    // Controles de paginación (<<, <, >, >>)
    document.getElementById("btn-radar-first")?.addEventListener("click", () => {
      state.radarPage = 1;
      state.radarExpandedPlayerId = null;
      renderMarketRadar();
    });
    document.getElementById("btn-radar-prev")?.addEventListener("click", () => {
      if (state.radarPage > 1) {
        state.radarPage -= 1;
        state.radarExpandedPlayerId = null;
        renderMarketRadar();
      }
    });
    document.getElementById("btn-radar-next")?.addEventListener("click", () => {
      state.radarPage += 1;
      state.radarExpandedPlayerId = null;
      renderMarketRadar();
    });
    document.getElementById("btn-radar-last")?.addEventListener("click", () => {
      state.radarPage = 999999; // se ajusta al máximo real en renderMarketRadar
      state.radarExpandedPlayerId = null;
      renderMarketRadar();
    });

    renderMarketRadar();
  }

  async function ensureMarketHistoryLoaded() {
    if (state.radarHistoryData) return state.radarHistoryData;
    if (state.radarHistoryLoading) return null;
    state.radarHistoryLoading = true;
    try {
      const resp = await fetch(`./historial_mercado.json?t=${Date.now()}`, { cache: "no-store" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      state.radarHistoryData = await resp.json();
      return state.radarHistoryData;
    } catch (err) {
      console.error("Error cargando historial_mercado.json:", err);
      return null;
    } finally {
      state.radarHistoryLoading = false;
    }
  }

  function fmtDateShortEs(isoDate) {
    if (!isoDate) return "—";
    const parts = String(isoDate).split("-");
    if (parts.length !== 3) return isoDate;
    const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return d.toLocaleDateString("es-ES", { day: "2-digit", month: "short", year: "2-digit" });
  }

  function buildRadarHistoryDrawerHtml(player) {
    if (state.radarHistoryLoading && !state.radarHistoryData) {
      return `
        <tr class="radar-history-row">
          <td colspan="5">
            <div class="radar-history-panel">
              <div class="loading-cell" style="padding:14px !important;">Cargando historial diario de ${escapeHtml(player.nombre)}...</div>
            </div>
          </td>
        </tr>
      `;
    }

    const histPayload = state.radarHistoryData;
    const fechas = histPayload?.fechas || [];
    const rawSeries = histPayload?.jugadores?.[String(player.id)] || [];

    if (!rawSeries.length) {
      return `
        <tr class="radar-history-row">
          <td colspan="5">
            <div class="radar-history-panel">
              <div class="radar-history-header">
                <span class="radar-history-title">📊 Historial de ${escapeHtml(player.nombre)}</span>
                <button type="button" class="mini-btn btn-close-history">✕ Cerrar</button>
              </div>
              <div class="loading-cell" style="padding:10px !important;">No hay historial diario disponible para este jugador.</div>
            </div>
          </td>
        </tr>
      `;
    }

    // Construir entradas diarias cronológicas con variación respecto al día anterior
    const dailyEntries = rawSeries.map(([dateIdx, val], idx) => {
      const prevVal = idx > 0 ? rawSeries[idx - 1][1] : val;
      const delta = idx > 0 ? val - prevVal : 0;
      const pct = idx > 0 && prevVal > 0 ? (delta / prevVal) * 100 : 0;
      return {
        date: fechas[dateIdx] || "",
        val,
        delta,
        pct,
      };
    });

    const isAll = state.radarHistoryRange === "all";
    const slice = isAll ? dailyEntries : dailyEntries.slice(-14);
    const newestFirst = [...slice].reverse();

    const vals = slice.map((e) => e.val);
    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    const periodDelta = slice.length >= 2 ? slice[slice.length - 1].val - slice[0].val : 0;
    const periodCls = periodDelta > 0 ? "delta-up" : periodDelta < 0 ? "delta-down" : "delta-flat";

    const rowsHtml = newestFirst
      .map((e) => {
        const cls = e.delta > 0 ? "delta-up" : e.delta < 0 ? "delta-down" : "delta-flat";
        const pctTxt = e.delta !== 0 ? `${e.pct > 0 ? "+" : ""}${fmtDec(e.pct, 2)}%` : "0,00%";
        return `
          <tr>
            <td>${escapeHtml(fmtDateShortEs(e.date))}</td>
            <td class="col-num">${fmtMillones(e.val)}</td>
            <td class="col-num ${cls}" style="font-weight:700;">${fmtDeltaEuros(e.delta)}</td>
            <td class="col-num ${cls}">${pctTxt}</td>
          </tr>
        `;
      })
      .join("");

    return `
      <tr class="radar-history-row">
        <td colspan="5">
          <div class="radar-history-panel">
            <div class="radar-history-header">
              <div class="radar-history-title">
                📊 Variación diaria de ${escapeHtml(player.nombre)} <span class="rule-note">(${escapeHtml(player.club)})</span>
              </div>
              <div class="radar-history-controls">
                <div class="segmented-control compact-seg radar-range-control" role="tablist" aria-label="Periodo del historial">
                  <button type="button" class="seg-btn ${!isAll ? "active" : ""}" data-hist-range="14d" role="tab" aria-selected="${!isAll}">Últimos 14 días</button>
                  <button type="button" class="seg-btn ${isAll ? "active" : ""}" data-hist-range="all" role="tab" aria-selected="${isAll}">Histórico (${dailyEntries.length} días)</button>
                </div>
                <button type="button" class="mini-btn btn-close-history" aria-label="Cerrar historial">✕</button>
              </div>
            </div>

            <div class="radar-history-pills">
              <span class="badge-pill">Mín: ${fmtMillones(minVal)}</span>
              <span class="badge-pill">Máx: ${fmtMillones(maxVal)}</span>
              <span class="badge-pill">Balance periodo: <strong class="${periodCls}">${fmtDeltaEuros(periodDelta)}</strong></span>
            </div>

            <div class="radar-history-list-wrap">
              <table class="radar-history-table">
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th class="col-num">Valor</th>
                    <th class="col-num">Variación</th>
                    <th class="col-num">% día</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
          </div>
        </td>
      </tr>
    `;
  }

  function renderMarketRadar() {
    const tbody = document.getElementById("tabla-radar-jugadores");
    const countBar = document.getElementById("radar-count-bar");
    const pagWrap = document.getElementById("radar-pagination");
    if (!tbody) return;

    const q = normalizeSearch(state.radarQuery);
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];

    let list = state.radarPlayers.filter((p) => {
      if (state.radarOwnerFilter === "libres" && p.owner) return false;
      if (state.radarOwnerFilter === "liga" && !p.owner) return false;
      if (state.radarPosFilter !== "todas" && String(p.posId) !== state.radarPosFilter) return false;
      if (terms.length && !terms.every((t) => p.searchBlob.includes(t))) return false;
      return true;
    });

    list.sort((a, b) => {
      if (state.radarSort === "subida") return (b.d24 - a.d24) || (b.valor - a.valor);
      if (state.radarSort === "bajada") return (a.d24 - b.d24) || (b.valor - a.valor);
      if (state.radarSort === "valor") return (b.valor - a.valor) || (b.puntos - a.puntos);
      return (b.puntos - a.puntos) || (b.valor - a.valor);
    });

    const totalMatches = list.length;
    const pageSize = state.radarPageSize;
    const totalPages = Math.max(1, Math.ceil(totalMatches / pageSize));
    state.radarPage = Math.max(1, Math.min(state.radarPage, totalPages));
    const startIdx = (state.radarPage - 1) * pageSize;
    const shown = list.slice(startIdx, startIdx + pageSize);

    if (countBar) {
      const sortLabel = {
        subida: "mayor subida diaria (24h)",
        bajada: "mayor bajada diaria (24h)",
        valor: "mayor valor de mercado",
        puntos: "más puntos esta temporada",
      }[state.radarSort];
      if (totalMatches === 0) {
        countBar.textContent = "0 jugadores encontrados";
      } else if (terms.length) {
        countBar.textContent = `Mostrando ${startIdx + 1}–${startIdx + shown.length} de ${fmtInt(totalMatches)} resultados para "${state.radarQuery.trim()}" · Pulsa en «Hoy (24h)» para ver el historial diario`;
      } else {
        countBar.textContent = `Mostrando ${startIdx + 1}–${startIdx + shown.length} de ${fmtInt(totalMatches)} jugadores (${sortLabel}) · Pulsa en «Hoy (24h)» para desplegar el historial diario`;
      }
    }

    // Actualizar barra de paginación (<<, <, >, >>)
    if (pagWrap) {
      pagWrap.classList.toggle("hidden", totalMatches === 0);
      const infoEl = document.getElementById("radar-page-info");
      if (infoEl) {
        infoEl.textContent = `Página ${state.radarPage} de ${totalPages} (${startIdx + 1}–${startIdx + shown.length} de ${fmtInt(totalMatches)})`;
      }
      const btnFirst = document.getElementById("btn-radar-first");
      const btnPrev = document.getElementById("btn-radar-prev");
      const btnNext = document.getElementById("btn-radar-next");
      const btnLast = document.getElementById("btn-radar-last");
      if (btnFirst) btnFirst.disabled = state.radarPage <= 1;
      if (btnPrev) btnPrev.disabled = state.radarPage <= 1;
      if (btnNext) btnNext.disabled = state.radarPage >= totalPages;
      if (btnLast) btnLast.disabled = state.radarPage >= totalPages;
    }

    if (!shown.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="loading-cell">No se encontraron jugadores con esa búsqueda.</td></tr>`;
      return;
    }

    const statusBadge = (st) => {
      if (st === "injured") return ' <span title="Lesionado">🚑</span>';
      if (st === "doubtful") return ' <span title="Duda">⚠️</span>';
      if (st === "suspended") return ' <span title="Sancionado">🟥</span>';
      return "";
    };

    const clubsMap = state.data.clubes || {};
    const badgesMap = state.data.clubes_escudos || {};
    const fixturesByClub = state.data.proximos_partidos?.por_club || {};
    const defaultNextWeek = state.data.proximos_partidos?.jornada || state.data.meta?.proxima_jornada?.numero || "";

    const AWAY_PLANE_SVG = `
      <svg class="match-loc-ico loc-away" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>
      </svg>`;
    const HOME_HOUSE_SVG = `
      <svg class="match-loc-ico loc-home" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 10.5 12 3l9 7.5"/>
        <path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/>
        <path d="M9.5 21v-6a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6"/>
      </svg>`;

    const renderNextMatchCell = (clubId) => {
      const fx = fixturesByClub[String(clubId)];
      if (!fx || !fx.length) {
        return `<span class="delta-flat">—</span>`;
      }
      const [rivalId, isHomeFlag, matchWeek] = fx;
      const rivalName = clubsMap[String(rivalId)] || `Equipo #${rivalId}`;
      const badgeUrl = badgesMap[String(rivalId)] || "";
      const isHome = Number(isHomeFlag) === 1;
      const wkLabel = `J${matchWeek || defaultNextWeek}`;
      const tooltip = `${isHome ? "En casa" : "Fuera de casa"} vs ${rivalName} (${wkLabel})`;
      const badgeHtml = badgeUrl
        ? `<img class="rival-badge" src="${escapeHtml(badgeUrl)}" alt="${escapeHtml(rivalName)}" loading="lazy" />`
        : `<span class="rival-badge rival-badge-fallback" aria-hidden="true">🛡️</span>`;
      return `
        <div class="next-match-cell" title="${escapeHtml(tooltip)}">
          ${badgeHtml}
          <div class="next-match-info">
            <span class="next-match-rival">${escapeHtml(rivalName)}</span>
            <span class="next-match-meta">
              ${isHome ? HOME_HOUSE_SVG : AWAY_PLANE_SVG}
              <span>${escapeHtml(wkLabel)}</span>
            </span>
          </div>
        </div>
      `;
    };

    const renderDeltaInner = (delta, currentVal) => {
      const cls = delta > 0 ? "delta-up" : delta < 0 ? "delta-down" : "delta-flat";
      const base = currentVal - delta;
      const pct = base > 0 && delta !== 0 ? ((delta / base) * 100) : 0;
      const pctTxt = delta !== 0 ? `${pct > 0 ? "+" : ""}${fmtDec(pct, 1)}%` : "0,0%";
      return `
        <div class="delta-pill ${cls}">
          <span class="delta-val">${fmtDeltaEuros(delta)}</span>
          <span class="delta-pct">${pctTxt}</span>
        </div>
      `;
    };

    tbody.innerHTML = shown
      .map((p, idx) => {
        const rankNum = startIdx + idx + 1;
        const rankCls = rankNum === 1 ? "rank-1" : rankNum === 2 ? "rank-2" : rankNum === 3 ? "rank-3" : "";
        const isExpanded = String(state.radarExpandedPlayerId) === String(p.id);
        const thumb = p.img
          ? `<img class="radar-player-img" src="${escapeHtml(p.img)}" alt="${escapeHtml(p.nombre)}" loading="lazy" />`
          : `<span class="radar-player-img radar-player-fallback">⚽</span>`;
        const ownBadgeUrl = badgesMap[String(p.clubId)] || "";
        const ownBadgeHtml = ownBadgeUrl
          ? `<img class="radar-club-crest" src="${escapeHtml(ownBadgeUrl)}" alt="${escapeHtml(p.club)}" loading="lazy" />`
          : "";
        const ownerPill = p.owner
          ? `<span class="radar-owner-pill radar-owner-owned">${escapeHtml(p.owner)}</span>`
          : `<span class="radar-owner-pill radar-owner-free">Libre</span>`;

        const mainRow = `
          <tr>
            <td class="col-radar-player">
              <div class="radar-player-cell">
                <div class="radar-avatar-wrap">
                  <span class="radar-rank-num ${rankCls}">${rankNum}</span>
                  ${thumb}
                  ${ownBadgeHtml}
                </div>
                <div class="manager-info">
                  <span class="manager-name">${escapeHtml(p.nombre)}${statusBadge(p.estado)}</span>
                  <span class="manager-gap">
                    <span class="pos-chip pos-${escapeHtml(p.pos)}">${escapeHtml(p.pos)}</span>${escapeHtml(p.club)}${ownerPill}
                  </span>
                </div>
              </div>
            </td>
            <td class="col-num col-radar-delta">
              <button
                type="button"
                class="delta-toggle-btn ${isExpanded ? "expanded" : ""}"
                data-radar-pid="${escapeHtml(p.id)}"
                aria-expanded="${isExpanded}"
                title="Pulsa para ver el historial diario de ${escapeHtml(p.nombre)}"
              >
                ${renderDeltaInner(p.d24, p.valor)}
                <span class="delta-caret" aria-hidden="true">▾</span>
              </button>
            </td>
            <td class="col-num"><span class="value-amount">${fmtMillones(p.valor)}</span></td>
            <td class="col-next">${renderNextMatchCell(p.clubId)}</td>
            <td class="col-num">
              <div class="delta-pill">
                <span class="pts-total" style="font-size:0.96rem;">${fmtInt(p.puntos)}</span>
                <span class="delta-pct" style="color:var(--text-muted);">${fmtDec(p.media, 1)}/J</span>
              </div>
            </td>
          </tr>
        `;

        return isExpanded ? mainRow + buildRadarHistoryDrawerHtml(p) : mainRow;
      })
      .join("");

    // Evento al pulsar en la casilla de variación diaria (Hoy 24h)
    tbody.querySelectorAll(".delta-toggle-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pid = btn.dataset.radarPid;
        if (String(state.radarExpandedPlayerId) === String(pid)) {
          state.radarExpandedPlayerId = null;
          renderMarketRadar();
          return;
        }
        state.radarExpandedPlayerId = pid;
        if (!state.radarHistoryData) {
          renderMarketRadar(); // muestra estado "Cargando..."
          await ensureMarketHistoryLoaded();
        }
        renderMarketRadar();
      });
    });

    // Eventos dentro del desplegable de historial (14 días vs Histórico completo + Cerrar)
    tbody.querySelectorAll(".radar-range-control .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.radarHistoryRange = btn.dataset.histRange;
        renderMarketRadar();
      });
    });

    tbody.querySelectorAll(".btn-close-history").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.radarExpandedPlayerId = null;
        renderMarketRadar();
      });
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
            <div class="record-buyout-kicker">Clausulazo récord de la temporada</div>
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

  // ---------- Navegación principal por secciones ----------
  const VALID_PAGES = ["clasificacion", "analisis", "mercado", "bote", "apuestas"];

  function setActivePage(pageName, updateHash = true) {
    const page = VALID_PAGES.includes(pageName) ? pageName : "clasificacion";
    state.activePage = page;

    VALID_PAGES.forEach((p) => {
      const view = document.getElementById(`view-${p}`);
      if (view) view.classList.toggle("hidden", p !== page);
    });

    document.querySelectorAll(".main-nav .nav-tab").forEach((btn) => {
      const isAct = btn.dataset.page === page;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", String(isAct));
    });

    if (updateHash && window.location.hash !== `#${page}`) {
      history.replaceState(null, "", `#${page}`);
    }

    // En móvil, al cambiar de pestaña en la barra inferior, subir al inicio suavemente
    if (updateHash && window.innerWidth <= 680 && window.scrollY > 140) {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }

    // Asegurar que las gráficas visibles en la pestaña elegida se ajustan al ancho exacto
    requestAnimationFrame(() => {
      if (page === "clasificacion") {
        state.charts.evolucion?.resize();
        state.charts.valor?.resize();
        state.charts.jornada?.resize();
      } else if (page === "analisis") {
        state.charts.eficiencia?.resize();
        state.charts.h2h?.resize();
      }
    });
  }

  function initMainNavigation() {
    document.querySelectorAll(".main-nav .nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => setActivePage(btn.dataset.page, true));
    });

    window.addEventListener("hashchange", () => {
      const hashPage = window.location.hash.replace(/^#/, "");
      if (VALID_PAGES.includes(hashPage)) setActivePage(hashPage, false);
    });

    const initialHash = window.location.hash.replace(/^#/, "");
    setActivePage(VALID_PAGES.includes(initialHash) ? initialHash : "clasificacion", false);
  }

  // ---------- Casa de Apuestas en vivo (Supabase + PIN 4 dígitos) ----------
  function sbHeaders() {
    const key = state.betting.anonKey;
    const h = {
      apikey: key,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (key.startsWith("eyJ")) {
      h.Authorization = `Bearer ${key}`;
    }
    return h;
  }

  async function sbGet(endpoint) {
    const resp = await fetch(`${state.betting.url}/rest/v1/${endpoint}`, {
      headers: sbHeaders(),
      cache: "no-store",
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 180)}`);
    }
    return resp.json();
  }

  async function sbRpc(fnName, params) {
    const resp = await fetch(`${state.betting.url}/rest/v1/rpc/${fnName}`, {
      method: "POST",
      headers: sbHeaders(),
      body: JSON.stringify(params),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.message || data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  function showBetFeedback(text, kind = "ok") {
    const el = document.getElementById("bet-feedback");
    el.textContent = text;
    el.className = `bet-feedback ${kind}`;
    el.classList.remove("hidden");
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => el.classList.add("hidden"), 5000);
  }

  function syncBetAuthUi() {
    const loginForm = document.getElementById("bet-login-form");
    const userBar = document.getElementById("bet-user-bar");
    const auth = state.betting.auth;

    if (auth) {
      const liveWallet = state.betting.wallets.find((w) => String(w.equipo_id) === String(auth.equipo_id));
      if (liveWallet) auth.balance = Number(liveWallet.balance);
      loginForm.classList.add("hidden");
      userBar.classList.remove("hidden");
      document.getElementById("bet-user-name").textContent = `✅ ${auth.manager_name}`;
      document.getElementById("bet-user-balance").textContent = `🪙 ${fmtInt(auth.balance)} monedas`;
    } else {
      loginForm.classList.remove("hidden");
      userBar.classList.add("hidden");
    }
  }

  function updateBettingNavBadge() {
    const dot = document.getElementById("bet-nav-dot");
    const navBtn = document.getElementById("nav-tab-apuestas");
    if (!dot) return;

    const now = Date.now();
    const openMarkets = state.betting.markets.filter(
      (m) => m.status === "open" && new Date(m.closes_at).getTime() > now
    );
    if (!openMarkets.length) {
      dot.classList.add("hidden");
      if (navBtn) navBtn.removeAttribute("title");
      return;
    }

    const latestWeek = Math.max(...openMarkets.map((m) => Number(m.jornada) || 0));
    const auth = state.betting.auth;

    if (auth) {
      const hasAnySingle = state.betting.bets.some(
        (b) => Number(b.jornada) === latestWeek && String(b.equipo_id) === String(auth.equipo_id) && b.status === "pending"
      );
      const hasAnyCombo = state.betting.comboBets.some(
        (c) => Number(c.jornada) === latestWeek && String(c.equipo_id) === String(auth.equipo_id) && c.status === "pending"
      );
      const showDot = !hasAnySingle && !hasAnyCombo;
      dot.classList.toggle("hidden", !showDot);
      if (navBtn) {
        navBtn.title = showDot
          ? `Tienes mercados abiertos de la Jornada ${latestWeek} sin apostar`
          : `Apuestas de la Jornada ${latestWeek} registradas`;
      }
    } else {
      dot.classList.remove("hidden");
      if (navBtn) {
        navBtn.title = `Mercados abiertos para la Jornada ${latestWeek}`;
      }
    }
  }

  async function loadBettingData() {
    const [wallets, markets, bets, comboBets] = await Promise.all([
      sbGet("betting_wallets?select=*&order=balance.desc"),
      sbGet("betting_markets?select=*&order=jornada.desc,id.asc"),
      sbGet("bets?select=*&order=created_at.desc&limit=120"),
      sbGet("combo_bets?select=*&order=created_at.desc&limit=80").catch(() => []),
    ]);

    state.betting.wallets = Array.isArray(wallets) ? wallets : [];
    state.betting.markets = Array.isArray(markets) ? markets : [];
    state.betting.bets = Array.isArray(bets) ? bets : [];
    state.betting.comboBets = Array.isArray(comboBets) ? comboBets : [];

    syncBetAuthUi();
    updateBettingNavBadge();
    renderTipstersTable();
    renderBettingMarkets();
    renderComboSlip();
    populateBetsJornadaFilter();
    renderBetsFeed();
    renderAchievementsSection();
  }

  function renderTipstersTable() {
    const tbody = document.getElementById("tabla-tipsters");
    const wallets = state.betting.wallets;
    if (!wallets.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="loading-cell">Aún no hay carteras inicializadas.</td></tr>`;
      return;
    }

    tbody.innerHTML = wallets
      .map((w, idx) => {
        const team = state.data.clasificacion.find((t) => String(t.equipo_id) === String(w.equipo_id)) || {
          equipo_id: w.equipo_id,
          manager: w.manager_name,
          avatar: "",
        };
        const pos = idx + 1;
        const posCls = pos === 1 ? "pos-1" : pos === 2 ? "pos-2" : pos === 3 ? "pos-3" : "";
        return `
          <tr>
            <td class="col-pos"><span class="pos-badge ${posCls}">${pos}</span></td>
            <td>
              <div class="manager-cell">
                ${renderAvatarHtml(team)}
                <span class="manager-name">${escapeHtml(w.manager_name)}</span>
              </div>
            </td>
            <td class="col-num"><span class="coins-val">🪙 ${fmtInt(w.balance)}</span></td>
            <td class="col-num">${fmtInt(w.bets_won)}G · ${fmtInt(w.bets_lost)}P</td>
            <td class="col-num hide-sm">${fmtInt(w.total_wagered)}</td>
            <td class="col-num"><span class="trend-up">${fmtInt(w.total_won)}</span></td>
          </tr>
        `;
      })
      .join("");
  }

  function getMarketCategory(mk) {
    const cat = mk?.meta?.category;
    if (cat === "partidos" || cat === "jugadores" || cat === "liga") return cat;
    const t = String(mk?.market_type || "");
    if (t.startsWith("match_") || t === "week_total_goals") return "partidos";
    if (t.startsWith("player_") || t === "gk_clean_sheet") return "jugadores";
    return "liga";
  }

  function syncBetCategoryPanels() {
    const cat = state.betting.activeCategory;
    const isHist = cat === "historial";
    document.getElementById("bet-markets-panel").classList.toggle("hidden", isHist);
    document.getElementById("bet-history-panel").classList.toggle("hidden", !isHist);
    document.querySelectorAll("#bet-category-tabs .bet-cat-btn").forEach((btn) => {
      const act = btn.dataset.betCat === cat;
      btn.classList.toggle("active", act);
      btn.setAttribute("aria-selected", String(act));
    });
  }

  function renderBettingMarkets() {
    const grid = document.getElementById("bet-markets-grid");
    const heading = document.getElementById("bet-markets-heading");
    const sub = document.getElementById("bet-markets-sub");

    const allMarkets = state.betting.markets;
    if (!allMarkets.length) {
      grid.innerHTML = `<div class="loading-cell">Todavía no hay mercados abiertos para la próxima jornada.</div>`;
      return;
    }

    const latestWeek = Math.max(...allMarkets.map((m) => Number(m.jornada) || 0));
    const weekMarketsAll = allMarkets.filter((m) => Number(m.jornada) === latestWeek);

    // Actualizar contadores de cada pestaña interna
    const counts = { liga: 0, partidos: 0, jugadores: 0 };
    weekMarketsAll.forEach((m) => {
      const c = getMarketCategory(m);
      if (counts[c] !== undefined) counts[c] += 1;
    });
    const elLiga = document.getElementById("count-cat-liga");
    const elPart = document.getElementById("count-cat-partidos");
    const elJug = document.getElementById("count-cat-jugadores");
    if (elLiga) elLiga.textContent = String(counts.liga);
    if (elPart) elPart.textContent = String(counts.partidos);
    if (elJug) elJug.textContent = String(counts.jugadores);

    const activeCat = state.betting.activeCategory === "historial" ? "liga" : state.betting.activeCategory;
    const weekMarkets = weekMarketsAll.filter((m) => getMarketCategory(m) === activeCat);
    const sampleCloses = weekMarketsAll[0]?.closes_at;
    const now = Date.now();
    const isAnyOpen = weekMarketsAll.some((m) => m.status === "open" && new Date(m.closes_at).getTime() > now);
    const isComboMode = state.betting.mode === "combo";

    const comboBtn = document.getElementById("btn-mode-combo");
    const comboCount = Object.keys(state.betting.comboSelections).length;
    if (comboBtn) {
      comboBtn.textContent = comboCount > 0 ? `Combinada (${comboCount})` : "Combinada";
    }

    const catLabels = {
      liga: "Apuestas de la Liga",
      partidos: "Partidos de LaLiga",
      jugadores: "Jugadores de vuestras plantillas",
    };
    heading.textContent = `${catLabels[activeCat] || "Mercados"} · Jornada ${latestWeek}`;
    sub.textContent = isAnyOpen
      ? isComboMode
        ? `Modo Combinada: puedes mezclar tantas selecciones de Liga, Partidos y Jugadores como quieras en un mismo boleto (sin límite de cuota).`
        : `Abiertos hasta el inicio de la jornada (${fmtFechaCorta(sampleCloses)}) · Pulsa una cuota para apostar`
      : `Mercados de la Jornada ${latestWeek} (${weekMarketsAll[0]?.status === "settled" ? "liquidados" : "cerrados"})`;

    if (!weekMarkets.length) {
      grid.innerHTML = `<div class="loading-cell">No hay mercados en esta categoría para la Jornada ${latestWeek}.</div>`;
      return;
    }

    const auth = state.betting.auth;

    grid.innerHTML = weekMarkets
      .map((mk) => {
        const closedByTime = new Date(mk.closes_at).getTime() <= now;
        const isOpen = mk.status === "open" && !closedByTime;
        const statusCls = isOpen ? "market-status-open" : mk.status === "settled" ? "market-status-settled" : "market-status-closed";
        const statusTxt = isOpen ? "Abierto" : mk.status === "settled" ? "Liquidado" : "Cerrado";

        const userBet = auth && !isComboMode
          ? state.betting.bets.find(
              (b) => b.market_id === mk.id && String(b.equipo_id) === String(auth.equipo_id) && b.status === "pending"
            )
          : null;

        const selected = isComboMode
          ? state.betting.comboSelections[mk.id]
          : state.betting.selectedOptionByMarket[mk.id];
        const winners = Array.isArray(mk.winning_keys) ? mk.winning_keys : [];
        const options = Array.isArray(mk.options) ? mk.options : [];
        const colsClass = options.length === 3 ? "cols-3" : "";

        const optionsHtml = options
          .map((opt) => {
            const isSel = selected && selected.key === opt.key && !userBet;
            const isWin = mk.status === "settled" && winners.includes(opt.key);
            const disabled = !isOpen || Boolean(userBet);
            return `
              <button
                type="button"
                class="odd-btn ${isSel ? "selected" : ""} ${isWin ? "winner" : ""}"
                data-market-id="${escapeHtml(mk.id)}"
                data-opt-key="${escapeHtml(opt.key)}"
                ${disabled ? "disabled" : ""}
              >
                <span>${isWin ? "✅ " : ""}${escapeHtml(opt.label)}</span>
                <span class="odd-val">${Number(opt.odds).toFixed(2)}</span>
              </button>
            `;
          })
          .join("");

        let bottomHtml = "";
        if (!isComboMode && userBet) {
          const cancelBtn = isOpen
            ? `<button type="button" class="mini-btn btn-cancel-bet" data-bet-id="${escapeHtml(userBet.id)}">✕ Cancelar</button>`
            : "";
          bottomHtml = `
            <div class="active-user-bet">
              <span>Tu apuesta: <strong>${escapeHtml(userBet.selection_label)}</strong> (${fmtInt(userBet.stake)} 🪙 @ ${Number(userBet.odds).toFixed(2)} → <strong>${fmtInt(userBet.potential_payout)} 🪙</strong>)</span>
              ${cancelBtn}
            </div>
          `;
        } else if (!isComboMode && isOpen && selected) {
          const maxBal = auth ? auth.balance : 1000;
          const defaultStake = Math.min(100, Math.max(10, maxBal));
          const estPayout = Math.round(defaultStake * Number(selected.odds));
          bottomHtml = `
            <div class="bet-slip" data-slip-market="${escapeHtml(mk.id)}">
              <div class="bet-slip-head">
                <span>Boleto: <strong>${escapeHtml(selected.label)}</strong> (cuota ${Number(selected.odds).toFixed(2)})</span>
                <button type="button" class="mini-btn btn-close-slip" data-market-id="${escapeHtml(mk.id)}">✕</button>
              </div>
              <div class="bet-slip-controls">
                <input type="number" class="slip-stake-input" min="10" step="10" value="${defaultStake}" aria-label="Monedas a apostar" />
                <button type="button" class="slip-quick-btn" data-amt="50">50</button>
                <button type="button" class="slip-quick-btn" data-amt="100">100</button>
                <button type="button" class="slip-quick-btn" data-amt="250">250</button>
                <button type="button" class="slip-quick-btn" data-amt="all">Todo</button>
              </div>
              <div class="bet-slip-footer">
                <span class="slip-payout">Premio potencial: <strong class="slip-payout-val">${fmtInt(estPayout)} 🪙</strong></span>
                <button type="button" class="bet-primary-btn btn-confirm-bet" data-market-id="${escapeHtml(mk.id)}">
                  ${auth ? "🎰 Confirmar apuesta" : "🔒 Entra con tu PIN arriba"}
                </button>
              </div>
            </div>
          `;
        }

        return `
          <article class="market-card">
            <div class="market-card-top">
              <div>
                <h4 class="market-card-title">${escapeHtml(mk.title)}</h4>
                <p class="market-card-sub">${escapeHtml(mk.subtitle || "")}</p>
              </div>
              <span class="market-status-pill ${statusCls}">${statusTxt}</span>
            </div>
            <div class="odds-grid ${colsClass}">${optionsHtml}</div>
            ${bottomHtml}
          </article>
        `;
      })
      .join("");

    // Eventos de cuotas
    grid.querySelectorAll(".odd-btn:not(:disabled)").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mid = btn.dataset.marketId;
        const key = btn.dataset.optKey;
        const mk = weekMarkets.find((m) => m.id === mid);
        const opt = (mk?.options || []).find((o) => o.key === key);
        if (!opt) return;

        if (state.betting.mode === "combo") {
          const cur = state.betting.comboSelections[mid];
          if (cur && cur.key === opt.key) {
            delete state.betting.comboSelections[mid];
          } else {
            state.betting.comboSelections[mid] = {
              market_id: mid,
              market_title: mk.title,
              key: opt.key,
              label: opt.label,
              odds: Number(opt.odds),
            };
          }
          renderBettingMarkets();
          renderComboSlip();
        } else {
          state.betting.selectedOptionByMarket[mid] = opt;
          renderBettingMarkets();
        }
      });
    });

    // Cerrar boleto
    grid.querySelectorAll(".btn-close-slip").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete state.betting.selectedOptionByMarket[btn.dataset.marketId];
        renderBettingMarkets();
      });
    });

    // Botones rápidos de monedas y cálculo de ganancia en vivo
    grid.querySelectorAll(".bet-slip").forEach((slip) => {
      const mid = slip.dataset.slipMarket;
      const opt = state.betting.selectedOptionByMarket[mid];
      const input = slip.querySelector(".slip-stake-input");
      const out = slip.querySelector(".slip-payout-val");
      const updatePayout = () => {
        const val = Math.max(0, parseInt(input.value, 10) || 0);
        out.textContent = `${fmtInt(Math.round(val * Number(opt.odds)))} 🪙`;
      };
      input.addEventListener("input", updatePayout);
      slip.querySelectorAll(".slip-quick-btn").forEach((qbtn) => {
        qbtn.addEventListener("click", () => {
          const amt = qbtn.dataset.amt;
          if (amt === "all") {
            input.value = String(state.betting.auth ? state.betting.auth.balance : 1000);
          } else {
            input.value = amt;
          }
          updatePayout();
        });
      });

      const confirmBtn = slip.querySelector(".btn-confirm-bet");
      confirmBtn.addEventListener("click", async () => {
        if (!state.betting.auth) {
          showBetFeedback("Introduce primero tu mánager y PIN de 4 dígitos arriba para apostar.", "err");
          document.getElementById("bet-login-pin").focus();
          return;
        }
        const stake = parseInt(input.value, 10) || 0;
        confirmBtn.disabled = true;
        confirmBtn.textContent = "Enviando...";
        try {
          const res = await sbRpc("place_bet", {
            p_equipo_id: state.betting.auth.equipo_id,
            p_pin: state.betting.auth.pin,
            p_market_id: mid,
            p_selection_key: opt.key,
            p_stake: stake,
          });
          if (!res || !res.ok) {
            showBetFeedback(res?.error || "No se pudo registrar la apuesta.", "err");
            confirmBtn.disabled = false;
            confirmBtn.textContent = "🎰 Confirmar apuesta";
            return;
          }
          state.betting.auth.balance = Number(res.new_balance);
          delete state.betting.selectedOptionByMarket[mid];
          showBetFeedback(
            `✅ ¡Apuesta confirmada! ${fmtInt(stake)} 🪙 a "${opt.label}" (premio potencial: ${fmtInt(res.potential_payout)} 🪙).`,
            "ok"
          );
          await loadBettingData();
        } catch (err) {
          showBetFeedback(`Error al apostar: ${err.message}`, "err");
          confirmBtn.disabled = false;
          confirmBtn.textContent = "🎰 Confirmar apuesta";
        }
      });
    });

    // Cancelar apuesta propia antes del cierre
    grid.querySelectorAll(".btn-cancel-bet").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!state.betting.auth) return;
        btn.disabled = true;
        try {
          const res = await sbRpc("cancel_bet", {
            p_equipo_id: state.betting.auth.equipo_id,
            p_pin: state.betting.auth.pin,
            p_bet_id: btn.dataset.betId,
          });
          if (!res || !res.ok) {
            showBetFeedback(res?.error || "No se pudo cancelar la apuesta.", "err");
            btn.disabled = false;
            return;
          }
          state.betting.auth.balance = Number(res.new_balance);
          showBetFeedback("↩️ Apuesta cancelada. Se te ha devuelto el 100% de las monedas.", "ok");
          await loadBettingData();
        } catch (err) {
          showBetFeedback(`Error al cancelar: ${err.message}`, "err");
          btn.disabled = false;
        }
      });
    });
  }

  function renderComboSlip() {
    const panel = document.getElementById("combo-slip-panel");
    if (!panel) return;
    if (state.betting.mode !== "combo") {
      panel.classList.add("hidden");
      return;
    }

    panel.classList.remove("hidden");
    const legs = Object.values(state.betting.comboSelections);
    const auth = state.betting.auth;

    if (!legs.length) {
      panel.innerHTML = `
        <div class="combo-slip-top">
          <h4 class="combo-slip-title">🔥 Boleto de Apuesta Combinada</h4>
          <span class="combo-odds-badge">0 selecciones</span>
        </div>
        <div class="combo-empty-hint">
          Pulsa en <strong>2 o más mercados distintos</strong> de arriba para multiplicar sus cuotas. Si falla una sola selección, falla toda la combinada.
        </div>
      `;
      return;
    }

    const rawOdds = legs.reduce((acc, l) => acc * Number(l.odds || 1), 1);
    const combinedOdds = Number(rawOdds.toFixed(2));
    const maxBal = auth ? auth.balance : 1000;
    const defaultStake = Math.min(50, Math.max(10, maxBal));
    const estPayout = Math.round(defaultStake * combinedOdds);
    const canSubmit = legs.length >= 2;

    panel.innerHTML = `
      <div class="combo-slip-top">
        <h4 class="combo-slip-title">🔥 Boleto de Apuesta Combinada (${legs.length} ${legs.length === 1 ? "selección" : "selecciones"})</h4>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="combo-odds-badge">Cuota total: ×${fmtDec(combinedOdds, 2)}</span>
          <button type="button" id="btn-combo-clear" class="mini-btn">Vaciar</button>
        </div>
      </div>

      <div class="combo-legs-list">
        ${legs
          .map(
            (l) => `
              <div class="combo-leg-item">
                <div class="combo-leg-info">
                  <div class="combo-leg-market">${escapeHtml(l.market_title)}</div>
                  <div class="combo-leg-pick">${escapeHtml(l.label)}</div>
                </div>
                <div class="combo-leg-right">
                  <span class="odd-val">${Number(l.odds).toFixed(2)}</span>
                  <button type="button" class="mini-btn btn-remove-leg" data-market-id="${escapeHtml(l.market_id)}" title="Quitar">✕</button>
                </div>
              </div>
            `
          )
          .join("")}
      </div>

      ${
        canSubmit
          ? `
            <div class="bet-slip-controls">
              <input type="number" id="combo-stake-input" class="slip-stake-input" min="10" step="10" value="${defaultStake}" aria-label="Monedas para la combinada" />
              <button type="button" class="slip-quick-btn combo-quick-btn" data-amt="25">25</button>
              <button type="button" class="slip-quick-btn combo-quick-btn" data-amt="50">50</button>
              <button type="button" class="slip-quick-btn combo-quick-btn" data-amt="100">100</button>
              <button type="button" class="slip-quick-btn combo-quick-btn" data-amt="250">250</button>
              <button type="button" class="slip-quick-btn combo-quick-btn" data-amt="all">Todo</button>
            </div>
            <div class="bet-slip-footer">
              <span class="slip-payout">Premio potencial: <strong id="combo-payout-val">${fmtInt(estPayout)} 🪙</strong></span>
              <button type="button" id="btn-confirm-combo" class="bet-primary-btn">
                ${auth ? "🔥 Confirmar combinada" : "🔒 Entra con tu PIN arriba"}
              </button>
            </div>
          `
          : `<div class="combo-empty-hint">Selecciona al menos <strong>1 mercado más</strong> arriba para activar la combinada.</div>`
      }
    `;

    panel.querySelector("#btn-combo-clear")?.addEventListener("click", () => {
      state.betting.comboSelections = {};
      renderBettingMarkets();
      renderComboSlip();
    });

    panel.querySelectorAll(".btn-remove-leg").forEach((btn) => {
      btn.addEventListener("click", () => {
        delete state.betting.comboSelections[btn.dataset.marketId];
        renderBettingMarkets();
        renderComboSlip();
      });
    });

    if (canSubmit) {
      const input = panel.querySelector("#combo-stake-input");
      const out = panel.querySelector("#combo-payout-val");
      const updateOut = () => {
        const val = Math.max(0, parseInt(input.value, 10) || 0);
        out.textContent = `${fmtInt(Math.round(val * combinedOdds))} 🪙`;
      };
      input.addEventListener("input", updateOut);
      panel.querySelectorAll(".combo-quick-btn").forEach((qbtn) => {
        qbtn.addEventListener("click", () => {
          input.value = qbtn.dataset.amt === "all"
            ? String(state.betting.auth ? state.betting.auth.balance : 1000)
            : qbtn.dataset.amt;
          updateOut();
        });
      });

      const confirmBtn = panel.querySelector("#btn-confirm-combo");
      confirmBtn.addEventListener("click", async () => {
        if (!state.betting.auth) {
          showBetFeedback("Introduce primero tu mánager y PIN de 4 dígitos arriba para apostar.", "err");
          document.getElementById("bet-login-pin").focus();
          return;
        }
        const stake = parseInt(input.value, 10) || 0;
        confirmBtn.disabled = true;
        confirmBtn.textContent = "Enviando...";
        try {
          const payloadLegs = legs.map((l) => ({ market_id: l.market_id, selection_key: l.key }));
          const res = await sbRpc("place_combo_bet", {
            p_equipo_id: state.betting.auth.equipo_id,
            p_pin: state.betting.auth.pin,
            p_legs: payloadLegs,
            p_stake: stake,
          });
          if (!res || !res.ok) {
            showBetFeedback(res?.error || "No se pudo registrar la combinada.", "err");
            confirmBtn.disabled = false;
            confirmBtn.textContent = "🔥 Confirmar combinada";
            return;
          }
          state.betting.auth.balance = Number(res.new_balance);
          state.betting.comboSelections = {};
          showBetFeedback(
            `🔥 ¡Combinada confirmada! ${fmtInt(stake)} 🪙 @ ${fmtDec(Number(res.combined_odds), 2)} (premio potencial: ${fmtInt(res.potential_payout)} 🪙).`,
            "ok"
          );
          await loadBettingData();
        } catch (err) {
          showBetFeedback(`Error al registrar la combinada: ${err.message}`, "err");
          confirmBtn.disabled = false;
          confirmBtn.textContent = "🔥 Confirmar combinada";
        }
      });
    }
  }

  function populateBetsJornadaFilter() {
    const sel = document.getElementById("filtro-apuestas-jornada");
    const allItems = [...state.betting.bets, ...state.betting.comboBets];
    const weeks = [...new Set(allItems.map((b) => Number(b.jornada)).filter(Boolean))].sort((a, b) => b - a);
    const current = state.betting.jornadaFilter;
    sel.innerHTML = '<option value="todas">Todas</option>';
    weeks.forEach((w) => {
      const opt = document.createElement("option");
      opt.value = String(w);
      opt.textContent = `Jornada ${w}`;
      sel.appendChild(opt);
    });
    sel.value = weeks.map(String).includes(current) ? current : "todas";
    state.betting.jornadaFilter = sel.value;
  }

  function renderBetsFeed() {
    const feed = document.getElementById("bets-feed");
    const filterW = state.betting.jornadaFilter;
    const marketsById = Object.fromEntries(state.betting.markets.map((m) => [m.id, m]));
    const auth = state.betting.auth;
    const now = Date.now();

    const unified = [
      ...state.betting.bets.map((b) => ({ kind: "single", ...b })),
      ...state.betting.comboBets.map((c) => ({ kind: "combo", ...c })),
    ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    const rows = filterW === "todas"
      ? unified
      : unified.filter((b) => String(b.jornada) === filterW);

    if (!rows.length) {
      feed.innerHTML = `<div class="loading-cell">Todavía no hay apuestas registradas. ¡Sé el primero en mojarte!</div>`;
      return;
    }

    feed.innerHTML = rows
      .map((b) => {
        const team = state.data.clasificacion.find((t) => String(t.equipo_id) === String(b.equipo_id)) || {
          equipo_id: b.equipo_id,
          manager: b.manager_name,
          avatar: "",
        };

        let badgeCls = "bet-st-pending";
        let badgeTxt = `⏳ Pendiente (gana ${fmtInt(b.potential_payout)} 🪙)`;
        if (b.status === "won") {
          badgeCls = "bet-st-won";
          badgeTxt = `✅ Ganada (+${fmtInt(b.payout)} 🪙)`;
        } else if (b.status === "lost") {
          badgeCls = "bet-st-lost";
          badgeTxt = "❌ Fallada";
        } else if (b.status === "refunded") {
          badgeCls = "bet-st-refunded";
          badgeTxt = "↩️ Devuelta";
        }

        if (b.kind === "combo") {
          const legs = Array.isArray(b.legs) ? b.legs : [];
          const canCancel =
            auth &&
            String(auth.equipo_id) === String(b.equipo_id) &&
            b.status === "pending" &&
            legs.every((lg) => {
              const mk = marketsById[lg.market_id];
              return mk && mk.status === "open" && new Date(mk.closes_at).getTime() > now;
            });

          const legsHtml = legs
            .map((lg) => {
              const icon = lg.status === "won" ? "✅" : lg.status === "lost" ? "❌" : lg.status === "refunded" ? "↩️" : "⏳";
              const cls = lg.status === "won" ? "leg-won" : lg.status === "lost" ? "leg-lost" : "";
              return `<span class="combo-feed-leg-pill ${cls}">${icon} ${escapeHtml(lg.selection_label)} (@ ${Number(lg.odds).toFixed(2)})</span>`;
            })
            .join("");

          return `
            <div class="bet-row">
              <div class="bet-row-left">
                ${renderAvatarHtml(team)}
                <div>
                  <div class="bet-row-title">
                    <span class="combo-tag">🔥 COMBINADA ×${fmtDec(Number(b.combined_odds), 2)}</span>
                    <strong>${escapeHtml(b.manager_name)}</strong> apostó <span class="coins-val">${fmtInt(b.stake)} 🪙</span> (${legs.length} selecciones)
                  </div>
                  <div class="combo-feed-legs">${legsHtml}</div>
                  <div class="bet-row-sub">Jornada ${b.jornada} · ${fmtFechaCorta(b.created_at)}</div>
                </div>
              </div>
              <div class="bet-row-right">
                <span class="bet-status-badge ${badgeCls}">${badgeTxt}</span>
                ${canCancel ? `<button type="button" class="mini-btn btn-cancel-combo" data-combo-id="${escapeHtml(b.id)}">✕ Cancelar</button>` : ""}
              </div>
            </div>
          `;
        }

        const mkTitle = marketsById[b.market_id]?.title || `Jornada ${b.jornada}`;
        return `
          <div class="bet-row">
            <div class="bet-row-left">
              ${renderAvatarHtml(team)}
              <div>
                <div class="bet-row-title">
                  <strong>${escapeHtml(b.manager_name)}</strong> apostó <span class="coins-val">${fmtInt(b.stake)} 🪙</span> a <strong>${escapeHtml(b.selection_label)}</strong> (@ ${Number(b.odds).toFixed(2)})
                </div>
                <div class="bet-row-sub">${escapeHtml(mkTitle)} · ${fmtFechaCorta(b.created_at)}</div>
              </div>
            </div>
            <div class="bet-row-right">
              <span class="bet-status-badge ${badgeCls}">${badgeTxt}</span>
            </div>
          </div>
        `;
      })
      .join("");

    // Cancelar combinadas propias desde el feed
    feed.querySelectorAll(".btn-cancel-combo").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!state.betting.auth) return;
        btn.disabled = true;
        try {
          const res = await sbRpc("cancel_combo_bet", {
            p_equipo_id: state.betting.auth.equipo_id,
            p_pin: state.betting.auth.pin,
            p_combo_id: btn.dataset.comboId,
          });
          if (!res || !res.ok) {
            showBetFeedback(res?.error || "No se pudo cancelar la combinada.", "err");
            btn.disabled = false;
            return;
          }
          state.betting.auth.balance = Number(res.new_balance);
          showBetFeedback("↩️ Combinada cancelada. Se te ha devuelto el 100% de las monedas.", "ok");
          await loadBettingData();
        } catch (err) {
          showBetFeedback(`Error al cancelar la combinada: ${err.message}`, "err");
          btn.disabled = false;
        }
      });
    });
  }

  async function initBettingSection() {
    const cfg = state.data.meta?.supabase;
    const navTab = document.getElementById("nav-tab-apuestas");
    if (!cfg || !cfg.url || !cfg.anon_key) {
      if (navTab) navTab.classList.add("hidden");
      return;
    }

    state.betting.url = cfg.url.replace(/\/+$/, "");
    state.betting.anonKey = cfg.anon_key;
    if (navTab) navTab.classList.remove("hidden");

    // Pestañas internas de Apuestas (Liga / Partidos / Jugadores / Ranking & Historial)
    document.querySelectorAll("#bet-category-tabs .bet-cat-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.betting.activeCategory = btn.dataset.betCat;
        syncBetCategoryPanels();
        if (state.betting.activeCategory !== "historial") {
          renderBettingMarkets();
          renderComboSlip();
        }
      });
    });
    syncBetCategoryPanels();

    // Poblar selector de mánagers activos para login
    const sel = document.getElementById("bet-login-manager");
    const activeTeams = state.data.clasificacion.filter(isManagerActive);
    sel.innerHTML = activeTeams
      .map((t) => `<option value="${escapeHtml(t.equipo_id)}">${escapeHtml(t.manager)}</option>`)
      .join("");

    // Restaurar sesión (primero sesión actual, luego PIN recordado en este dispositivo)
    try {
      const savedSession = sessionStorage.getItem("laliga_bet_auth");
      const savedLocal = localStorage.getItem("laliga_bet_auth_saved");
      const raw = savedSession || savedLocal;
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.equipo_id && parsed.pin) {
          state.betting.auth = parsed;
          // Verificar silenciosamente en segundo plano que el PIN sigue siendo válido
          sbRpc("verify_manager_pin", { p_equipo_id: parsed.equipo_id, p_pin: parsed.pin })
            .then((res) => {
              if (!res || !res.ok) {
                state.betting.auth = null;
                try {
                  sessionStorage.removeItem("laliga_bet_auth");
                  localStorage.removeItem("laliga_bet_auth_saved");
                } catch {}
                syncBetAuthUi();
                updateBettingNavBadge();
                renderBettingMarkets();
              } else {
                state.betting.auth.balance = Number(res.balance);
                syncBetAuthUi();
                updateBettingNavBadge();
              }
            })
            .catch(() => {});
        }
      }
    } catch {}

    const doLogin = async () => {
      const equipoId = sel.value;
      const pinInput = document.getElementById("bet-login-pin");
      const rememberCheck = document.getElementById("bet-remember-pin");
      const pin = pinInput.value.trim();
      if (!/^\d{4}$/.test(pin)) {
        showBetFeedback("Introduce un PIN válido de 4 números.", "err");
        pinInput.focus();
        return;
      }
      const btn = document.getElementById("btn-bet-login");
      btn.disabled = true;
      btn.textContent = "Verificando...";
      try {
        const res = await sbRpc("verify_manager_pin", { p_equipo_id: equipoId, p_pin: pin });
        if (!res || !res.ok) {
          showBetFeedback(res?.error || "PIN incorrecto.", "err");
          return;
        }
        state.betting.auth = {
          equipo_id: res.equipo_id,
          manager_name: res.manager_name,
          balance: Number(res.balance),
          pin,
        };
        try {
          const serialized = JSON.stringify(state.betting.auth);
          sessionStorage.setItem("laliga_bet_auth", serialized);
          if (rememberCheck && rememberCheck.checked) {
            localStorage.setItem("laliga_bet_auth_saved", serialized);
          } else {
            localStorage.removeItem("laliga_bet_auth_saved");
          }
        } catch {}
        pinInput.value = "";
        showBetFeedback(`✅ Bienvenido, ${res.manager_name}. Tienes ${fmtInt(res.balance)} monedas listas para apostar.`, "ok");
        syncBetAuthUi();
        updateBettingNavBadge();
        renderBettingMarkets();
        renderComboSlip();
        renderBetsFeed();
      } catch (err) {
        showBetFeedback(`Error conectando con Supabase: ${err.message}`, "err");
      } finally {
        btn.disabled = false;
        btn.textContent = "🔓 Entrar";
      }
    };

    document.getElementById("btn-bet-login").addEventListener("click", doLogin);
    document.getElementById("bet-login-pin").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") doLogin();
    });

    document.getElementById("btn-bet-logout").addEventListener("click", () => {
      state.betting.auth = null;
      state.betting.selectedOptionByMarket = {};
      state.betting.comboSelections = {};
      try {
        sessionStorage.removeItem("laliga_bet_auth");
        localStorage.removeItem("laliga_bet_auth_saved");
      } catch {}
      syncBetAuthUi();
      updateBettingNavBadge();
      renderBettingMarkets();
      renderComboSlip();
      renderBetsFeed();
    });

    // Alternar modo Individual / Combinada
    const betModeBtns = document.querySelectorAll("#bet-mode-control .seg-btn");
    betModeBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        state.betting.mode = btn.dataset.betMode;
        betModeBtns.forEach((b) => {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        renderBettingMarkets();
        renderComboSlip();
      });
    });

    document.getElementById("btn-bet-refresh").addEventListener("click", () => {
      loadBettingData().catch((err) => showBetFeedback(`Error actualizando: ${err.message}`, "err"));
    });

    document.getElementById("filtro-apuestas-jornada").addEventListener("change", (ev) => {
      state.betting.jornadaFilter = ev.target.value;
      renderBetsFeed();
    });

    try {
      await loadBettingData();
    } catch (err) {
      console.error("Error cargando apuestas de Supabase:", err);
      showBetFeedback(`No se pudo cargar la Casa de Apuestas (${err.message}).`, "err");
    }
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
      initMainNavigation();
      initPwaSupport();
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
      initPitchSection();
      initAchievementsSection();
      renderEfficiencyChart();
      renderTrophies();
      initHeadToHead();
      initMarketRadar();
      initMarketSection();
      renderFinesSection();
      initBettingSection();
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
