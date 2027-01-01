/*
 * modulos.js — Cobros pendientes, Cierre de mes, ajustes de inventario y mejoras para el celular.
 * Se carga después de app.js y le agrega métodos a SalonApp.
 */
(function () {
  'use strict';
  const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const METHODS = ['Efectivo', 'Transferencia', 'Tarjeta', 'Otro'];

  const $ = (id) => document.getElementById(id);
  const cur = (app) => app.data.settings.currency || '$';
  const money = (app, n) => {
    const v = Number(n) || 0;
    return (v < 0 ? '-' : '') + cur(app) + Math.abs(v).toFixed(2);
  };

  Object.assign(SalonApp.prototype, {

    // ---------------------------------------------------------------- utilidades
    monthLabel(ym) {
      const [y, m] = String(ym).split('-').map(Number);
      return `${MONTHS[(m || 1) - 1]} ${y}`;
    },

    updateBadges() {
      const rec = Calc.receivables(this.data, todayLocal());
      document.querySelectorAll('[data-badge="cobros"]').forEach(el => {
        el.textContent = rec.clientCount;
        el.classList.toggle('hidden', rec.clientCount === 0);
      });
      if (this.updateCitasBadge) this.updateCitasBadge();
    },

    // Etiqueta de cobro para cada trabajo
    payBadgeHtml(job) {
      const c = cur(this);
      const bal = Calc.jobBalance(job);
      const paid = Calc.jobPaid(job);
      let cls = 'pay-ok', txt = 'Pagado';
      if (bal > 0.004) {
        if (paid > 0.004) { cls = 'pay-part'; txt = `Debe ${c}${bal.toFixed(2)}`; }
        else { cls = 'pay-debt'; txt = `Debe ${c}${bal.toFixed(2)}`; }
      }
      return `<button type="button" class="pay-badge ${cls}" title="Ver o registrar pagos" onclick="app.openJobPayments('${job.id}')">${txt}</button>`;
    },

    // ---------------------------------------------------------------- pagos dentro del trabajo
    setupJobPayment(job) {
      const isNew = !job;
      $('jobPayNew').classList.toggle('hidden', !isNew);
      $('jobPayEdit').classList.toggle('hidden', isNew);
      if (isNew) {
        $('jobPayMode').value = 'full';
        $('jobPayAmount').value = '';
        $('jobPayMethod').value = 'Efectivo';
        $('jobPayCash').value = '';
        $('jobPayTransfer').value = '';
        $('jobPayMixedHint').textContent = '';
        this.onJobPayModeChange();
      } else {
        const c = cur(this);
        const paid = Calc.jobPaid(job), bal = Calc.jobBalance(job);
        $('jobPayEditText').textContent = bal > 0.004
          ? `Pagado ${c}${paid.toFixed(2)} · Debe ${c}${bal.toFixed(2)}`
          : `Pagado completo (${c}${paid.toFixed(2)})`;
      }
    },

    onJobPayModeChange() {
      const mode = $('jobPayMode').value;
      $('jobPayMethodWrap').classList.toggle('hidden', mode === 'none');
      this.onJobPayMethodChange();
    },

    onJobPayMethodChange() {
      const mode = $('jobPayMode').value;
      const isMixed = $('jobPayMethod').value === 'Mixto';
      $('jobPayAmountWrap').classList.toggle('hidden', mode !== 'part' || isMixed);
      $('jobPayMixedWrap').classList.toggle('hidden', mode === 'none' || !isMixed);
      this.updateJobPayMixedHint();
    },

    onJobPayMixedInput(source) {
      if ($('jobPayMode').value === 'full') {
        const charged = round2(parseFloat($('jobCharge').value) || 0);
        if (charged > 0) {
          if (source === 'cash' && $('jobPayCash').value !== '') {
            const cash = round2(parseFloat($('jobPayCash').value) || 0);
            if (cash >= 0 && cash <= charged) {
              $('jobPayTransfer').value = round2(charged - cash).toFixed(2);
            }
          } else if (source === 'transfer' && $('jobPayTransfer').value !== '') {
            const transfer = round2(parseFloat($('jobPayTransfer').value) || 0);
            if (transfer >= 0 && transfer <= charged) {
              $('jobPayCash').value = round2(charged - transfer).toFixed(2);
            }
          }
        }
      }
      this.updateJobPayMixedHint();
    },

    updateJobPayMixedHint() {
      const el = $('jobPayMixedHint');
      if (!el) return;
      const mode = $('jobPayMode').value;
      if (mode === 'none' || $('jobPayMethod').value !== 'Mixto') {
        el.textContent = '';
        return;
      }
      const c = cur(this);
      const cash = round2(parseFloat($('jobPayCash').value) || 0);
      const transfer = round2(parseFloat($('jobPayTransfer').value) || 0);
      const sum = round2(cash + transfer);
      const charged = round2(parseFloat($('jobCharge').value) || 0);
      if (sum <= 0 && charged <= 0) { el.textContent = ''; return; }
      if (mode === 'full' && charged > 0) {
        const diff = round2(charged - sum);
        if (Math.abs(diff) <= 0.01) {
          el.className = 'text-sm text-muted';
          el.textContent = `Suma: ${c}${sum.toFixed(2)} (completo)`;
        } else {
          el.className = 'text-sm text-danger';
          el.textContent = diff > 0
            ? `Suma ${c}${sum.toFixed(2)} · faltan ${c}${diff.toFixed(2)} para completar ${c}${charged.toFixed(2)}.`
            : `Suma ${c}${sum.toFixed(2)} · se pasa por ${c}${Math.abs(diff).toFixed(2)} del precio.`;
        }
      } else if (mode === 'part') {
        el.className = 'text-sm text-muted';
        const left = charged > 0 ? round2(charged - sum) : 0;
        el.textContent = sum > 0
          ? `Abono total: ${c}${sum.toFixed(2)}` + (charged > 0 && left > 0.004 ? ` · quedará debiendo ${c}${left.toFixed(2)}.` : '')
          : '';
      } else {
        el.textContent = '';
      }
    },

    // Pagos de un trabajo nuevo según lo elegido en el formulario (null si hay un error)
    buildNewJobPayments(date, charged) {
      const mode = $('jobPayMode').value;
      const method = $('jobPayMethod').value || 'Efectivo';
      if (mode === 'none') return [];
      if (method === 'Mixto') {
        const cash = round2(parseFloat($('jobPayCash').value) || 0);
        const transfer = round2(parseFloat($('jobPayTransfer').value) || 0);
        const sum = round2(cash + transfer);
        if (cash < 0 || transfer < 0 || sum <= 0) {
          this.showToast('Escribe cuánto pagó en efectivo y/o transferencia', 'danger');
          return null;
        }
        if (mode === 'full' && Math.abs(sum - charged) > 0.01) {
          this.showToast('En pago mixto completo, Efectivo + Transferencia debe sumar el precio del trabajo.', 'danger');
          return null;
        }
        if (mode === 'part' && sum >= charged) {
          this.showToast('El abono debe ser menor que el precio. Si pagó todo, elige "Pagó todo".', 'danger');
          return null;
        }
        const list = [];
        if (cash > 0) list.push({ id: newId('pay'), date, amount: cash, method: 'Efectivo' });
        if (transfer > 0) list.push({ id: newId('pay'), date, amount: transfer, method: 'Transferencia' });
        return list;
      }
      let amount = charged;
      if (mode === 'part') {
        amount = round2(parseFloat($('jobPayAmount').value) || 0);
        if (amount <= 0 || amount >= charged) {
          this.showToast('El abono debe ser mayor que 0 y menor que el precio. Si pagó todo, elige "Pagó todo".', 'danger');
          return null;
        }
      }
      return [{ id: newId('pay'), date, amount: round2(amount), method }];
    },

    // ---------------------------------------------------------------- copiar último trabajo
    hideCopyHint() {
      const el = $('jobCopyHint');
      if (el) { el.classList.add('hidden'); el.innerHTML = ''; }
      this._copyCandidate = null;
    },

    checkCopyHint() {
      if ($('jobEditId').value) return this.hideCopyHint();
      if (this.currentJobProducts.length > 0 || $('jobCharge').value) return this.hideCopyHint();
      const j = Calc.lastSimilarJob(this.data, $('jobClient').value, $('jobService').value, null);
      if (!j) return this.hideCopyHint();
      // Si ya se está mostrando el mismo aviso no se vuelve a dibujar: al tocar el botón el campo pierde el foco
      // y redibujarlo en ese momento haría que el toque se perdiera.
      if (this._copyCandidate === j.id && !$('jobCopyHint').classList.contains('hidden')) return;
      this._copyCandidate = j.id;
      const c = cur(this);
      const oz = (j.consumedProducts || []).reduce((a, x) => a + Number(x.ounces || 0), 0);
      $('jobCopyHint').innerHTML = `<span>Último "${this.escapeHtml(j.service)}" (${this.escapeHtml(j.client)}, ${this.formatDate(j.date)}): ${c}${Number(j.chargedAmount).toFixed(2)}${oz ? ` · ${oz.toFixed(1)} oz` : ''}</span>
        <button type="button" class="btn btn-xs btn-primary" onclick="app.applyCopyLast()">Copiar</button>`;
      $('jobCopyHint').classList.remove('hidden');
    },

    applyCopyLast() {
      const j = this.data.jobs.find(x => x.id === this._copyCandidate);
      if (!j) return;
      $('jobCharge').value = j.chargedAmount;
      $('jobStylist').value = j.stylist || '';
      $('jobSalaryType').value = j.salaryType || 'amount';
      $('jobSalaryValue').value = j.salaryInputValue || 0;
      this.currentJobProducts = (j.consumedProducts || [])
        .filter(cp => this.data.products.some(p => p.id === cp.productId))
        .map(cp => ({ productId: cp.productId, ounces: cp.ounces }));
      this.renderJobProductRows();
      this.calculateJobFinancials();
      this.hideCopyHint();
      this.showToast('Datos copiados; el costo de los productos se calcula con el precio de hoy', 'info');
    },

    // ---------------------------------------------------------------- COBROS
    renderCobros() {
      const box = $('cobrosList');
      if (!box) return;
      const c = cur(this);
      const rec = Calc.receivables(this.data, todayLocal());
      const q = Calc.normName(($('cobrosSearch') || {}).value || '');

      $('cobrosTotal').textContent = money(this, rec.total);
      $('cobrosClients').textContent = rec.clientCount ? `${rec.clientCount} clienta(s) · ${rec.jobCount} trabajo(s)` : 'Nadie te debe 🎉';
      $('cobrosAging1').textContent = money(this, rec.aging.d0_7);
      $('cobrosAging2').textContent = money(this, rec.aging.d8_30);
      $('cobrosAging3').textContent = money(this, rec.aging.d31);

      const clients = rec.clients
        .filter(cl => !q || Calc.normName(cl.name).includes(q))
        .sort((a, b) => b.oldestAge - a.oldestAge || b.total - a.total);

      if (clients.length === 0) {
        box.innerHTML = `<div class="card p-4 text-center text-muted">${rec.clientCount ? 'Ninguna clienta coincide con la búsqueda.' : 'No hay cobros pendientes.'}</div>`;
        return;
      }
      box.innerHTML = clients.map(cl => {
        const ageCls = cl.oldestAge > 30 ? 'text-danger' : cl.oldestAge > 7 ? 'text-warning' : 'text-muted';
        const jobs = cl.jobs.map(x => `
          <div class="debt-job">
            <div><strong>${this.escapeHtml(x.job.service)}</strong>
              <small class="text-muted block">${this.formatDate(x.job.date)} · precio ${c}${Number(x.job.chargedAmount).toFixed(2)}${x.paid > 0 ? ` · abonó ${c}${x.paid.toFixed(2)}` : ''} · hace ${x.age} día(s)</small></div>
            <div class="debt-job-right"><strong class="text-danger">${c}${x.balance.toFixed(2)}</strong>
              <button class="btn btn-xs btn-outline" onclick="app.openJobPayments('${x.job.id}')">Pagos</button></div>
          </div>`).join('');
        return `<div class="card debt-card">
          <div class="debt-head">
            <div><h4>${this.escapeHtml(cl.name)}</h4><small class="${ageCls}">Más antigua: hace ${cl.oldestAge} día(s)</small></div>
            <div class="debt-total"><strong class="text-danger">${c}${cl.total.toFixed(2)}</strong>
              <button class="btn btn-sm btn-primary" onclick="app.openPaymentModal('${this.escapeHtml(cl.key).replace(/'/g, '&#39;')}')">Registrar abono</button></div>
          </div>${jobs}</div>`;
      }).join('');
    },

    // ctx: {key, onlyJobId}
    openPaymentModal(clientKey, onlyJobId) {
      this.payCtx = { key: clientKey, onlyJobId: onlyJobId || null };
      $('payDate').value = todayLocal();
      $('payMethod').value = 'Efectivo';
      $('payCash').value = '';
      $('payTransfer').value = '';
      this.refreshPaymentModal(true);
      this.onPayMethodChange();
      this.openModal('modalPayment');
    },

    onPayMethodChange() {
      const isMixed = $('payMethod').value === 'Mixto';
      $('payMixedWrap').classList.toggle('hidden', !isMixed);
      $('payAmount').readOnly = isMixed;
      if (isMixed) {
        this.onPayMixedInput();
      } else if (!$('payAmount').value && this.payTotal > 0.004) {
        $('payAmount').value = this.payTotal.toFixed(2);
        this.updatePayHint();
      } else {
        this.updatePayHint();
      }
    },

    onPayMixedInput() {
      const cash = round2(parseFloat($('payCash').value) || 0);
      const transfer = round2(parseFloat($('payTransfer').value) || 0);
      const total = round2(cash + transfer);
      $('payAmount').value = total > 0 ? total.toFixed(2) : '';
      this.updatePayHint();
    },

    openJobPayments(jobId) {
      const job = this.data.jobs.find(j => j.id === jobId);
      if (!job) return;
      this.openPaymentModal(Calc.normName(job.client) || '(sin nombre)', jobId);
    },

    payCtxJobs() {
      const ctx = this.payCtx;
      if (!ctx) return [];
      if (ctx.onlyJobId) { const j = this.data.jobs.find(x => x.id === ctx.onlyJobId); return j ? [j] : []; }
      return this.data.jobs.filter(j => (Calc.normName(j.client) || '(sin nombre)') === ctx.key);
    },

    refreshPaymentModal(resetAmount) {
      const c = cur(this);
      const jobs = this.payCtxJobs();
      // del más antiguo al más nuevo; con la misma fecha, primero el que se registró antes
      const order = new Map(this.data.jobs.map((j, i) => [j.id, i]));
      const pending = jobs.map(j => ({ job: j, balance: Calc.jobBalance(j) })).filter(x => x.balance > 0.004)
        .sort((a, b) => (a.job.date < b.job.date ? -1 : a.job.date > b.job.date ? 1 : order.get(b.job.id) - order.get(a.job.id)));
      const total = round2(pending.reduce((a, x) => a + x.balance, 0));
      this.payPending = pending;
      this.payTotal = total;

      const name = jobs[0] ? jobs[0].client : '';
      $('payTitle').textContent = this.payCtx.onlyJobId ? `Pagos: ${name} — ${jobs[0] ? jobs[0].service : ''}` : `Abono de ${name}`;
      $('payOwed').textContent = total > 0.004 ? `Debe ${c}${total.toFixed(2)}` : 'No debe nada';
      $('payForm').classList.toggle('hidden', total <= 0.004);
      if (resetAmount) $('payAmount').value = total > 0.004 ? total.toFixed(2) : '';
      this.updatePayHint();

      // historial de pagos (se pueden borrar si hubo un error)
      const rows = [];
      jobs.forEach(j => Calc.jobPayments(j).forEach(p => rows.push({ j, p })));
      rows.sort((a, b) => (a.p.date < b.p.date ? 1 : -1));
      $('payHistory').innerHTML = rows.length ? rows.map(({ j, p }) => `
        <div class="pay-row"><div><strong>${c}${Number(p.amount).toFixed(2)}</strong>
          <small class="text-muted block">${this.formatDate(p.date)}${p.method ? ' · ' + this.escapeHtml(p.method) : ''}${this.payCtx.onlyJobId ? '' : ' · ' + this.escapeHtml(j.service)}</small></div>
          <button class="btn btn-xs btn-outline text-danger" onclick="app.deletePayment('${j.id}','${p.id}')">Quitar</button></div>`).join('')
        : '<p class="text-muted text-sm">Sin pagos registrados.</p>';
    },

    updatePayHint() {
      const c = cur(this);
      const amt = round2(parseFloat($('payAmount').value) || 0);
      const el = $('payHint');
      if (!this.payPending || !this.payPending.length) { el.textContent = ''; return; }
      if (amt > this.payTotal + 0.004) { el.textContent = `Es más de lo que debe (${c}${this.payTotal.toFixed(2)}).`; el.className = 'text-sm text-danger'; return; }
      const alloc = Calc.allocatePayment(this.payPending, amt);
      const left = round2(this.payTotal - amt);
      el.className = 'text-sm text-muted';
      el.textContent = amt > 0
        ? (alloc.parts.length > 1 ? `Se reparte entre ${alloc.parts.length} trabajos, del más antiguo al más nuevo. ` : '') + (left > 0.004 ? `Quedará debiendo ${c}${left.toFixed(2)}.` : 'Con esto queda al día.')
        : '';
    },

    handleSavePayment(e) {
      e.preventDefault();
      const date = $('payDate').value;
      const method = $('payMethod').value;
      let amount = round2(parseFloat($('payAmount').value) || 0);
      let entries = [];
      if (method === 'Mixto') {
        const cash = round2(parseFloat($('payCash').value) || 0);
        const transfer = round2(parseFloat($('payTransfer').value) || 0);
        if (cash < 0 || transfer < 0 || round2(cash + transfer) <= 0) {
          this.showToast('Escribe cuánto pagó en efectivo y/o transferencia', 'danger');
          return;
        }
        amount = round2(cash + transfer);
        if (amount > this.payTotal + 0.004) { this.showToast('El abono es mayor que la deuda', 'danger'); return; }
        if (this.guardClosed(date)) return;
        const remaining = this.payPending.map(x => ({ job: x.job, balance: x.balance }));
        if (cash > 0) {
          const allocCash = Calc.allocatePayment(remaining, cash);
          allocCash.parts.forEach(part => {
            entries.push({ jobId: part.jobId, amount: part.amount, method: 'Efectivo' });
            const item = remaining.find(x => x.job.id === part.jobId);
            if (item) item.balance = round2(item.balance - part.amount);
          });
        }
        if (transfer > 0) {
          const allocTransfer = Calc.allocatePayment(remaining.filter(x => x.balance > 0.004), transfer);
          allocTransfer.parts.forEach(part => {
            entries.push({ jobId: part.jobId, amount: part.amount, method: 'Transferencia' });
          });
        }
      } else {
        if (amount <= 0) { this.showToast('Escribe cuánto pagó', 'danger'); return; }
        if (amount > this.payTotal + 0.004) { this.showToast('El abono es mayor que la deuda', 'danger'); return; }
        if (this.guardClosed(date)) return;
        const alloc = Calc.allocatePayment(this.payPending, amount);
        entries = alloc.parts.map(part => ({ jobId: part.jobId, amount: part.amount, method }));
      }
      for (const entry of entries) {
        const job = this.data.jobs.find(j => j.id === entry.jobId);
        if (job && date < job.date) { this.showToast('La fecha del pago no puede ser anterior al trabajo', 'danger'); return; }
      }
      entries.forEach(entry => {
        const job = this.data.jobs.find(j => j.id === entry.jobId);
        this.ensurePayments(job);
        job.payments.push({ id: newId('pay'), date, amount: entry.amount, method: entry.method });
      });
      this.saveToStorage({ successMessage: `Abono de ${money(this, amount)} guardado en la nube` });
      this.renderAll();
      if (round2(this.payTotal - amount) <= 0.004) this.closeModal('modalPayment');
      else {
        $('payCash').value = '';
        $('payTransfer').value = '';
        this.refreshPaymentModal(true);
        this.onPayMethodChange();
      }
    },

    ensurePayments(job) {
      if (!Array.isArray(job.payments)) {
        job.payments = [{ id: newId('pay'), date: job.date, amount: round2(job.chargedAmount), method: '' }];
      }
    },

    deletePayment(jobId, payId) {
      const job = this.data.jobs.find(j => j.id === jobId);
      if (!job) return;
      const pay = Calc.jobPayments(job).find(p => p.id === payId);
      if (!pay || this.guardClosed(pay.date)) return;
      this.showConfirm(`¿Quitar el pago de ${money(this, pay.amount)} del ${this.formatDate(pay.date)}? El trabajo volverá a deber ese dinero.`, () => {
        this.ensurePayments(job);
        job.payments = job.payments.filter(p => p.id !== payId);
        this.saveToStorage();
        this.renderAll();
        this.refreshPaymentModal(true);
        this.openModal('modalPayment');
      });
    },

    csvCobros() {
      const rec = Calc.receivables(this.data, todayLocal());
      const rows = [];
      rec.clients.forEach(cl => cl.jobs.forEach(x => rows.push([cl.name, x.job.date, x.job.service, x.job.chargedAmount, x.paid, x.balance, x.age])));
      return { header: ['Clienta', 'FechaTrabajo', 'Servicio', 'Precio', 'Pagado', 'Debe', 'DiasPendiente'], rows };
    },

    // ---------------------------------------------------------------- CIERRE DE MES
    cierreMonthOptions() {
      const today = todayLocal().slice(0, 7);
      const set = new Set([today]);
      for (let i = 1; i <= 17; i++) set.add(Calc.addMonths(today, -i));
      [...this.data.jobs, ...this.data.expenses, ...this.data.purchases].forEach(x => x.date && set.add(String(x.date).slice(0, 7)));
      Object.keys(this.data.settings.closedMonths || {}).forEach(k => set.add(k));
      return [...set].sort().reverse();
    },

    renderCierre() {
      const body = $('cierreBody');
      if (!body) return;
      const sel = $('cierreMonth');
      const options = this.cierreMonthOptions();
      const current = this.cierreYm && options.includes(this.cierreYm) ? this.cierreYm : Calc.addMonths(todayLocal().slice(0, 7), 0);
      this.cierreYm = current;
      sel.innerHTML = options.map(ym => `<option value="${ym}" ${ym === current ? 'selected' : ''}>${this.monthLabel(ym)}${Calc.isClosed(this.data.settings, ym + '-01') ? ' 🔒' : ''}</option>`).join('');

      const ym = current;
      const r = Calc.monthReport(this.data, ym, todayLocal());
      const closed = (this.data.settings.closedMonths || {})[ym];
      const m = (n) => money(this, n);
      const row = (label, val, cls = '') => `<div class="rep-row ${cls}"><span>${label}</span><strong>${val}</strong></div>`;

      $('cierreTitle').textContent = `Cierre de ${this.monthLabel(ym)}`;
      $('cierreStatus').innerHTML = closed
        ? `<span class="pay-badge pay-ok">🔒 Cerrado el ${this.formatDate(closed.at)}</span>`
        : '<span class="pay-badge pay-part">Abierto</span>';
      $('btnCloseMonth').classList.toggle('hidden', !!closed);
      $('btnReopenMonth').classList.toggle('hidden', !closed);
      $('btnCloseMonth').disabled = !r.hasData;

      const cats = Object.entries(r.gastosPorCategoria).sort((a, b) => b[1] - a[1])
        .map(([k, v]) => row(this.escapeHtml(this.formatExpenseCategoryName(k)), m(v))).join('') || '<p class="text-muted text-sm">Sin gastos.</p>';
      const methods = Object.entries(r.cobrosPorMetodo).sort((a, b) => b[1] - a[1])
        .map(([k, v]) => row(this.escapeHtml(k), m(v))).join('') || '<p class="text-muted text-sm">Sin cobros.</p>';
      const styl = r.estilistas.map(s => `<tr><td data-label="Estilista">${this.escapeHtml(s.name)}</td><td data-label="Servicios">${s.servicios}</td><td data-label="Ventas">${m(s.ventas)}</td><td data-label="Salario">${m(s.salarios)}</td><td data-label="Ganancia salón">${m(s.ganancia)}</td></tr>`).join('');
      const topC = r.topClientas.map(x => row(`${this.escapeHtml(x.name)} <small class="text-muted">(${x.servicios})</small>`, m(x.ventas))).join('');
      const topS = r.topServicios.map(x => row(`${this.escapeHtml(x.name)} <small class="text-muted">(${x.servicios})</small>`, m(x.ventas))).join('');

      body.innerHTML = !r.hasData
        ? '<div class="card p-4 text-center text-muted">No hay movimientos en este mes.</div>'
        : `
        <div class="card rep-card"><h4>Resultado del mes</h4>
          ${row(`Ventas (${r.servicios} servicios)`, m(r.ventas))}
          ${row('− Materiales usados', m(r.materiales))}
          ${row('− Salarios', m(r.salarios))}
          ${row('− Gastos del local', m(r.gastos))}
          ${r.merma ? row('− Faltante/sobrante de inventario', m(r.merma)) : ''}
          ${row('Ganancia neta', m(r.neto), r.neto >= 0 ? 'rep-total text-success' : 'rep-total text-danger')}
          ${r.margen !== null ? row('Margen', r.margen.toFixed(1) + '%') : ''}
        </div>
        <div class="card rep-card"><h4>Cobros</h4>
          ${row('Cobrado en el mes', m(r.cobrado))}
          ${methods}
          ${row('Por cobrar al cierre (total)', m(r.porCobrarCierre), r.porCobrarCierre > 0 ? 'text-danger' : '')}
          ${r.porCobrarDelMes ? row('…de trabajos de este mes', m(r.porCobrarDelMes)) : ''}
        </div>
        <div class="card rep-card"><h4>Flujo de caja (aprox.)</h4>
          ${row('Entradas (cobros)', m(r.flujo.entradas))}
          ${row('Salidas (compras + gastos + salarios)', m(r.flujo.salidas))}
          ${row('Saldo del mes', m(r.flujo.neto), r.flujo.neto >= 0 ? 'rep-total text-success' : 'rep-total text-danger')}
          <p class="text-xs text-muted mt-2">Se asume que los salarios se pagan cuando se ganan.</p>
        </div>
        <div class="card rep-card"><h4>Inventario</h4>
          ${row('Valor al inicio', m(r.inventario.inicio))}
          ${row('Compras del mes', m(r.compras))}
          ${row('Valor al final', m(r.inventario.final))}
        </div>
        <div class="card rep-card"><h4>Gastos por categoría</h4>${cats}</div>
        ${styl ? `<div class="card rep-card"><h4>Por estilista</h4><div class="table-responsive"><table class="table table-cards"><thead><tr><th>Estilista</th><th>Servicios</th><th>Ventas</th><th>Salario</th><th>Ganancia salón</th></tr></thead><tbody>${styl}</tbody></table></div></div>` : ''}
        ${topC ? `<div class="card rep-card"><h4>Mejores clientas</h4>${topC}</div>` : ''}
        ${topS ? `<div class="card rep-card"><h4>Servicios más vendidos</h4>${topS}</div>` : ''}`;
    },

    onCierreMonthChange() { this.cierreYm = $('cierreMonth').value; this.renderCierre(); },

    closeMonth() {
      const ym = this.cierreYm;
      const r = Calc.monthReport(this.data, ym, todayLocal());
      const warn = ym >= todayLocal().slice(0, 7) ? ' Ojo: el mes aún no termina.' : '';
      this.showConfirm(`¿Cerrar ${this.monthLabel(ym)}? Ganancia neta ${money(this, r.neto)}. Después no se podrán agregar, editar ni borrar trabajos, compras o gastos de ese mes (puedes reabrirlo).${warn}`, () => {
        const s = this.data.settings;
        s.closedMonths = Object.assign({}, s.closedMonths || {});
        s.closedMonths[ym] = { at: todayLocal(), ventas: r.ventas, neto: r.neto, porCobrar: r.porCobrarCierre };
        this.saveToStorage({ successMessage: `${this.monthLabel(ym)} cerrado` });
        this.renderCierre();
      });
    },

    reopenMonth() {
      const ym = this.cierreYm;
      this.showConfirm(`¿Reabrir ${this.monthLabel(ym)}? Podrás volver a modificarlo.`, () => {
        const s = this.data.settings;
        s.closedMonths = Object.assign({}, s.closedMonths || {});
        delete s.closedMonths[ym];
        this.saveToStorage({ successMessage: `${this.monthLabel(ym)} reabierto`, successType: 'info' });
        this.renderCierre();
      });
    },

    cierreText() {
      const ym = this.cierreYm, r = Calc.monthReport(this.data, ym, todayLocal()), m = (n) => money(this, n);
      return [
        `${this.data.settings.salonName || 'Mi Salón'} — ${this.monthLabel(ym)}`,
        `Ventas: ${m(r.ventas)} (${r.servicios} servicios)`,
        `Materiales: ${m(r.materiales)}`,
        `Salarios: ${m(r.salarios)}`,
        `Gastos: ${m(r.gastos)}`,
        r.merma ? `Faltante inventario: ${m(r.merma)}` : null,
        `GANANCIA NETA: ${m(r.neto)}`,
        `Cobrado: ${m(r.cobrado)}`,
        `Por cobrar al cierre: ${m(r.porCobrarCierre)}`
      ].filter(Boolean).join('\n');
    },

    async shareCierre() {
      const text = this.cierreText();
      try {
        if (navigator.share) { await navigator.share({ title: 'Cierre de mes', text }); return; }
        await navigator.clipboard.writeText(text);
        this.showToast('Resumen copiado; pégalo en WhatsApp o donde quieras', 'success');
      } catch (e) { /* cancelado */ }
    },

    printCierre() { window.print(); },

    csvCierre() {
      const ym = this.cierreYm, r = Calc.monthReport(this.data, ym, todayLocal());
      const rows = [
        ['Mes', ym], ['Servicios', r.servicios], ['Ventas', r.ventas], ['Materiales', r.materiales], ['Salarios', r.salarios],
        ['Gastos', r.gastos], ['FaltanteInventario', r.merma], ['GananciaNeta', r.neto], ['Cobrado', r.cobrado],
        ['PorCobrarAlCierre', r.porCobrarCierre], ['ComprasDelMes', r.compras], ['InventarioInicio', r.inventario.inicio], ['InventarioFinal', r.inventario.final]
      ];
      Object.entries(r.gastosPorCategoria).forEach(([k, v]) => rows.push(['Gasto: ' + this.formatExpenseCategoryName(k), v]));
      return { header: ['Concepto', 'Valor'], rows };
    },

    // ---------------------------------------------------------------- AJUSTE DE INVENTARIO (contar)
    openAdjustModal(productId) {
      const p = this.data.products.find(x => x.id === productId);
      if (!p) return;
      $('adjustProductId').value = p.id;
      $('adjustTitle').textContent = `Contar: ${p.name}`;
      $('adjustCurrent').textContent = `El sistema calcula ${Number(p.stock).toFixed(1)} oz.`;
      $('adjustCounted').value = '';
      $('adjustDate').value = todayLocal();
      $('adjustNote').value = '';
      this.openModal('modalAdjust');
    },

    handleSaveAdjust(e) {
      e.preventDefault();
      const p = this.data.products.find(x => x.id === $('adjustProductId').value);
      if (!p) return;
      const date = $('adjustDate').value;
      const counted = parseFloat($('adjustCounted').value);
      if (!Number.isFinite(counted) || counted < 0) { this.showToast('Escribe cuántas onzas hay realmente', 'danger'); return; }
      if (this.guardClosed(date)) return;
      const st = Calc.inventory(this.data, date)[p.id] || { stock: 0, avgCost: 0 };
      const delta = round2(counted - st.stock);
      if (Math.abs(delta) < 0.005) { this.showToast('No hay diferencia, el stock ya coincide', 'info'); this.closeModal('modalAdjust'); return; }
      p.adjustments = p.adjustments || [];
      p.adjustments.push({ id: newId('adj'), date, delta, unitCost: st.avgCost, note: $('adjustNote').value.trim() });
      this.saveToStorage({ successMessage: `${p.name}: ${delta > 0 ? 'sobraban' : 'faltaban'} ${Math.abs(delta).toFixed(1)} oz; stock corregido` });
      this.renderAll();
      this.closeModal('modalAdjust');
    },

    // ---------------------------------------------------------------- SUGERENCIAS (autocompletar)
    refreshSuggestions() {
      const fill = (id, list) => { const el = $(id); if (el) el.innerHTML = list.map(v => `<option value="${this.escapeHtml(v)}"></option>`).join(''); };
      fill('dlClients', Calc.frequent(this.data.jobs.map(j => j.client), 80));
      fill('dlServices', Calc.frequent(this.data.jobs.map(j => j.service), 60));
      fill('dlStylists', Calc.frequent(this.data.jobs.map(j => j.stylist), 20));
      fill('dlSuppliers', Calc.frequent(this.data.purchases.map(p => p.supplier), 30));
      fill('dlExpenses', Calc.frequent(this.data.expenses.map(e => e.description), 40));
    },

    // ---------------------------------------------------------------- CELULAR: botón +, menú "Más", tablas en tarjetas
    closeSheets() {
      const fab = $('fabMenu'); if (fab) fab.classList.add('hidden');
      const more = $('moreSheet'); if (more) more.classList.add('hidden');
      const bd = $('sheetBackdrop'); if (bd) bd.classList.add('hidden');
      const b = $('fabBtn'); if (b) b.classList.remove('open');
    },

    bindMobileUI() {
      const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
      on('fabBtn', 'click', () => {
        const menu = $('fabMenu');
        const open = menu.classList.contains('hidden');
        this.closeSheets();
        if (open) { menu.classList.remove('hidden'); $('sheetBackdrop').classList.remove('hidden'); $('fabBtn').classList.add('open'); }
      });
      document.querySelectorAll('.mobile-nav-item[data-more]').forEach(b => b.addEventListener('click', () => {
        const sheet = $('moreSheet');
        const open = sheet.classList.contains('hidden');
        this.closeSheets();
        if (open) { sheet.classList.remove('hidden'); $('sheetBackdrop').classList.remove('hidden'); }
      }));
      on('sheetBackdrop', 'click', () => this.closeSheets());
      document.querySelectorAll('[data-fab]').forEach(b => b.addEventListener('click', () => {
        this.closeSheets();
        const k = b.getAttribute('data-fab');
        if (k === 'job') this.openNewJobModal();
        else if (k === 'appt' && this.openNewAppointmentModal) this.openNewAppointmentModal();
        else if (k === 'purchase') this.openNewPurchaseModal();
        else if (k === 'expense') this.openNewExpenseModal();
        else if (k === 'cobro') this.switchTab('cobros');
      }));
      ['jobClient', 'jobService'].forEach(id => on(id, 'change', () => this.checkCopyHint()));
      on('jobCharge', 'input', () => { if ($('jobCharge').value) this.hideCopyHint(); });

      // Cada celda de la tabla recibe el título de su columna (para verlas como tarjetas en el celular)
      const label = (table) => {
        const heads = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
        table.querySelectorAll('tbody tr').forEach(tr => {
          [...tr.children].forEach((td, i) => { if (!td.hasAttribute('data-label') && heads[i] && td.colSpan === 1) td.setAttribute('data-label', heads[i]); });
        });
      };
      const tables = document.querySelectorAll('table.table-cards');
      tables.forEach(t => {
        label(t);
        new MutationObserver(() => label(t)).observe(t.querySelector('tbody'), { childList: true });
      });
    }
  });
})();
