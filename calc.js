/*
 * calc.js — Cálculos contables de SalonPro (sin pantalla, sin Firebase).
 *
 * Todo lo que es dinero e inventario se calcula aquí a partir de los registros:
 *  - el STOCK y el COSTO PROMEDIO no se guardan: se recalculan repasando, por fecha,
 *    la compra de cada producto, los trabajos que lo gastaron y los ajustes de inventario;
 *  - los COBROS PENDIENTES salen de los pagos anotados en cada trabajo;
 *  - el CIERRE DE MES resume todo un mes.
 *
 * Se carga en el navegador (window.SalonCalc) y también en Node para las pruebas.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SalonCalc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EPOCH = '0000-00-00';
  const FAR = '9999-99-99';

  // ---------- utilidades ----------
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const round2 = (n) => Math.round((num(n) + Number.EPSILON) * 100) / 100;
  const round3 = (n) => Math.round((num(n) + Number.EPSILON) * 1000) / 1000;

  function normName(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function pad(n) { return String(n).padStart(2, '0'); }
  function isoUTC(d) { return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
  function parseISO(s) { const [y, m, d] = String(s).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }

  function monthStart(ym) { return `${ym}-01`; }
  function monthEnd(ym) {
    const [y, m] = ym.split('-').map(Number);
    return `${ym}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
  }
  function addMonths(ym, k) {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + k, 1));
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  }
  function prevDay(iso) { const d = parseISO(iso); d.setUTCDate(d.getUTCDate() - 1); return isoUTC(d); }
  function daysBetween(a, b) { return Math.round((parseISO(b) - parseISO(a)) / 86400000); }

  // ---------- inventario derivado ----------
  /**
   * Repasa en orden de fecha todo lo que mueve el inventario y devuelve, por producto:
   * stock, avgCost (costo promedio ponderado), consumed (onzas gastadas en trabajos),
   * purchasedOz/purchasedValue, adjustOz (neto de ajustes) y adjustValue (pérdida si es positivo).
   * asOf (AAAA-MM-DD) limita el repaso hasta esa fecha inclusive.
   */
  function inventory(data, asOf) {
    const cutoff = asOf || FAR;
    const products = data.products || [];
    const st = {};
    products.forEach((p) => {
      st[p.id] = { stock: 0, avgCost: 0, consumed: 0, purchasedOz: 0, purchasedValue: 0, adjustOz: 0, adjustValue: 0 };
    });

    const events = [];
    let seq = 0;
    products.forEach((p) => {
      events.push({ date: p.openingDate || EPOCH, order: 0, seq: seq++, type: 'open', p });
      (p.adjustments || []).forEach((a) => events.push({ date: a.date || EPOCH, order: 2, seq: seq++, type: 'adj', id: p.id, a }));
    });
    (data.purchases || []).forEach((pu) => events.push({ date: pu.date || EPOCH, order: 1, seq: seq++, type: 'buy', pu }));
    (data.jobs || []).forEach((j) => (j.consumedProducts || []).forEach((cp) =>
      events.push({ date: j.date || EPOCH, order: 3, seq: seq++, type: 'use', id: cp.productId, oz: num(cp.ounces) })));

    events.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : (x.order - y.order) || (x.seq - y.seq)));

    for (const ev of events) {
      if (ev.date > cutoff) break;
      if (ev.type === 'open') {
        const s = st[ev.p.id];
        s.stock = round2(num(ev.p.openingStock));
        s.avgCost = round3(num(ev.p.openingCost));
      } else if (ev.type === 'buy') {
        const s = st[ev.pu.productId];
        if (!s) continue;
        const qty = num(ev.pu.totalOunces);
        const cost = num(ev.pu.totalCost);
        const positive = Math.max(0, s.stock);
        const base = positive + qty;
        const avg = base > 0 ? ((positive * s.avgCost) + cost) / base : num(ev.pu.costPerOunce);
        s.stock = round2(s.stock + qty);
        s.avgCost = round3(avg);
        s.purchasedOz += qty;
        s.purchasedValue += cost;
      } else if (ev.type === 'adj') {
        const s = st[ev.id];
        if (!s) continue;
        const delta = num(ev.a.delta);
        const unit = ev.a.unitCost !== undefined && ev.a.unitCost !== null ? num(ev.a.unitCost) : s.avgCost;
        s.stock = round2(s.stock + delta);
        s.adjustOz = round2(s.adjustOz - delta);          // positivo = faltante
        s.adjustValue += -delta * unit;                   // positivo = pérdida
      } else if (ev.type === 'use') {
        const s = st[ev.id];
        if (!s) continue;
        s.stock = round2(s.stock - ev.oz);
        s.consumed = round2(s.consumed + ev.oz);
      }
    }
    return st;
  }

  function inventoryValue(state) {
    return round2(Object.keys(state).reduce((a, id) => a + Math.max(0, state[id].stock) * state[id].avgCost, 0));
  }

  // ---------- migración de datos guardados con el modelo anterior ----------
  // Antes cada producto guardaba su stock/avgCost/totalConsumed. Ahora solo se guarda el
  // "saldo inicial" y el resto se calcula. Se elige un saldo inicial que deje el stock y el
  // costo promedio EXACTAMENTE como la persona los veía.
  const SAMPLE_STOCK = {
    prod_perox_10: { stock: 64, totalConsumed: 20 },
    prod_perox_20: { stock: 80, totalConsumed: 45 },
    prod_perox_30: { stock: 48, totalConsumed: 32 },
    prod_decolorante: { stock: 35.5, totalConsumed: 28 },
    prod_tintes: { stock: 45, totalConsumed: 38 },
    prod_queratina: { stock: 24, totalConsumed: 16 },
    prod_tratamientos: { stock: 32, totalConsumed: 22 }
  };

  function migrateLegacyProducts(data) {
    const info = [];
    const products = data.products || [];
    const isLegacy = (p) => Object.prototype.propertyIsEnumerable.call(p, 'stock') && p.openingStock === undefined;
    if (!products.some(isLegacy)) return info;

    // Paso 1: saldo inicial = stock que veía la persona - stock que salen de compras y trabajos
    const probe = (openings, cost) => ({
      products: products.map((p) => ({
        id: p.id, openingStock: openings[p.id] || 0, openingCost: cost, openingDate: EPOCH, adjustments: p.adjustments || []
      })),
      purchases: data.purchases || [],
      jobs: data.jobs || []
    });
    const noOpening = inventory(probe({}, 0));
    const openings = {};
    products.forEach((p) => {
      if (isLegacy(p)) openings[p.id] = round2(num(p.stock) - noOpening[p.id].stock);
    });

    // Paso 2: costo inicial para que el costo promedio final coincida con el que ya tenía.
    // El promedio final es lineal en el costo inicial: promedio = a + b * costoInicial.
    const at0 = inventory(probe(openings, 0));
    const at1 = inventory(probe(openings, 1));

    products.forEach((p) => {
      if (!isLegacy(p)) return;
      const legacyStock = num(p.stock);
      const legacyAvg = num(p.avgCost);
      const legacyConsumed = num(p.totalConsumed);
      const opening = openings[p.id];

      let openingCost = 0;
      if (opening > 0) {
        const a = at0[p.id].avgCost;
        const b = at1[p.id].avgCost - at0[p.id].avgCost;
        openingCost = b > 0.0005 ? Math.max(0, round3((legacyAvg - a) / b)) : legacyAvg;
      }

      const hasMovements =
        (data.purchases || []).some((x) => x.productId === p.id) ||
        (data.jobs || []).some((j) => (j.consumedProducts || []).some((c) => c.productId === p.id));

      p.openingStock = opening;
      p.openingCost = openingCost;
      p.openingDate = EPOCH;
      p.adjustments = p.adjustments || [];
      delete p.stock; delete p.avgCost; delete p.totalConsumed;

      const sig = SAMPLE_STOCK[p.id];
      info.push({
        id: p.id, name: p.name, legacyStock, legacyAvg, opening, openingCost, hasMovements,
        looksLikeSample: !!sig && !hasMovements && legacyStock === sig.stock && legacyConsumed === sig.totalConsumed
      });
    });
    return info;
  }

  // ---------- pagos y cuentas por cobrar ----------
  // Los trabajos antiguos no tienen lista de pagos: se consideran cobrados completos el día del trabajo.
  function jobPayments(job) {
    if (Array.isArray(job.payments)) return job.payments;
    return [{ id: 'legacy', date: job.date, amount: num(job.chargedAmount), method: '', legacy: true }];
  }
  function jobPaid(job, asOf) {
    const cutoff = asOf || FAR;
    return round2(jobPayments(job).reduce((a, p) => a + ((p.date || EPOCH) <= cutoff ? num(p.amount) : 0), 0));
  }
  function jobBalance(job, asOf) { return round2(num(job.chargedAmount) - jobPaid(job, asOf)); }

  function receivables(data, today) {
    const map = {};
    (data.jobs || []).forEach((j) => {
      const balance = jobBalance(j);
      if (balance <= 0.004) return;
      const key = normName(j.client) || '(sin nombre)';
      if (!map[key]) map[key] = { key, name: (j.client || '').trim() || '(sin nombre)', total: 0, jobs: [], oldestAge: 0 };
      const age = Math.max(0, daysBetween(j.date, today));
      map[key].jobs.push({ job: j, balance, paid: jobPaid(j), age });
      map[key].total = round2(map[key].total + balance);
      map[key].oldestAge = Math.max(map[key].oldestAge, age);
    });
    const clients = Object.values(map);
    clients.forEach((c) => c.jobs.sort((a, b) => (a.job.date < b.job.date ? -1 : a.job.date > b.job.date ? 1 : 0)));
    const aging = { d0_7: 0, d8_30: 0, d31: 0 };
    clients.forEach((c) => c.jobs.forEach((x) => {
      if (x.age <= 7) aging.d0_7 += x.balance; else if (x.age <= 30) aging.d8_30 += x.balance; else aging.d31 += x.balance;
    }));
    return {
      total: round2(clients.reduce((a, c) => a + c.total, 0)),
      clientCount: clients.length,
      jobCount: clients.reduce((a, c) => a + c.jobs.length, 0),
      aging: { d0_7: round2(aging.d0_7), d8_30: round2(aging.d8_30), d31: round2(aging.d31) },
      clients
    };
  }

  /**
   * Reparte un abono entre los trabajos pendientes de una clienta, del más antiguo al más nuevo.
   * Devuelve [{jobId, amount}] y lo que sobró (si el abono excede la deuda).
   */
  function allocatePayment(pendingJobs, amount) {
    let left = round2(amount);
    const parts = [];
    for (const x of pendingJobs) {
      if (left <= 0.004) break;
      const take = round2(Math.min(left, x.balance));
      if (take > 0) { parts.push({ jobId: x.job.id, amount: take }); left = round2(left - take); }
    }
    return { parts, leftover: left };
  }

  // ---------- cierre de mes ----------
  function isClosed(settings, date) {
    const ym = String(date || '').slice(0, 7);
    return !!(settings && settings.closedMonths && settings.closedMonths[ym]);
  }

  function groupSum(list, keyFn, valFn) {
    const m = {};
    list.forEach((x) => { const k = keyFn(x); m[k] = round2((m[k] || 0) + valFn(x)); });
    return m;
  }

  function monthReport(data, ym, today) {
    const from = monthStart(ym);
    const to = monthEnd(ym);
    const inM = (d) => d >= from && d <= to;
    const jobs = (data.jobs || []).filter((j) => inM(j.date));
    const expenses = (data.expenses || []).filter((e) => inM(e.date));
    const purchases = (data.purchases || []).filter((p) => inM(p.date));

    const ventas = round2(jobs.reduce((a, j) => a + num(j.chargedAmount), 0));
    const materiales = round2(jobs.reduce((a, j) => a + num(j.materialCost), 0));
    const salarios = round2(jobs.reduce((a, j) => a + num(j.salaryAmount), 0));
    const gastos = round2(expenses.reduce((a, e) => a + num(e.amount), 0));
    const compras = round2(purchases.reduce((a, p) => a + num(p.totalCost), 0));

    // faltantes / sobrantes encontrados al contar el inventario durante el mes
    let merma = 0;
    (data.products || []).forEach((p) => (p.adjustments || []).forEach((a) => {
      if (inM(a.date)) merma += -num(a.delta) * num(a.unitCost);
    }));
    merma = round2(merma);

    const neto = round2(ventas - materiales - salarios - gastos - merma);

    // cobros del mes (por fecha de cada pago, aunque el trabajo sea de otro mes)
    const pays = [];
    (data.jobs || []).forEach((j) => jobPayments(j).forEach((p) => { if (inM(p.date)) pays.push({ job: j, p }); }));
    const cobrado = round2(pays.reduce((a, x) => a + num(x.p.amount), 0));
    const cobrosPorMetodo = groupSum(pays, (x) => x.p.method || 'Sin especificar', (x) => num(x.p.amount));

    // lo que quedó por cobrar al final del mes
    let porCobrarCierre = 0;
    let porCobrarDelMes = 0;
    (data.jobs || []).forEach((j) => {
      if (j.date > to) return;
      const bal = jobBalance(j, to);
      if (bal > 0.004) { porCobrarCierre += bal; if (inM(j.date)) porCobrarDelMes += bal; }
    });

    const gastosPorCategoria = groupSum(expenses, (e) => e.category || 'otros', (e) => num(e.amount));

    const estilistas = {};
    jobs.forEach((j) => {
      const name = (j.stylist || '').trim() || 'Sin asignar';
      const k = normName(name) || 'sin asignar';
      if (!estilistas[k]) estilistas[k] = { name, servicios: 0, ventas: 0, salarios: 0, ganancia: 0 };
      estilistas[k].servicios += 1;
      estilistas[k].ventas = round2(estilistas[k].ventas + num(j.chargedAmount));
      estilistas[k].salarios = round2(estilistas[k].salarios + num(j.salaryAmount));
      estilistas[k].ganancia = round2(estilistas[k].ganancia + num(j.salonProfit));
    });

    const top = (keyFn, labelFn) => {
      const m = {};
      jobs.forEach((j) => {
        const k = keyFn(j); if (!k) return;
        if (!m[k]) m[k] = { name: labelFn(j), servicios: 0, ventas: 0 };
        m[k].servicios += 1; m[k].ventas = round2(m[k].ventas + num(j.chargedAmount));
      });
      return Object.values(m).sort((a, b) => b.ventas - a.ventas).slice(0, 5);
    };

    const invInicio = inventoryValue(inventory(data, prevDay(from)));
    const invFinal = inventoryValue(inventory(data, to));

    return {
      ym, from, to,
      servicios: jobs.length,
      ventas, materiales, salarios, gastos, merma, neto,
      margen: ventas > 0 ? round2((neto / ventas) * 100) : null,
      gananciaServicios: round2(ventas - materiales - salarios),
      gastosPorCategoria,
      compras, comprasCount: purchases.length,
      inventario: { inicio: invInicio, final: invFinal },
      cobrado, cobrosCount: pays.length, cobrosPorMetodo,
      porCobrarCierre: round2(porCobrarCierre), porCobrarDelMes: round2(porCobrarDelMes),
      flujo: {
        entradas: cobrado,
        salidas: round2(compras + gastos + salarios),
        neto: round2(cobrado - (compras + gastos + salarios))
      },
      estilistas: Object.values(estilistas).sort((a, b) => b.ventas - a.ventas),
      topClientas: top((j) => normName(j.client), (j) => (j.client || '').trim()),
      topServicios: top((j) => normName(j.service), (j) => (j.service || '').trim()),
      hasData: jobs.length + expenses.length + purchases.length + pays.length > 0
    };
  }

  // ---------- ayudas para escribir rápido ----------
  /** Valores más usados (clientas, servicios...) para sugerirlos al escribir. */
  function frequent(values, limit) {
    const m = {};
    values.forEach((v) => {
      const t = String(v || '').trim(); if (!t) return;
      const k = normName(t);
      if (!m[k]) m[k] = { label: t, n: 0 };
      m[k].n += 1;
    });
    return Object.values(m).sort((a, b) => b.n - a.n || a.label.localeCompare(b.label)).slice(0, limit || 50).map((x) => x.label);
  }

  /** Último trabajo con el mismo servicio (de preferencia de la misma clienta), para copiar fórmula y precio. */
  function lastSimilarJob(data, client, service, excludeId) {
    const svc = normName(service);
    if (!svc) return null;
    const cli = normName(client);
    const list = (data.jobs || []).filter((j) => j.id !== excludeId && normName(j.service) === svc)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    return list.find((j) => cli && normName(j.client) === cli) || list[0] || null;
  }

  return {
    EPOCH, num, round2, normName,
    monthStart, monthEnd, addMonths, prevDay, daysBetween,
    inventory, inventoryValue, migrateLegacyProducts, SAMPLE_STOCK,
    jobPayments, jobPaid, jobBalance, receivables, allocatePayment,
    isClosed, monthReport, frequent, lastSimilarJob
  };
});
