/*
 * citas.js — Calendario de citas, control de turnos y recordatorios a las 8:00 PM del día anterior.
 * Se carga después de app.js y modulos.js, y le agrega métodos a SalonApp.
 */
(function () {
  'use strict';

  const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const WEEKDAYS_SHORT = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
  const NOTIFIED_KEY = 'salonpro_appt_notified_v1';
  const REMINDER_HOUR = 20; // 8:00 PM

  const STATUS_META = {
    pending: { label: 'Pendiente', cls: 'appt-status-pending' },
    confirmed: { label: 'Confirmado', cls: 'appt-status-confirmed' },
    done: { label: 'Atendida', cls: 'appt-status-done' },
    cancelled: { label: 'Cancelado', cls: 'appt-status-cancelled' }
  };

  const $ = (id) => document.getElementById(id);

  function pad2(n) { return String(n).padStart(2, '0'); }

  function addDaysISO(dateStr, days) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const dt = new Date(y, (m || 1) - 1, (d || 1) + days);
    return localISO(dt);
  }

  function tomorrowLocal() {
    return addDaysISO(todayLocal(), 1);
  }

  function parseLocalDateTime(dateStr, timeStr) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const t = String(timeStr || '09:00').split(':').map(Number);
    return new Date(y, (m || 1) - 1, d || 1, Number.isFinite(t[0]) ? t[0] : 9, Number.isFinite(t[1]) ? t[1] : 0, 0, 0);
  }

  function formatICSLocal(dt) {
    return `${dt.getFullYear()}${pad2(dt.getMonth() + 1)}${pad2(dt.getDate())}T${pad2(dt.getHours())}${pad2(dt.getMinutes())}00`;
  }

  function formatICSUTC(dt) {
    return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}${pad2(dt.getUTCSeconds())}Z`;
  }

  function escapeICS(str) {
    return String(str || '')
      .replace(/\\/g, '\\\\')
      .replace(/\r?\n/g, '\\n')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,');
  }

  function formatTime12(timeStr) {
    if (!timeStr) return 'Sin hora';
    const [hRaw, mRaw] = String(timeStr).split(':').map(Number);
    if (!Number.isFinite(hRaw)) return timeStr;
    const period = hRaw >= 12 ? 'PM' : 'AM';
    const h = hRaw % 12 || 12;
    return `${h}:${pad2(Number.isFinite(mRaw) ? mRaw : 0)} ${period}`;
  }

  function sortAppointments(list) {
    return list.slice().sort((a, b) => {
      if (a.date !== b.date) return String(a.date || '').localeCompare(String(b.date || ''));
      const ta = a.time || '99:99';
      const tb = b.time || '99:99';
      if (ta !== tb) return ta.localeCompare(tb);
      return String(a.client || '').localeCompare(String(b.client || ''));
    });
  }

  Object.assign(SalonApp.prototype, {

    ensureCitasState() {
      const today = todayLocal();
      if (!this.citasSelectedDate) this.citasSelectedDate = today;
      if (this.citasYear == null || this.citasMonth == null) {
        const [y, m] = today.split('-').map(Number);
        this.citasYear = y;
        this.citasMonth = (m || 1) - 1;
      }
      if (!this.citasTimerStarted) {
        this.citasTimerStarted = true;
        setInterval(() => this.checkTomorrowAppointmentReminder(), 60000);
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) this.checkTomorrowAppointmentReminder();
        });
      }
    },

    getAppointments() {
      if (!Array.isArray(this.data.appointments)) this.data.appointments = [];
      return this.data.appointments;
    },

    getActiveTomorrowAppointments() {
      const tom = tomorrowLocal();
      return sortAppointments(
        this.getAppointments().filter(a => a.date === tom && a.status !== 'cancelled')
      );
    },

    getActiveTodayAppointments() {
      const tod = todayLocal();
      return sortAppointments(
        this.getAppointments().filter(a => a.date === tod && a.status !== 'cancelled')
      );
    },

    updateCitasBadge() {
      const tomCount = this.getActiveTomorrowAppointments().length;
      document.querySelectorAll('[data-badge="citas"]').forEach(el => {
        el.textContent = tomCount;
        el.classList.toggle('hidden', tomCount === 0);
      });
    },

    // ================= RENDER PRINCIPAL =================
    renderCitas() {
      this.ensureCitasState();
      this.renderDashboardAppointments();
      this.renderCitasReminderPanel();
      this.renderCitasCalendar();
      this.renderCitasDayList();
      this.renderCitasUpcoming();
      this.updateCitasBadge();
    },

    renderDashboardAppointments() {
      const card = $('dashboardAppointmentsCard');
      const body = $('dashboardAppointmentsBody');
      if (!card || !body) return;

      const todayList = this.getActiveTodayAppointments().filter(a => a.status !== 'done');
      const tomList = this.getActiveTomorrowAppointments();

      if (todayList.length === 0 && tomList.length === 0) {
        card.classList.add('hidden');
        return;
      }

      card.classList.remove('hidden');
      const renderChips = (title, list) => {
        if (!list.length) return '';
        const items = list.slice(0, 4).map(a =>
          `<div class="dash-appt-item">
            <span class="dash-appt-time">${this.escapeHtml(formatTime12(a.time))}</span>
            <span class="dash-appt-main"><strong>${this.escapeHtml(a.client)}</strong> — ${this.escapeHtml(a.service)}</span>
          </div>`
        ).join('');
        const extra = list.length > 4 ? `<div class="text-xs text-muted mt-1">+ ${list.length - 4} turno(s) más</div>` : '';
        return `<div class="dash-appt-group"><div class="dash-appt-title">${title} (${list.length})</div>${items}${extra}</div>`;
      };

      body.innerHTML = renderChips('📅 Turnos de hoy', todayList) + renderChips('🌙 Turnos de mañana (aviso 8:00 PM)', tomList);
    },

    renderCitasReminderPanel() {
      const statusEl = $('citasNotifStatus');
      const btn = $('citasNotifBtn');
      const tomBanner = $('citasTomorrowBanner');

      if (tomBanner) {
        const tom = this.getActiveTomorrowAppointments();
        if (tom.length > 0) {
          const summary = tom.slice(0, 4).map(a => `${formatTime12(a.time)} ${a.client} (${a.service})`).join(' · ');
          const extra = tom.length > 4 ? ` · +${tom.length - 4} más` : '';
          tomBanner.classList.remove('hidden');
          tomBanner.innerHTML = `<strong>🌙 Mañana tienes ${tom.length} turno${tom.length === 1 ? '' : 's'}:</strong> ${this.escapeHtml(summary + extra)}`;
        } else {
          tomBanner.classList.add('hidden');
          tomBanner.textContent = '';
        }
      }

      if (!statusEl || !btn) return;
      if (!('Notification' in window)) {
        statusEl.textContent = 'Este navegador no soporta notificaciones directas. Usa "Alarma 8 PM (.ICS)" en cada cita para que suene en el calendario de tu teléfono.';
        statusEl.className = 'text-sm text-muted';
        btn.classList.add('hidden');
        return;
      }

      const perm = Notification.permission;
      btn.classList.remove('hidden');
      if (perm === 'granted') {
        statusEl.textContent = '✅ Avisos activados en este dispositivo (si la app se abre o está abierta a las 8:00 PM te avisa el turno de mañana).';
        statusEl.className = 'text-sm font-bold text-success';
        btn.textContent = 'Avisos activados';
        btn.disabled = true;
      } else if (perm === 'denied') {
        statusEl.textContent = '🚫 Los avisos están bloqueados en los permisos del navegador. Actívalos en Ajustes del teléfono o usa "Alarma 8 PM (.ICS)".';
        statusEl.className = 'text-sm text-danger';
        btn.textContent = 'Bloqueado en navegador';
        btn.disabled = true;
      } else {
        statusEl.textContent = 'Activa las notificaciones para recibir el resumen de tus turnos del día siguiente a las 8:00 PM.';
        statusEl.className = 'text-sm text-muted';
        btn.textContent = '🔔 Activar avisos (8:00 PM)';
        btn.disabled = false;
      }
    },

    citasChangeMonth(delta) {
      this.ensureCitasState();
      const d = new Date(this.citasYear, this.citasMonth + delta, 1);
      this.citasYear = d.getFullYear();
      this.citasMonth = d.getMonth();
      this.renderCitasCalendar();
    },

    citasGoToday() {
      const today = todayLocal();
      const [y, m] = today.split('-').map(Number);
      this.citasYear = y;
      this.citasMonth = (m || 1) - 1;
      this.citasSelectedDate = today;
      this.renderCitasCalendar();
      this.renderCitasDayList();
    },

    citasSelectDate(dateStr) {
      this.citasSelectedDate = dateStr;
      const [y, m] = String(dateStr).split('-').map(Number);
      if (Number.isFinite(y) && Number.isFinite(m)) {
        this.citasYear = y;
        this.citasMonth = m - 1;
      }
      this.renderCitasCalendar();
      this.renderCitasDayList();
    },

    renderCitasCalendar() {
      const grid = $('citasCalendarGrid');
      const title = $('citasMonthTitle');
      if (!grid || !title) return;

      const y = this.citasYear;
      const m = this.citasMonth;
      title.textContent = `${MONTHS[m]} ${y}`;

      const today = todayLocal();
      const tom = tomorrowLocal();
      const appts = this.getAppointments();
      const byDate = new Map();
      appts.forEach(a => {
        if (!a.date || a.status === 'cancelled') return;
        if (!byDate.has(a.date)) byDate.set(a.date, []);
        byDate.get(a.date).push(a);
      });

      const first = new Date(y, m, 1);
      const startOffset = (first.getDay() + 6) % 7; // Lunes = 0
      const daysInMonth = new Date(y, m + 1, 0).getDate();

      let html = WEEKDAYS_SHORT.map(d => `<div class="cal-weekday">${d}</div>`).join('');
      for (let i = 0; i < startOffset; i++) {
        html += '<div class="cal-day cal-day-empty"></div>';
      }

      for (let day = 1; day <= daysInMonth; day++) {
        const iso = `${y}-${pad2(m + 1)}-${pad2(day)}`;
        const list = byDate.get(iso) || [];
        const classes = ['cal-day'];
        if (iso === today) classes.push('is-today');
        if (iso === tom) classes.push('is-tomorrow');
        if (iso === this.citasSelectedDate) classes.push('is-selected');
        if (list.length > 0) classes.push('has-appts');

        const dots = list.slice(0, 3).map(a => {
          const st = a.status === 'done' ? 'dot-done' : (a.status === 'confirmed' ? 'dot-confirmed' : 'dot-pending');
          return `<span class="cal-dot ${st}"></span>`;
        }).join('');
        const countBadge = list.length > 0 ? `<span class="cal-count">${list.length}</span>` : '';

        html += `
          <button type="button" class="${classes.join(' ')}" onclick="app.citasSelectDate('${iso}')">
            <span class="cal-day-num">${day}</span>
            ${countBadge}
            ${dots ? `<div class="cal-dots">${dots}</div>` : ''}
          </button>`;
      }
      grid.innerHTML = html;
    },

    renderCitasDayList() {
      const titleEl = $('citasSelectedDayTitle');
      const container = $('citasDayList');
      if (!titleEl || !container) return;

      const dateStr = this.citasSelectedDate || todayLocal();
      const today = todayLocal();
      const tom = tomorrowLocal();
      let tag = '';
      if (dateStr === today) tag = ' (Hoy)';
      else if (dateStr === tom) tag = ' (Mañana)';
      titleEl.textContent = `Turnos del ${this.formatDate(dateStr)}${tag}`;

      const list = sortAppointments(this.getAppointments().filter(a => a.date === dateStr));
      if (list.length === 0) {
        container.innerHTML = `<div class="empty-state p-3"><p class="text-muted">No hay turnos agendados para este día.</p></div>`;
        return;
      }
      container.innerHTML = list.map(a => this.appointmentCardHtml(a)).join('');
    },

    renderCitasUpcoming() {
      const container = $('citasUpcomingList');
      if (!container) return;

      const today = todayLocal();
      const list = sortAppointments(
        this.getAppointments().filter(a => a.date >= today && a.status !== 'cancelled' && a.status !== 'done')
      );

      if (list.length === 0) {
        container.innerHTML = `<div class="empty-state p-3"><p class="text-muted">No tienes turnos futuros pendientes.</p></div>`;
        return;
      }

      container.innerHTML = list.slice(0, 30).map(a => this.appointmentCardHtml(a, true)).join('');
    },

    appointmentCardHtml(a, showDate = false) {
      const meta = STATUS_META[a.status] || STATUS_META.pending;
      const phoneClean = String(a.phone || '').replace(/[^\d+]/g, '');
      const waText = encodeURIComponent(
        `Hola ${a.client}, te recuerdo tu turno en ${this.data.settings.salonName || 'el salón'} el ${this.formatDate(a.date)}${a.time ? ' a las ' + formatTime12(a.time) : ''} para: ${a.service}. ¡Te esperamos!`
      );
      const waBtn = phoneClean
        ? `<a class="btn btn-xs btn-outline" target="_blank" rel="noopener" href="https://wa.me/${phoneClean.replace(/^\+/, '')}?text=${waText}">💬 WhatsApp</a>`
        : '';

      const convertBtn = a.status !== 'cancelled' && !a.linkedJobId
        ? `<button type="button" class="btn btn-xs btn-primary" onclick="app.convertAppointmentToJob('${a.id}')">✂️ Pasar a trabajo</button>`
        : (a.linkedJobId ? `<span class="appt-linked-note">✔ Trabajo registrado</span>` : '');

      const confirmBtn = a.status === 'pending'
        ? `<button type="button" class="btn btn-xs btn-outline" onclick="app.setAppointmentStatus('${a.id}', 'confirmed')">✅ Confirmar</button>`
        : '';

      return `
        <div class="appt-card ${a.status === 'cancelled' ? 'appt-card-cancelled' : ''}">
          <div class="appt-card-top">
            <div>
              <div class="appt-time-row">
                ${showDate ? `<span class="appt-date-chip">${this.formatDate(a.date)}</span>` : ''}
                <span class="appt-time-chip">🕒 ${this.escapeHtml(formatTime12(a.time))}</span>
                <span class="appt-status-badge ${meta.cls}">${meta.label}</span>
              </div>
              <div class="appt-client">${this.escapeHtml(a.client)}</div>
              <div class="appt-service">${this.escapeHtml(a.service)}${a.stylist ? ` · Estilista: ${this.escapeHtml(a.stylist)}` : ''}</div>
              ${a.phone ? `<div class="text-xs text-muted">📞 ${this.escapeHtml(a.phone)}</div>` : ''}
              ${a.notes ? `<div class="appt-notes">${this.escapeHtml(a.notes)}</div>` : ''}
            </div>
          </div>
          <div class="appt-actions">
            ${convertBtn}
            ${confirmBtn}
            <button type="button" class="btn btn-xs btn-outline" onclick="app.downloadAppointmentICS('${a.id}')" title="Agregar al calendario del teléfono con alarma a las 8:00 PM del día anterior">📅 Alarma 8 PM</button>
            ${waBtn}
            <button type="button" class="btn btn-xs btn-outline" onclick="app.openEditAppointmentModal('${a.id}')">Editar</button>
            <button type="button" class="btn btn-xs btn-danger-outline" onclick="app.deleteAppointment('${a.id}')">Borrar</button>
          </div>
        </div>`;
    },

    // ================= MODAL CRUD =================
    openNewAppointmentModal(dateStr) {
      this.ensureCitasState();
      $('modalApptTitle').textContent = 'Agendar Nueva Cita / Turno';
      $('apptEditId').value = '';
      $('apptDate').value = dateStr || this.citasSelectedDate || tomorrowLocal();
      $('apptTime').value = '10:00';
      $('apptDuration').value = '60';
      $('apptClient').value = '';
      $('apptPhone').value = '';
      $('apptService').value = '';
      $('apptStylist').value = '';
      $('apptStatus').value = 'confirmed';
      $('apptNotes').value = '';
      this.openModal('modalAppointment');
    },

    openEditAppointmentModal(id) {
      const a = this.getAppointments().find(x => x.id === id);
      if (!a) return;
      $('modalApptTitle').textContent = 'Editar Cita / Turno';
      $('apptEditId').value = a.id;
      $('apptDate').value = a.date || todayLocal();
      $('apptTime').value = a.time || '';
      $('apptDuration').value = String(a.durationMin || 60);
      $('apptClient').value = a.client || '';
      $('apptPhone').value = a.phone || '';
      $('apptService').value = a.service || '';
      $('apptStylist').value = a.stylist || '';
      $('apptStatus').value = a.status || 'confirmed';
      $('apptNotes').value = a.notes || '';
      this.openModal('modalAppointment');
    },

    handleSaveAppointment(e) {
      e.preventDefault();
      const editId = $('apptEditId').value;
      const date = $('apptDate').value;
      const time = $('apptTime').value;
      const durationMin = Math.max(15, Math.min(1440, parseInt($('apptDuration').value, 10) || 60));
      const client = $('apptClient').value.trim();
      const phone = $('apptPhone').value.trim();
      const service = $('apptService').value.trim();
      const stylist = $('apptStylist').value.trim();
      const status = $('apptStatus').value || 'confirmed';
      const notes = $('apptNotes').value.trim();

      if (!date || !client || !service) {
        this.showToast('Completa la fecha, clienta y servicio de la cita', 'danger');
        return;
      }

      const list = this.getAppointments();
      const old = editId ? list.find(x => x.id === editId) : null;
      const record = {
        id: editId || newId('appt'),
        date,
        time,
        durationMin,
        client,
        phone,
        service,
        stylist,
        status,
        notes,
        linkedJobId: (old && old.linkedJobId) || ''
      };
      if (old && old._t != null) record._t = old._t;

      let successMsg;
      if (old) {
        const idx = list.findIndex(x => x.id === editId);
        list[idx] = record;
        successMsg = 'Cita actualizada y guardada en la nube';
      } else {
        list.unshift(record);
        successMsg = `Cita de "${client}" guardada en la nube`;
      }

      this.citasSelectedDate = date;
      const [y, m] = date.split('-').map(Number);
      if (Number.isFinite(y) && Number.isFinite(m)) {
        this.citasYear = y;
        this.citasMonth = m - 1;
      }

      this.saveToStorage({ successMessage: successMsg });
      this.closeModal('modalAppointment');
      this.renderCitas();
      this.checkTomorrowAppointmentReminder(true);
    },

    setAppointmentStatus(id, status) {
      const a = this.getAppointments().find(x => x.id === id);
      if (!a) return;
      a.status = status;
      this.saveToStorage({ successMessage: `Turno marcado como ${(STATUS_META[status] || STATUS_META.confirmed).label}` });
      this.renderCitas();
    },

    deleteAppointment(id) {
      const a = this.getAppointments().find(x => x.id === id);
      if (!a) return;
      this.showConfirm(`¿Eliminar la cita de "${a.client}" del ${this.formatDate(a.date)}?`, () => {
        this.data.appointments = this.getAppointments().filter(x => x.id !== id);
        this.saveToStorage({ successMessage: 'Cita eliminada', successType: 'info' });
        this.renderCitas();
      });
    },

    convertAppointmentToJob(id) {
      const a = this.getAppointments().find(x => x.id === id);
      if (!a) return;
      this.openNewJobModal();
      this.pendingAppointmentId = a.id;
      $('jobDate').value = a.date || todayLocal();
      $('jobClient').value = a.client || '';
      $('jobService').value = a.service || '';
      $('jobStylist').value = a.stylist || '';
      $('jobNotes').value = a.notes || '';
      if (typeof this.checkCopyHint === 'function') this.checkCopyHint();
    },

    // ================= RECORDATORIOS 8:00 PM =================
    async enableAppointmentNotifications() {
      if (!('Notification' in window)) {
        this.showToast('Este navegador no soporta notificaciones. Usa "Alarma 8 PM (.ICS)".', 'warning');
        return;
      }
      try {
        const perm = await Notification.requestPermission();
        this.renderCitasReminderPanel();
        if (perm === 'granted') {
          this.showToast('¡Avisos activados! También puedes usar "Alarma 8 PM (.ICS)" para que suene aunque la app esté cerrada.', 'success');
          this.checkTomorrowAppointmentReminder(false);
        } else {
          this.showToast('No se activaron los avisos. Usa "Alarma 8 PM (.ICS)" para que tu teléfono sí te recuerde.', 'warning');
        }
      } catch (e) {
        this.showToast('No se pudo pedir permiso de notificaciones', 'danger');
      }
    },

    async sendBrowserNotification(title, body) {
      if (!('Notification' in window) || Notification.permission !== 'granted') return false;
      const opts = {
        body,
        icon: './icon.svg',
        badge: './icon.svg',
        tag: 'salonpro-tomorrow-reminder',
        renotify: true
      };
      try {
        if ('serviceWorker' in navigator) {
          const reg = await navigator.serviceWorker.getRegistration();
          if (reg && reg.showNotification) {
            await reg.showNotification(title, opts);
            return true;
          }
        }
        new Notification(title, opts);
        return true;
      } catch (e) {
        return false;
      }
    },

    async testAppointmentNotification() {
      const tom = this.getActiveTomorrowAppointments();
      const title = 'SalonPro · Prueba de aviso (8:00 PM)';
      const body = tom.length
        ? `Mañana tienes ${tom.length} turno(s): ` + tom.slice(0, 3).map(a => `${formatTime12(a.time)} ${a.client}`).join(', ')
        : '¡Las notificaciones funcionan! Cuando tengas turnos mañana, recibirás el aviso a las 8:00 PM.';

      if ('Notification' in window && Notification.permission === 'granted') {
        const ok = await this.sendBrowserNotification(title, body);
        if (ok) {
          this.showToast('Notificación de prueba enviada', 'success');
          return;
        }
      }
      this.showToast(`${title}: ${body}`, 'info');
    },

    checkTomorrowAppointmentReminder(onlyIfAlreadyDue) {
      const now = new Date();
      if (now.getHours() < REMINDER_HOUR) return;

      const today = todayLocal();
      const tom = this.getActiveTomorrowAppointments();
      if (tom.length === 0) return;

      if (onlyIfAlreadyDue) return;
      let lastNotified = '';
      try { lastNotified = localStorage.getItem(NOTIFIED_KEY) || ''; } catch (e) { /* nada */ }
      if (lastNotified === today) return;

      const title = `Turnos de mañana (${tom.length})`;
      const body = tom.slice(0, 4).map(a => `${formatTime12(a.time)} ${a.client} (${a.service})`).join(' · ') +
        (tom.length > 4 ? ` · +${tom.length - 4} más` : '');

      try { localStorage.setItem(NOTIFIED_KEY, today); } catch (e) { /* nada */ }
      this.sendBrowserNotification(title, body);
      this.showToast(`🌙 ${title}: ${body}`, 'info');
    },

    // ================= EXPORTAR .ICS (ALARMA NATIVA 8:00 PM DÍA ANTES) =================
    buildAppointmentVEvent(a) {
      const start = parseLocalDateTime(a.date, a.time || '09:00');
      const duration = Math.max(15, Number(a.durationMin) || 60);
      const end = new Date(start.getTime() + duration * 60000);
      const alarm = parseLocalDateTime(addDaysISO(a.date, -1), `${pad2(REMINDER_HOUR)}:00`);
      const diffMin = Math.max(1, Math.round((start.getTime() - alarm.getTime()) / 60000));

      const salon = this.data.settings.salonName || 'SalonPro';
      const summary = `Turno: ${a.client} - ${a.service}`;
      const descLines = [
        `Salón: ${salon}`,
        `Clienta: ${a.client}`,
        `Servicio: ${a.service}`,
        a.stylist ? `Estilista: ${a.stylist}` : '',
        a.phone ? `Teléfono: ${a.phone}` : '',
        a.notes ? `Notas: ${a.notes}` : ''
      ].filter(Boolean).join('\n');

      return [
        'BEGIN:VEVENT',
        `UID:${a.id}@salonpro`,
        `DTSTAMP:${formatICSUTC(new Date())}`,
        `DTSTART:${formatICSLocal(start)}`,
        `DTEND:${formatICSLocal(end)}`,
        `SUMMARY:${escapeICS(summary)}`,
        `DESCRIPTION:${escapeICS(descLines)}`,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escapeICS('Recordatorio 8:00 PM: mañana tienes ' + summary)}`,
        `TRIGGER:-PT${diffMin}M`,
        'END:VALARM',
        'END:VEVENT'
      ].join('\r\n');
    },

    downloadAppointmentICS(id) {
      const a = this.getAppointments().find(x => x.id === id);
      if (!a) return;
      const ics = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//SalonPro//Citas//ES',
        'CALSCALE:GREGORIAN',
        this.buildAppointmentVEvent(a),
        'END:VCALENDAR'
      ].join('\r\n');
      const safeName = String(a.client || 'cita').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
      this.downloadFile(`cita_${a.date}_${safeName}.ics`, 'text/calendar;charset=utf-8', ics);
      this.showToast('Ábrelo para agregar el turno al calendario del teléfono con alarma a las 8:00 PM del día antes', 'success');
    },

    exportUpcomingAppointmentsICS() {
      const today = todayLocal();
      const list = sortAppointments(
        this.getAppointments().filter(a => a.date >= today && a.status !== 'cancelled' && a.status !== 'done')
      );
      if (list.length === 0) {
        this.showToast('No hay citas futuras para exportar', 'warning');
        return;
      }
      const ics = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//SalonPro//Citas//ES',
        'CALSCALE:GREGORIAN',
        ...list.map(a => this.buildAppointmentVEvent(a)),
        'END:VCALENDAR'
      ].join('\r\n');
      this.downloadFile(`salonpro_citas_${today}.ics`, 'text/calendar;charset=utf-8', ics);
      this.showToast(`${list.length} cita(s) exportadas con alarma a las 8:00 PM del día antes`, 'success');
    }
  });
})();
