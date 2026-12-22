/* ==========================================================================
   LaLiga Fantasy — Lógica de visualización (solo lee ./datos.json)
   ========================================================================== */

(() => {
  "use strict";

  // Paleta de alto contraste y distinguible sobre fondo oscuro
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
    firstPayableWeek: 4,  // J1-J3 fueron de iniciación (no se cuentan)
    lastCents: 150,       // Último clasificado: 1,50 €
    secondLastCents: 50,  // Segundo más bajo: 0,50 €
    // Mánagers inactivos: excluidos a partir de la jornada indicada (incluida)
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
    selectedJornada: null,
    finesManagerFilter: "todos",
    finesResult: null,
    sortKey: "puntos_totales",
    sortAsc: false,
    chartMode: "acumulados", // 'acumulados' | 'jornada' | 'posicion'
    visibleManagers: new Set(),
    charts: {
      evolucion: null,
      valor: null,
      jornada: null,
    },
  };

  // ---------- Formateadores ----------
  const fmtInt = (n) => new Intl.NumberFormat("es-ES").format(Math.round(Number(n) || 0));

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

    // 1. Líder
    const orderedByPts = [...clasificacion].sort((a, b) => b.puntos_totales - a.puntos_totales);
    const lider = orderedByPts[0];
    const segundo = orderedByPts[1];
    document.getElementById("kpi-lider-nombre").textContent = lider.manager;
    const diffText = segundo ? ` (+${fmtInt(lider.puntos_totales - segundo.puntos_totales)} sobre ${segundo.manager})` : "";
    document.getElementById("kpi-lider-sub").textContent = `${fmtInt(lider.puntos_totales)} pts${diffText}`;

    // 2. MVP última jornada
    const lastKey = String(ultimaJ);
    const orderedLast = [...clasificacion].sort(
      (a, b) => (b.puntos_por_jornada?.[lastKey] ?? b.puntos_ultima_jornada ?? 0) - (a.puntos_por_jornada?.[lastKey] ?? a.puntos_ultima_jornada ?? 0)
    );
    const mvp = orderedLast[0];
    const mvpPts = mvp.puntos_por_jornada?.[lastKey] ?? mvp.puntos_ultima_jornada ?? 0;
    document.getElementById("kpi-mvp-nombre").textContent = mvp.manager;
    document.getElementById("kpi-mvp-sub").textContent = `${fmtInt(mvpPts)} pts en la J${ultimaJ}`;

    // 3. Plantilla más valiosa
    const orderedVal = [...clasificacion].sort((a, b) => b.valor_plantilla - a.valor_plantilla);
    const rico = orderedVal[0];
    document.getElementById("kpi-valor-nombre").textContent = rico.manager;
    document.getElementById("kpi-valor-sub").textContent = fmtMillones(rico.valor_plantilla);

    // 4. Récord histórico de una jornada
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
        const color = state.colors[team.equipo_id] || "#38bdf8";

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

        const pctVal = Math.max(3, Math.round((team.valor_plantilla / maxVal) * 100));
        const hasCustomAvatar = team.avatar && !team.avatar.includes("default.png");
        const avatarInner = hasCustomAvatar
          ? `<img src="${escapeHtml(team.avatar)}" alt="${escapeHtml(team.manager)}" loading="lazy" />`
          : escapeHtml(getInitials(team.manager));

        return `
          <tr>
            <td class="col-pos">
              <div class="pos-wrap">
                <span class="pos-badge ${posClass}">${team.posicion}</span>
                ${trendHtml}
              </div>
            </td>
            <td>
              <div class="manager-cell">
                <span class="avatar" style="background:${color}22; border-color:${color}; color:${color};">${avatarInner}</span>
                <div class="manager-info">
                  <span class="manager-name">${escapeHtml(team.manager)}</span>
                  <span class="manager-gap">${gapText}</span>
                </div>
              </div>
            </td>
            <td class="col-num"><span class="pts-total">${fmtInt(team.puntos_totales)}</span></td>
            <td class="col-num"><span class="pts-jornada ${jBadgeClass}">${fmtInt(jPts)}</span></td>
            <td class="col-num hide-sm">${Number(team.media_por_jornada || 0).toLocaleString("es-ES", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</td>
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

  // ---------- Chips de mánagers para la gráfica de evolución ----------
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
          if (state.visibleManagers.size > 1) {
            state.visibleManagers.delete(team.equipo_id);
          }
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

    if (state.charts.evolucion) {
      state.charts.evolucion.destroy();
    }

    const isPosition = state.chartMode === "posicion";

    state.charts.evolucion = new Chart(ctx, {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: "index",
          intersect: false,
        },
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
                if (isPosition) return ` ${context.dataset.label}: ${v}º puesto`;
                return ` ${context.dataset.label}: ${fmtInt(v)} pts`;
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
    const buttons = document.querySelectorAll(".seg-btn");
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
  }

  // ---------- Gráfica 2: Valor de plantilla ----------
  function renderValueChart() {
    const ctx = document.getElementById("chart-valor").getContext("2d");
    const sorted = [...state.data.clasificacion].sort((a, b) => b.valor_plantilla - a.valor_plantilla);

    if (state.charts.valor) {
      state.charts.valor.destroy();
    }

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
            ticks: {
              color: "#94a3b8",
              callback: (v) => `${v}M`,
            },
          },
          y: {
            grid: { display: false },
            ticks: {
              color: "#f8fafc",
              font: { weight: "600", size: 12 },
            },
          },
        },
      },
    });
  }

  // ---------- Gráfica 3: Puntos de la jornada seleccionada ----------
  function renderJornadaBarChart() {
    const ctx = document.getElementById("chart-jornada").getContext("2d");
    const jKey = state.selectedJornada;
    const subtitle = document.getElementById("subtitulo-jornada-barras");
    subtitle.textContent = jKey
      ? `Puntuación obtenida por cada equipo en la Jornada ${jKey}`
      : "Sin jornadas registradas";

    const sorted = [...state.data.clasificacion].sort((a, b) => {
      const pa = jKey ? (a.puntos_por_jornada?.[jKey] ?? 0) : 0;
      const pb = jKey ? (b.puntos_por_jornada?.[jKey] ?? 0) : 0;
      return pb - pa;
    });

    if (state.charts.jornada) {
      state.charts.jornada.destroy();
    }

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
            ticks: {
              color: "#f8fafc",
              font: { weight: "600", size: 12 },
            },
          },
        },
      },
    });
  }

  // ---------- Cálculo de bote y deudas por jornada ----------
  function getInactiveFromWeek(team) {
    const byId = FINES_CONFIG.inactiveFromWeekById[String(team.equipo_id)];
    if (byId) return byId;
    const upper = String(team.manager || "").trim().toUpperCase();
    for (const [prefix, week] of Object.entries(FINES_CONFIG.inactiveFromWeekByPrefix)) {
      if (upper.startsWith(prefix.toUpperCase())) return week;
    }
    return null;
  }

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

      // Filtrar solo los mánagers activos en esta jornada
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

      const lastPayers = lowestScore !== null
        ? activeEntries.filter((e) => e.pts === lowestScore)
        : [];
      const secondPayers = secondLowestScore !== null
        ? activeEntries.filter((e) => e.pts === secondLowestScore)
        : [];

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

      weeklyBreakdown.push({
        jornada: jNum,
        lastPayers,
        secondPayers,
        weekCents,
      });
    });

    const summaryList = Object.values(summaryMap).sort((a, b) => {
      if (b.totalCents !== a.totalCents) return b.totalCents - a.totalCents;
      if (b.lastCount !== a.lastCount) return b.lastCount - a.lastCount;
      return a.team.posicion - b.team.posicion;
    });

    return {
      grandTotalCents,
      summaryList,
      weeklyBreakdown,
    };
  }

  function renderFinesSection() {
    const result = computeFines(state.data.clasificacion, state.data.jornadas);
    state.finesResult = result;

    document.getElementById("bote-total-valor").textContent = fmtEuros(result.grandTotalCents);

    // 1. Tabla resumen por mánager
    const tbodyResumen = document.getElementById("tabla-multas-resumen");
    const maxCents = Math.max(...result.summaryList.map((r) => r.totalCents), 1);

    tbodyResumen.innerHTML = result.summaryList
      .map((rec) => {
        const { team, inactiveFrom, lastCount, secondCount, totalCents } = rec;
        const color = state.colors[team.equipo_id] || "#38bdf8";
        const hasCustomAvatar = team.avatar && !team.avatar.includes("default.png");
        const avatarInner = hasCustomAvatar
          ? `<img src="${escapeHtml(team.avatar)}" alt="${escapeHtml(team.manager)}" loading="lazy" />`
          : escapeHtml(getInitials(team.manager));
        const inactiveHtml = inactiveFrom
          ? `<span class="inactive-tag" title="Excluido del recuento desde la jornada ${inactiveFrom} incluida">Inactivo desde J${inactiveFrom}</span>`
          : "";
        const pct = totalCents > 0 ? Math.max(6, Math.round((totalCents / maxCents) * 100)) : 0;

        return `
          <tr>
            <td>
              <div class="manager-cell">
                <span class="avatar" style="background:${color}22; border-color:${color}; color:${color};">${avatarInner}</span>
                <div class="manager-info">
                  <span class="manager-name">${escapeHtml(team.manager)}${inactiveHtml}</span>
                  <span class="manager-gap">${lastCount + secondCount} jornada(s) con multa</span>
                </div>
              </div>
            </td>
            <td class="col-num">
              <span class="fine-count ${lastCount > 0 ? "fine-count-last" : "fine-count-zero"}">${lastCount}×</span>
            </td>
            <td class="col-num">
              <span class="fine-count ${secondCount > 0 ? "fine-count-second" : "fine-count-zero"}">${secondCount}×</span>
            </td>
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

    // 2. Poblar filtro de mánager para el desglose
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
        // Si está filtrado a un mánager concreto, mostramos lo que pagó ese mánager esa jornada
        let amountCents = w.weekCents;
        if (filterId !== "todos") {
          const paidLast = w.lastPayers.some((p) => p.team.equipo_id === filterId);
          const paidSecond = w.secondPayers.some((p) => p.team.equipo_id === filterId);
          amountCents = (paidLast ? FINES_CONFIG.lastCents : 0) + (paidSecond ? FINES_CONFIG.secondLastCents : 0);
        }

        return `
          <tr>
            <td class="col-jornada">
              <span class="jornada-tag">J${w.jornada}</span>
            </td>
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
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!data || !Array.isArray(data.clasificacion)) {
        throw new Error("El formato de datos.json no es válido.");
      }

      state.data = data;
      data.clasificacion.forEach((team, idx) => {
        state.colors[team.equipo_id] = PALETTE[idx % PALETTE.length];
        state.visibleManagers.add(team.equipo_id);
      });

      renderHeaderAndKpis();
      populateJornadaSelector();
      bindTableSorting();
      bindModeButtons();
      renderTable();
      renderManagerChips();
      renderEvolutionChart();
      renderValueChart();
      renderJornadaBarChart();
      renderFinesSection();
    } catch (err) {
      console.error("Error cargando datos.json:", err);
      const isFileProtocol = window.location.protocol === "file:";
      const hint = isFileProtocol
        ? "<br><br><strong>Consejo:</strong> Si abriste <code>index.html</code> con doble clic desde la carpeta, los navegadores bloquean la lectura local de <code>datos.json</code> por seguridad. Ejecuta <code>python -m http.server 8000</code> en la terminal y entra en <code>http://localhost:8000</code> (en GitHub Pages funcionará directo sin hacer nada)."
        : "";
      showError(`No se pudo cargar <code>datos.json</code> (${escapeHtml(err.message)}).${hint}`);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
