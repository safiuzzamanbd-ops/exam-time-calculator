(function () {
  'use strict';

  var STORAGE_KEYS = {
    EXAMS: 'etc_exams_v1',
    HISTORY: 'etc_timer_history_v1',
    TIMER: 'etc_timer_v1',
    SETTINGS: 'etc_settings_v1'
  };

  var RING_CIRCUMFERENCE = 2 * Math.PI * 96; // 603.1857

  var DEFAULT_SETTINGS = {
    theme: 'light',
    clockFormat: '12',
    soundEnabled: true
  };

  var DEFAULT_TIMER = {
    sessionName: '',
    totalMs: 3 * 3600 * 1000,
    remainingMs: 3 * 3600 * 1000,
    status: 'ready', // 'ready' | 'running' | 'paused' | 'completed'
    endTimeMs: null,
    warned15: false,
    warned10: false,
    warned5: false
  };

  var state = {
    activeView: 'home',
    calcFilter: 'all',
    examFilter: 'upcoming',
    examSort: 'asc',
    exams: [],
    timerHistory: [],
    timer: Object.assign({}, DEFAULT_TIMER),
    settings: Object.assign({}, DEFAULT_SETTINGS),
    confirmCallback: null
  };

  var audioCtx = null;

  /* -------------------------------------------------------------------------- */
  /* Storage Helpers                                                            */
  /* -------------------------------------------------------------------------- */

  function safeReadStorage(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      return parsed !== null && parsed !== undefined ? parsed : fallback;
    } catch (err) {
      return fallback;
    }
  }

  function safeWriteStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (err) {
      return false;
    }
  }

  function loadAllState() {
    var savedSettings = safeReadStorage(STORAGE_KEYS.SETTINGS, null);
    if (savedSettings && typeof savedSettings === 'object') {
      state.settings = {
        theme: savedSettings.theme === 'dark' ? 'dark' : 'light',
        clockFormat: savedSettings.clockFormat === '24' ? '24' : '12',
        soundEnabled: savedSettings.soundEnabled !== false
      };
    }

    var savedExams = safeReadStorage(STORAGE_KEYS.EXAMS, []);
    state.exams = Array.isArray(savedExams) ? savedExams.filter(isValidExamRecord) : [];

    var savedHistory = safeReadStorage(STORAGE_KEYS.HISTORY, []);
    state.timerHistory = Array.isArray(savedHistory) ? savedHistory : [];

    var savedTimer = safeReadStorage(STORAGE_KEYS.TIMER, null);
    if (savedTimer && typeof savedTimer === 'object' && typeof savedTimer.totalMs === 'number' && savedTimer.totalMs > 0) {
      state.timer = {
        sessionName: typeof savedTimer.sessionName === 'string' ? savedTimer.sessionName : '',
        totalMs: savedTimer.totalMs,
        remainingMs: typeof savedTimer.remainingMs === 'number' ? Math.max(0, savedTimer.remainingMs) : savedTimer.totalMs,
        status: savedTimer.status || 'ready',
        endTimeMs: typeof savedTimer.endTimeMs === 'number' ? savedTimer.endTimeMs : null,
        warned15: Boolean(savedTimer.warned15),
        warned10: Boolean(savedTimer.warned10),
        warned5: Boolean(savedTimer.warned5)
      };

      // Reconcile running timer across browser refresh
      if (state.timer.status === 'running' && state.timer.endTimeMs) {
        var now = Date.now();
        var left = state.timer.endTimeMs - now;
        if (left <= 0) {
          state.timer.remainingMs = 0;
          state.timer.status = 'completed';
          state.timer.endTimeMs = null;
          recordTimerCompletionToHistory();
        } else {
          state.timer.remainingMs = left;
        }
      }
    }
  }

  function saveExams() {
    safeWriteStorage(STORAGE_KEYS.EXAMS, state.exams);
  }

  function saveTimerHistory() {
    safeWriteStorage(STORAGE_KEYS.HISTORY, state.timerHistory);
  }

  function saveTimer() {
    safeWriteStorage(STORAGE_KEYS.TIMER, state.timer);
  }

  function saveSettings() {
    safeWriteStorage(STORAGE_KEYS.SETTINGS, state.settings);
  }

  function isValidExamRecord(item) {
    return (
      item &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.date === 'string' &&
      typeof item.startTime === 'string' &&
      typeof item.durationMinutes === 'number' &&
      item.durationMinutes > 0
    );
  }

  /* -------------------------------------------------------------------------- */
  /* Date, Time & Timezone Utilities (Strict Local Timezone)                    */
  /* -------------------------------------------------------------------------- */

  function pad2(num) {
    return String(Math.floor(Math.abs(num))).padStart(2, '0');
  }

  function parseLocalDateTime(dateStr, timeStr) {
    if (!dateStr || !timeStr) return null;
    var dateParts = dateStr.split('-');
    var timeParts = timeStr.split(':');
    if (dateParts.length !== 3 || timeParts.length < 2) return null;

    var year = parseInt(dateParts[0], 10);
    var month = parseInt(dateParts[1], 10);
    var day = parseInt(dateParts[2], 10);
    var hour = parseInt(timeParts[0], 10);
    var minute = parseInt(timeParts[1], 10);

    if (
      isNaN(year) || isNaN(month) || isNaN(day) ||
      isNaN(hour) || isNaN(minute) ||
      month < 1 || month > 12 || day < 1 || day > 31 ||
      hour < 0 || hour > 23 || minute < 0 || minute > 59
    ) {
      return null;
    }

    var dt = new Date(year, month - 1, day, hour, minute, 0, 0);
    if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
      return null;
    }
    return dt;
  }

  function toLocalDateInputString(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  function toLocalTimeInputString(date) {
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes());
  }

  function getTimezoneInfo() {
    var tzName = 'Local Device Time';
    try {
      var resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (resolved) tzName = resolved;
    } catch (e) {}

    var offsetMin = -new Date().getTimezoneOffset();
    var sign = offsetMin >= 0 ? '+' : '-';
    var absMin = Math.abs(offsetMin);
    var offHours = pad2(Math.floor(absMin / 60));
    var offMins = pad2(absMin % 60);
    var offsetLabel = 'UTC' + sign + offHours + ':' + offMins;

    return {
      name: tzName,
      offset: offsetLabel,
      label: tzName + ' (' + offsetLabel + ')'
    };
  }

  function formatClockFromHourMin(hours24, minutes, includeSeconds, seconds) {
    var h = ((hours24 % 24) + 24) % 24;
    var m = pad2(minutes);
    var secPart = includeSeconds ? ':' + pad2(seconds || 0) : '';

    if (state.settings.clockFormat === '24') {
      return pad2(h) + ':' + m + secPart;
    }
    var period = h >= 12 ? 'PM' : 'AM';
    var h12 = h % 12;
    if (h12 === 0) h12 = 12;
    return h12 + ':' + m + secPart + ' ' + period;
  }

  function formatClockDate(date, includeSeconds) {
    return formatClockFromHourMin(
      date.getHours(),
      date.getMinutes(),
      Boolean(includeSeconds),
      date.getSeconds()
    );
  }

  function formatDateReadable(date) {
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      }).format(date);
    } catch (e) {
      return toLocalDateInputString(date);
    }
  }

  function formatDurationLabel(totalMinutes) {
    var hrs = Math.floor(totalMinutes / 60);
    var mins = totalMinutes % 60;
    if (hrs > 0 && mins > 0) return hrs + 'h ' + mins + 'm';
    if (hrs > 0) return hrs + 'h 0m';
    return mins + ' min';
  }

  function formatHms(ms) {
    var totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    var hrs = Math.floor(totalSeconds / 3600);
    var mins = Math.floor((totalSeconds % 3600) / 60);
    var secs = totalSeconds % 60;
    return pad2(hrs) + ':' + pad2(mins) + ':' + pad2(secs);
  }

  function formatHmsFloor(ms) {
    var totalSeconds = Math.max(0, Math.floor(ms / 1000));
    var hrs = Math.floor(totalSeconds / 3600);
    var mins = Math.floor((totalSeconds % 3600) / 60);
    var secs = totalSeconds % 60;
    return pad2(hrs) + ':' + pad2(mins) + ':' + pad2(secs);
  }

  function computeExamBounds(exam) {
    var start = parseLocalDateTime(exam.date, exam.startTime);
    if (!start) return null;
    var startMs = start.getTime();
    var endMs = startMs + exam.durationMinutes * 60 * 1000;
    var end = new Date(endMs);

    var startDayKey = new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime();
    var endDayKey = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
    var dayDiff = Math.round((endDayKey - startDayKey) / 86400000);

    return {
      start: start,
      end: end,
      startMs: startMs,
      endMs: endMs,
      dayDiff: dayDiff
    };
  }

  function getExamStatus(bounds, nowMs) {
    if (!bounds) return 'completed';
    if (nowMs < bounds.startMs) return 'upcoming';
    if (nowMs >= bounds.startMs && nowMs < bounds.endMs) return 'live';
    return 'completed';
  }

  /* -------------------------------------------------------------------------- */
  /* Offline Audio Feedback (Web Audio API Oscillator)                          */
  /* -------------------------------------------------------------------------- */

  function playAlertTone(kind) {
    if (!state.settings.soundEnabled) return;
    try {
      var AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      if (!audioCtx) {
        audioCtx = new AudioContextClass();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }

      var now = audioCtx.currentTime;
      var notes = kind === 'complete' ? [523.25, 659.25, 783.99] : [660, 880];
      notes.forEach(function (freq, idx) {
        var osc = audioCtx.createOscillator();
        var gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.14);
        gain.gain.setValueAtTime(0.001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.22);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.24);
      });
    } catch (e) {}
  }

  /* -------------------------------------------------------------------------- */
  /* In-App Alert Toast & Browser Notifications                                 */
  /* -------------------------------------------------------------------------- */

  function showInAppToast(message) {
    var region = document.getElementById('in-app-alert-region');
    if (!region) return;

    var toast = document.createElement('div');
    toast.className = 'in-app-toast';
    toast.setAttribute('role', 'status');

    var span = document.createElement('span');
    span.textContent = message;

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'in-app-toast-close';
    closeBtn.textContent = 'Dismiss';
    closeBtn.addEventListener('click', function () {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    });

    toast.appendChild(span);
    toast.appendChild(closeBtn);
    region.innerHTML = '';
    region.appendChild(toast);

    setTimeout(function () {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 8000);
  }

  function updateNotificationStatusUI() {
    var statusEl = document.getElementById('notification-permission-status');
    var btnEl = document.getElementById('btn-request-notifications');
    if (!statusEl || !btnEl) return;

    if (!('Notification' in window)) {
      statusEl.textContent = 'Web notifications are not supported in this WebView. In-app reminder banners will still appear while open.';
      btnEl.classList.add('is-hidden');
      return;
    }

    var perm = Notification.permission;
    if (perm === 'granted') {
      statusEl.textContent = 'Browser notifications are enabled while the app is active.';
      btnEl.textContent = 'Test Alert';
      btnEl.classList.remove('is-hidden');
    } else if (perm === 'denied') {
      statusEl.textContent = 'Notifications are blocked in browser settings. In-app alerts remain active.';
      btnEl.textContent = 'Blocked';
      btnEl.classList.remove('is-hidden');
    } else {
      statusEl.textContent = 'Allow browser notifications to receive active exam reminders.';
      btnEl.textContent = 'Enable Alerts';
      btnEl.classList.remove('is-hidden');
    }
  }

  function handleNotificationButtonClick() {
    if (!('Notification' in window)) return;

    if (Notification.permission === 'granted') {
      sendBrowserNotification('Exam Time Calculator', 'Exam reminder alerts are working.');
      showInAppToast('Test reminder alert sent.');
      return;
    }

    if (Notification.permission === 'denied') {
      showInAppToast('Notifications are blocked. Enable them in your browser or system settings.');
      return;
    }

    Notification.requestPermission().then(function (result) {
      updateNotificationStatusUI();
      if (result === 'granted') {
        sendBrowserNotification('Exam Time Calculator', 'Notifications enabled for upcoming exams.');
        showInAppToast('Notifications enabled.');
      } else {
        showInAppToast('Notification permission not granted. In-app alerts remain active.');
      }
    }).catch(function () {
      showInAppToast('Could not request notification permission in this environment.');
    });
  }

  function sendBrowserNotification(title, body) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      new Notification(title, {
        body: body,
        icon: './assets/app-icon.svg'
      });
    } catch (e) {}
  }

  /* -------------------------------------------------------------------------- */
  /* Navigation & Android Back-Navigation History                               */
  /* -------------------------------------------------------------------------- */

  function switchView(viewName, skipHistoryPush) {
    var validViews = ['home', 'calculators', 'timer', 'exams', 'settings'];
    if (validViews.indexOf(viewName) === -1) viewName = 'home';

    state.activeView = viewName;

    var views = document.querySelectorAll('.app-view');
    for (var i = 0; i < views.length; i++) {
      views[i].classList.toggle('is-active', views[i].id === 'view-' + viewName);
    }

    var navTabs = document.querySelectorAll('.nav-tab');
    for (var j = 0; j < navTabs.length; j++) {
      var isTarget = navTabs[j].getAttribute('data-nav-target') === viewName;
      navTabs[j].classList.toggle('is-active', isTarget);
      if (isTarget) {
        navTabs[j].setAttribute('aria-current', 'page');
      } else {
        navTabs[j].removeAttribute('aria-current');
      }
    }

    if (!skipHistoryPush) {
      try {
        window.history.pushState({ view: viewName, modal: null }, '');
      } catch (e) {}
    }

    window.scrollTo({ top: 0, behavior: 'auto' });

    if (viewName === 'exams') {
      renderExamsList();
      updateNotificationStatusUI();
    } else if (viewName === 'timer') {
      populateTimerExamSelect();
    } else if (viewName === 'home') {
      renderHomeDashboard();
    }
  }

  function openModal(modalId, skipHistoryPush) {
    var el = document.getElementById(modalId);
    if (!el) return;
    el.classList.remove('is-hidden');
    if (!skipHistoryPush) {
      try {
        window.history.pushState({ view: state.activeView, modal: modalId }, '');
      } catch (e) {}
    }
  }

  function closeModal(modalId) {
    var el = document.getElementById(modalId);
    if (!el) return;
    el.classList.add('is-hidden');
  }

  function getOpenModalId() {
    var modals = ['modal-exam', 'modal-confirm', 'modal-info'];
    for (var i = 0; i < modals.length; i++) {
      var el = document.getElementById(modals[i]);
      if (el && !el.classList.contains('is-hidden')) {
        return modals[i];
      }
    }
    return null;
  }

  function initBackNavigation() {
    try {
      window.history.replaceState({ view: 'home', modal: null }, '');
    } catch (e) {}

    window.addEventListener('popstate', function (event) {
      var openModalId = getOpenModalId();
      if (openModalId) {
        closeModal(openModalId);
        return;
      }

      var targetView = event.state && event.state.view ? event.state.view : 'home';
      if (state.activeView !== targetView) {
        switchView(targetView, true);
      } else if (state.activeView !== 'home') {
        switchView('home', true);
      }
    });
  }

  /* -------------------------------------------------------------------------- */
  /* Theme & Settings Application                                               */
  /* -------------------------------------------------------------------------- */

  function applySettingsUI() {
    var isDark = state.settings.theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);

    var metaTheme = document.getElementById('meta-theme-color');
    if (metaTheme) {
      metaTheme.setAttribute('content', isDark ? '#060F20' : '#0B1F44');
    }

    var lightBtn = document.getElementById('btn-theme-light');
    var darkBtn = document.getElementById('btn-theme-dark');
    if (lightBtn && darkBtn) {
      lightBtn.classList.toggle('is-active', !isDark);
      darkBtn.classList.toggle('is-active', isDark);
    }

    var clock12Btn = document.getElementById('btn-clock-12');
    var clock24Btn = document.getElementById('btn-clock-24');
    if (clock12Btn && clock24Btn) {
      clock12Btn.classList.toggle('is-active', state.settings.clockFormat === '12');
      clock24Btn.classList.toggle('is-active', state.settings.clockFormat === '24');
    }

    var soundToggle = document.getElementById('btn-toggle-sound');
    if (soundToggle) {
      soundToggle.setAttribute('aria-checked', state.settings.soundEnabled ? 'true' : 'false');
    }

    var tzInfo = getTimezoneInfo();
    var tzSettingsEl = document.getElementById('settings-timezone-detail');
    if (tzSettingsEl) {
      tzSettingsEl.textContent = tzInfo.label;
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Feature 1: Exam Countdown & Home Dashboard                                 */
  /* -------------------------------------------------------------------------- */

  function renderHeroAndLiveClock() {
    var now = new Date();
    var nowMs = now.getTime();
    var tzInfo = getTimezoneInfo();

    var tzLine = document.getElementById('hero-timezone-line');
    if (tzLine) {
      tzLine.textContent = tzInfo.label;
    }

    var liveClock = document.getElementById('hero-live-clock');
    if (liveClock) {
      liveClock.textContent = formatClockDate(now, true);
    }

    // Find live exam first, otherwise earliest upcoming exam
    var liveExam = null;
    var upcomingList = [];
    var completedCount = 0;

    for (var i = 0; i < state.exams.length; i++) {
      var ex = state.exams[i];
      var bounds = computeExamBounds(ex);
      if (!bounds) continue;
      var status = getExamStatus(bounds, nowMs);
      if (status === 'live') {
        if (!liveExam || bounds.endMs < liveExam.bounds.endMs) {
          liveExam = { exam: ex, bounds: bounds };
        }
      } else if (status === 'upcoming') {
        upcomingList.push({ exam: ex, bounds: bounds });
      } else {
        completedCount++;
      }
    }

    upcomingList.sort(function (a, b) {
      return a.bounds.startMs - b.bounds.startMs;
    });

    var statusEl = document.getElementById('hero-status-label');
    var nameEl = document.getElementById('hero-exam-name');
    var dtEl = document.getElementById('hero-exam-datetime');
    var cdDays = document.getElementById('cd-days');
    var cdHours = document.getElementById('cd-hours');
    var cdMins = document.getElementById('cd-minutes');
    var cdSecs = document.getElementById('cd-seconds');
    var progressWrap = document.getElementById('hero-inprogress-bar-wrap');
    var progressText = document.getElementById('hero-progress-text');
    var progressPct = document.getElementById('hero-progress-percent');
    var progressFill = document.getElementById('hero-progress-fill');
    var btnPrimary = document.getElementById('btn-hero-primary');
    var btnTimer = document.getElementById('btn-hero-timer');

    if (liveExam) {
      var activeEx = liveExam.exam;
      var activeBounds = liveExam.bounds;
      var remainingMs = Math.max(0, activeBounds.endMs - nowMs);
      var totalMs = activeBounds.endMs - activeBounds.startMs;
      var elapsedMs = nowMs - activeBounds.startMs;
      var pct = Math.min(100, Math.max(0, Math.round((elapsedMs / totalMs) * 100)));

      if (statusEl) {
        statusEl.textContent = 'Exam Started · In Progress';
        statusEl.classList.add('is-live');
      }
      if (nameEl) nameEl.textContent = activeEx.name;
      if (dtEl) {
        dtEl.textContent =
          'Started ' +
          formatClockDate(activeBounds.start, false) +
          ' · Finishes ' +
          formatClockDate(activeBounds.end, false) +
          (activeBounds.dayDiff > 0 ? ' (+' + activeBounds.dayDiff + 'd)' : '');
      }

      var remTotalSec = Math.floor(remainingMs / 1000);
      cdDays.textContent = pad2(Math.floor(remTotalSec / 86400));
      cdHours.textContent = pad2(Math.floor((remTotalSec % 86400) / 3600));
      cdMins.textContent = pad2(Math.floor((remTotalSec % 3600) / 60));
      cdSecs.textContent = pad2(remTotalSec % 60);

      progressWrap.classList.remove('is-hidden');
      progressText.textContent = 'Time remaining until finish';
      progressPct.textContent = pct + '% elapsed';
      progressFill.style.width = pct + '%';

      btnPrimary.textContent = 'Edit Schedule';
      btnPrimary.onclick = function () {
        openExamModal(activeEx.id);
      };
      btnTimer.classList.remove('is-hidden');
      btnTimer.textContent = 'Sync to Live Timer';
      btnTimer.onclick = function () {
        loadRemainingExamIntoTimer(activeEx.name, remainingMs);
      };
    } else if (upcomingList.length > 0) {
      var nextItem = upcomingList[0];
      var nextEx = nextItem.exam;
      var nextBounds = nextItem.bounds;
      var diffSec = Math.max(0, Math.floor((nextBounds.startMs - nowMs) / 1000));

      var d = Math.floor(diffSec / 86400);
      var h = Math.floor((diffSec % 86400) / 3600);
      var m = Math.floor((diffSec % 3600) / 60);
      var s = diffSec % 60;

      if (statusEl) {
        statusEl.textContent = 'Upcoming Exam Countdown';
        statusEl.classList.remove('is-live');
      }
      if (nameEl) nameEl.textContent = nextEx.name;
      if (dtEl) {
        dtEl.textContent =
          formatDateReadable(nextBounds.start) +
          ' · ' +
          formatClockDate(nextBounds.start, false) +
          ' – ' +
          formatClockDate(nextBounds.end, false) +
          (nextBounds.dayDiff > 0 ? ' (+' + nextBounds.dayDiff + 'd)' : '') +
          ' (' +
          formatDurationLabel(nextEx.durationMinutes) +
          ')';
      }

      cdDays.textContent = pad2(d);
      cdHours.textContent = pad2(h);
      cdMins.textContent = pad2(m);
      cdSecs.textContent = pad2(s);

      progressWrap.classList.add('is-hidden');

      btnPrimary.textContent = 'Edit Exam';
      btnPrimary.onclick = function () {
        openExamModal(nextEx.id);
      };
      btnTimer.classList.remove('is-hidden');
      btnTimer.textContent = 'Load in Timer';
      btnTimer.onclick = function () {
        loadExamIntoTimer(nextEx);
      };
    } else {
      if (statusEl) {
        statusEl.textContent = 'Next Scheduled Exam';
        statusEl.classList.remove('is-live');
      }
      if (nameEl) nameEl.textContent = 'No Upcoming Exam';
      if (dtEl) {
        dtEl.textContent = 'Schedule your next exam to see a live countdown in Days, Hours, Minutes, and Seconds.';
      }
      cdDays.textContent = '00';
      cdHours.textContent = '00';
      cdMins.textContent = '00';
      cdSecs.textContent = '00';

      progressWrap.classList.add('is-hidden');

      btnPrimary.textContent = 'Schedule Exam';
      btnPrimary.onclick = function () {
        openExamModal(null);
      };
      btnTimer.classList.add('is-hidden');
    }

    // Update Summary Stats
    var upCountEl = document.getElementById('stat-upcoming-count');
    var compCountEl = document.getElementById('stat-completed-count');
    var nextFinishEl = document.getElementById('stat-next-finish');

    if (upCountEl) upCountEl.textContent = String(upcomingList.length + (liveExam ? 1 : 0));
    if (compCountEl) compCountEl.textContent = String(completedCount + state.timerHistory.length);
    if (nextFinishEl) {
      if (liveExam) {
        nextFinishEl.textContent = 'Finishes ' + formatClockDate(liveExam.bounds.end, false);
      } else if (upcomingList.length > 0) {
        nextFinishEl.textContent = 'Next finishes ' + formatClockDate(upcomingList[0].bounds.end, false);
      } else {
        nextFinishEl.textContent = 'No finish time yet';
      }
    }
  }

  function renderHomeDashboard() {
    renderHeroAndLiveClock();

    var container = document.getElementById('home-upcoming-list');
    if (!container) return;

    var nowMs = Date.now();
    var activeAndUpcoming = [];

    for (var i = 0; i < state.exams.length; i++) {
      var ex = state.exams[i];
      var bounds = computeExamBounds(ex);
      if (!bounds) continue;
      var status = getExamStatus(bounds, nowMs);
      if (status === 'live' || status === 'upcoming') {
        activeAndUpcoming.push({ exam: ex, bounds: bounds, status: status });
      }
    }

    activeAndUpcoming.sort(function (a, b) {
      return a.bounds.startMs - b.bounds.startMs;
    });

    if (activeAndUpcoming.length === 0) {
      container.innerHTML =
        '<div class="empty-state">' +
        '<img src="./assets/empty-schedule.svg" alt="" class="empty-state-img" width="120" height="90" />' +
        '<strong>No upcoming exams yet</strong>' +
        '<p>Tap Add Exam to track dates, start times, finish times, and reminders offline.</p>' +
        '</div>';
      return;
    }

    var preview = activeAndUpcoming.slice(0, 3);
    container.innerHTML = '';

    preview.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'exam-item-card';
      row.style.boxShadow = 'none';

      var top = document.createElement('div');
      top.className = 'exam-item-top';

      var title = document.createElement('h3');
      title.className = 'exam-item-title';
      title.textContent = item.exam.name;

      var statusSpan = document.createElement('span');
      statusSpan.className = 'exam-status-label ' + (item.status === 'live' ? 'exam-status-live' : 'exam-status-upcoming');
      statusSpan.textContent = item.status === 'live' ? 'In Progress' : 'Upcoming';

      top.appendChild(title);
      top.appendChild(statusSpan);

      var meta = document.createElement('div');
      meta.className = 'exam-item-meta tabular-nums';
      meta.textContent =
        formatDateReadable(item.bounds.start) +
        ' · ' +
        formatClockDate(item.bounds.start, false) +
        ' – ' +
        formatClockDate(item.bounds.end, false) +
        (item.bounds.dayDiff > 0 ? ' (+' + item.bounds.dayDiff + 'd)' : '') +
        ' · ' +
        formatDurationLabel(item.exam.durationMinutes);

      row.appendChild(top);
      row.appendChild(meta);
      container.appendChild(row);
    });
  }

  /* -------------------------------------------------------------------------- */
  /* Feature 2, 3 & 4: Exam Duration, Question Time & Marks Time Calculators    */
  /* -------------------------------------------------------------------------- */

  function parseNonNegativeInt(raw, maxVal) {
    if (raw === '' || raw === null || raw === undefined) return NaN;
    var trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    var val = parseInt(trimmed, 10);
    if (isNaN(val) || val < 0 || (typeof maxVal === 'number' && val > maxVal)) return NaN;
    return val;
  }

  function calculateDurationFinish() {
    var startInput = document.getElementById('calc-start-time');
    var hoursInput = document.getElementById('calc-dur-hours');
    var minsInput = document.getElementById('calc-dur-minutes');
    var errEl = document.getElementById('err-calc-duration');
    var outTimeEl = document.getElementById('out-finish-time');
    var outMetaEl = document.getElementById('out-finish-meta');

    if (!startInput || !hoursInput || !minsInput) return;

    var startVal = startInput.value;
    if (!startVal || startVal.indexOf(':') === -1) {
      errEl.textContent = 'Please select a valid exam starting time.';
      return;
    }

    var parts = startVal.split(':');
    var startH = parseInt(parts[0], 10);
    var startM = parseInt(parts[1], 10);
    if (isNaN(startH) || isNaN(startM) || startH < 0 || startH > 23 || startM < 0 || startM > 59) {
      errEl.textContent = 'Invalid starting time format.';
      return;
    }

    var durH = parseNonNegativeInt(hoursInput.value, 72);
    var durM = parseNonNegativeInt(minsInput.value, 59);
    if (isNaN(durH) || isNaN(durM)) {
      errEl.textContent = 'Enter whole non-negative numbers (hours 0–72, minutes 0–59).';
      return;
    }

    var totalDurMin = durH * 60 + durM;
    if (totalDurMin <= 0) {
      errEl.textContent = 'Total exam duration must be greater than 0 minutes.';
      return;
    }

    errEl.textContent = '';

    var startTotalMin = startH * 60 + startM;
    var endTotalMin = startTotalMin + totalDurMin;
    var daysCrossed = Math.floor(endTotalMin / 1440);
    var endModMin = endTotalMin % 1440;
    var endH = Math.floor(endModMin / 60);
    var endM = endModMin % 60;

    var formattedFinish = formatClockFromHourMin(endH, endM, false, 0);
    outTimeEl.textContent = daysCrossed > 0 ? formattedFinish + ' (+' + daysCrossed + 'd)' : formattedFinish;

    var midnightText =
      daysCrossed === 0
        ? 'Same day finish'
        : daysCrossed === 1
        ? 'Crosses midnight (+1 day)'
        : 'Crosses midnight (+' + daysCrossed + ' days)';

    outMetaEl.textContent =
      'Duration: ' + formatDurationLabel(totalDurMin) + ' (' + totalDurMin + ' min) · ' + midnightText;
  }

  function calculateQuestionTime() {
    var qInput = document.getElementById('calc-q-count');
    var hoursInput = document.getElementById('calc-q-hours');
    var minsInput = document.getElementById('calc-q-minutes');
    var errEl = document.getElementById('err-calc-question');
    var outTimeEl = document.getElementById('out-q-time');
    var outMetaEl = document.getElementById('out-q-meta');

    if (!qInput || !hoursInput || !minsInput) return;

    var qCount = parseNonNegativeInt(qInput.value, 100000);
    if (isNaN(qCount) || qCount <= 0) {
      errEl.textContent = 'Enter a valid whole number of questions (at least 1).';
      return;
    }

    var durH = parseNonNegativeInt(hoursInput.value, 72);
    var durM = parseNonNegativeInt(minsInput.value, 59);
    if (isNaN(durH) || isNaN(durM)) {
      errEl.textContent = 'Enter valid non-negative hours (0–72) and minutes (0–59).';
      return;
    }

    var totalMinutes = durH * 60 + durM;
    if (totalMinutes <= 0) {
      errEl.textContent = 'Exam duration must be greater than 0 minutes.';
      return;
    }

    errEl.textContent = '';

    var totalSeconds = totalMinutes * 60;
    var secPerQuestion = totalSeconds / qCount;
    var wholeMinutes = Math.floor(secPerQuestion / 60);
    var remSeconds = Math.round(secPerQuestion % 60);
    if (remSeconds === 60) {
      wholeMinutes += 1;
      remSeconds = 0;
    }

    outTimeEl.textContent = wholeMinutes + ' min ' + remSeconds + ' sec';
    var qPerHour = (qCount / (totalMinutes / 60)).toFixed(1);
    outMetaEl.textContent = secPerQuestion.toFixed(1) + ' sec/question · ' + qPerHour + ' questions/hour';
  }

  function calculateMarksTime() {
    var marksInput = document.getElementById('calc-m-total');
    var hoursInput = document.getElementById('calc-m-hours');
    var minsInput = document.getElementById('calc-m-minutes');
    var errEl = document.getElementById('err-calc-marks');
    var outTimeEl = document.getElementById('out-m-time');
    var outMetaEl = document.getElementById('out-m-meta');

    if (!marksInput || !hoursInput || !minsInput) return;

    var marksVal = parseFloat(marksInput.value);
    if (isNaN(marksVal) || !isFinite(marksVal) || marksVal <= 0) {
      errEl.textContent = 'Enter a valid positive number for total marks (decimals allowed).';
      return;
    }

    var durH = parseNonNegativeInt(hoursInput.value, 72);
    var durM = parseNonNegativeInt(minsInput.value, 59);
    if (isNaN(durH) || isNaN(durM)) {
      errEl.textContent = 'Enter valid non-negative hours (0–72) and minutes (0–59).';
      return;
    }

    var totalMinutes = durH * 60 + durM;
    if (totalMinutes <= 0) {
      errEl.textContent = 'Exam duration must be greater than 0 minutes.';
      return;
    }

    errEl.textContent = '';

    var minPerMark = totalMinutes / marksVal;
    var secPerMark = minPerMark * 60;
    var mWhole = Math.floor(secPerMark / 60);
    var sRem = secPerMark % 60;

    outTimeEl.textContent = minPerMark.toFixed(2) + ' min';
    outMetaEl.textContent =
      mWhole +
      ' min ' +
      sRem.toFixed(1) +
      ' sec per mark · 5 marks = ' +
      (minPerMark * 5).toFixed(2) +
      ' min · 10 marks = ' +
      (minPerMark * 10).toFixed(2) +
      ' min';
  }

  function applyCalcFilter(filter) {
    state.calcFilter = filter;
    var btns = document.querySelectorAll('[data-calc-filter]');
    for (var i = 0; i < btns.length; i++) {
      var active = btns[i].getAttribute('data-calc-filter') === filter;
      btns[i].classList.toggle('is-active', active);
      btns[i].setAttribute('aria-selected', active ? 'true' : 'false');
    }

    var panels = document.querySelectorAll('[data-calc-panel]');
    for (var j = 0; j < panels.length; j++) {
      var panelType = panels[j].getAttribute('data-calc-panel');
      var visible = filter === 'all' || panelType === filter;
      panels[j].classList.toggle('is-hidden', !visible);
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Feature 5: Live Exam Timer (15m / 10m / 5m Visual Warnings)                */
  /* -------------------------------------------------------------------------- */

  function recordTimerCompletionToHistory() {
    var now = new Date();
    var durMin = Math.max(1, Math.round(state.timer.totalMs / 60000));
    var startDate = new Date(now.getTime() - state.timer.totalMs);
    var label = state.timer.sessionName && state.timer.sessionName.trim() ? state.timer.sessionName.trim() : 'Timed Exam Session';

    state.timerHistory.unshift({
      id: 'hist_' + Date.now(),
      name: label,
      date: toLocalDateInputString(startDate),
      startTime: toLocalTimeInputString(startDate),
      durationMinutes: durMin,
      completedAt: now.getTime()
    });
    saveTimerHistory();
  }

  function tickLiveTimer() {
    if (state.timer.status !== 'running' || !state.timer.endTimeMs) return;

    var now = Date.now();
    var remaining = state.timer.endTimeMs - now;

    if (remaining <= 0) {
      state.timer.remainingMs = 0;
      state.timer.status = 'completed';
      state.timer.endTimeMs = null;
      saveTimer();
      playAlertTone('complete');
      sendBrowserNotification('Exam Completed', 'Your exam timer has reached 00:00:00.');
      showInAppToast('Exam Completed — Time has reached zero.');
      recordTimerCompletionToHistory();
      renderTimerUI();
      return;
    }

    state.timer.remainingMs = remaining;
    var remMinutes = remaining / 60000;
    var totalMinutes = state.timer.totalMs / 60000;

    if (totalMinutes > 15 && remMinutes <= 15 && !state.timer.warned15) {
      state.timer.warned15 = true;
      playAlertTone('warn');
      showInAppToast('15 minutes remaining in your exam.');
      sendBrowserNotification('15 Minutes Remaining', 'Begin reviewing remaining questions.');
      saveTimer();
    }
    if (totalMinutes > 10 && remMinutes <= 10 && !state.timer.warned10) {
      state.timer.warned10 = true;
      playAlertTone('warn');
      showInAppToast('10 minutes remaining in your exam.');
      sendBrowserNotification('10 Minutes Remaining', 'Start wrapping up your final answers.');
      saveTimer();
    }
    if (totalMinutes > 5 && remMinutes <= 5 && !state.timer.warned5) {
      state.timer.warned5 = true;
      playAlertTone('warn');
      showInAppToast('Final 5 minutes remaining!');
      sendBrowserNotification('5 Minutes Remaining', 'Final check and submission preparation.');
      saveTimer();
    }

    renderTimerUI();
  }

  function renderTimerUI() {
    var t = state.timer;
    var remDisplay = document.getElementById('timer-remaining-display');
    var elapsedDisplay = document.getElementById('timer-elapsed-display');
    var pctDisplay = document.getElementById('timer-percent-display');
    var progressBar = document.getElementById('timer-progress-bar');
    var ringProgress = document.getElementById('timer-ring-progress');
    var stateText = document.getElementById('timer-state-text');
    var finishEst = document.getElementById('timer-finish-estimate');
    var startPauseBtn = document.getElementById('btn-timer-start-pause');
    var banner = document.getElementById('timer-warning-banner');
    var bannerTitle = document.getElementById('timer-warning-title');
    var bannerDetail = document.getElementById('timer-warning-detail');

    if (!remDisplay || !ringProgress) return;

    var totalMs = Math.max(1000, t.totalMs);
    var remainingMs = Math.min(totalMs, Math.max(0, t.remainingMs));
    var elapsedMs = totalMs - remainingMs;
    var progressRatio = Math.min(1, Math.max(0, elapsedMs / totalMs));
    var pct = Math.round(progressRatio * 100);

    remDisplay.textContent = formatHms(remainingMs);
    elapsedDisplay.textContent = formatHmsFloor(elapsedMs);
    pctDisplay.textContent = pct + '%';
    progressBar.style.width = pct + '%';

    var dashOffset = RING_CIRCUMFERENCE * progressRatio;
    ringProgress.style.strokeDasharray = String(RING_CIRCUMFERENCE);
    ringProgress.style.strokeDashoffset = String(dashOffset);

    var stateLabels = {
      ready: t.sessionName ? t.sessionName : 'Ready',
      running: t.sessionName ? t.sessionName + ' · Running' : 'Exam Running',
      paused: 'Paused',
      completed: 'Exam Completed'
    };
    stateText.textContent = stateLabels[t.status] || 'Ready';

    if (t.status === 'running' && t.endTimeMs) {
      finishEst.textContent = 'Finishes ' + formatClockDate(new Date(t.endTimeMs), false);
    } else if (t.status === 'completed') {
      finishEst.textContent = 'Time elapsed: ' + formatDurationLabel(Math.round(totalMs / 60000));
    } else {
      finishEst.textContent = 'Total duration ' + formatDurationLabel(Math.round(totalMs / 60000));
    }

    if (t.status === 'running') {
      startPauseBtn.textContent = 'Pause';
    } else if (t.status === 'paused') {
      startPauseBtn.textContent = 'Resume';
    } else if (t.status === 'completed') {
      startPauseBtn.textContent = 'Restart';
    } else {
      startPauseBtn.textContent = 'Start';
    }

    // Visual warning styling at 15m, 10m, 5m, and completed
    ringProgress.classList.remove('is-warn-15', 'is-warn-10', 'is-warn-5', 'is-done');
    banner.classList.remove('is-hidden', 'warn-15', 'warn-10', 'warn-5', 'warn-done');

    var remMinutes = remainingMs / 60000;
    var activeRun = t.status === 'running' || t.status === 'paused';

    if (t.status === 'completed') {
      ringProgress.classList.add('is-done');
      banner.classList.add('warn-done');
      bannerTitle.textContent = 'Exam Completed';
      bannerDetail.textContent = 'Time has reached zero. Your session has been saved to Exam History.';
    } else if (activeRun && remMinutes <= 5) {
      ringProgress.classList.add('is-warn-5');
      banner.classList.add('warn-5');
      bannerTitle.textContent = '5 Minutes Remaining';
      bannerDetail.textContent = 'Final check — prepare to finish and submit your exam.';
    } else if (activeRun && remMinutes <= 10) {
      ringProgress.classList.add('is-warn-10');
      banner.classList.add('warn-10');
      bannerTitle.textContent = '10 Minutes Remaining';
      bannerDetail.textContent = 'Wrap up your current section and check unanswered items.';
    } else if (activeRun && remMinutes <= 15) {
      ringProgress.classList.add('is-warn-15');
      banner.classList.add('warn-15');
      bannerTitle.textContent = '15 Minutes Remaining';
      bannerDetail.textContent = 'Pace your remaining questions and begin final review.';
    } else {
      banner.classList.add('is-hidden');
    }

    // Milestone indicators
    var m15 = document.getElementById('milestone-15');
    var m10 = document.getElementById('milestone-10');
    var m5 = document.getElementById('milestone-5');
    var hasStarted = elapsedMs > 0 || t.status === 'completed';
    if (m15) m15.classList.toggle('is-reached', hasStarted && remMinutes <= 15);
    if (m10) m10.classList.toggle('is-reached', hasStarted && remMinutes <= 10);
    if (m5) m5.classList.toggle('is-reached', hasStarted && remMinutes <= 5);
  }

  function handleTimerStartPause() {
    var t = state.timer;
    if (t.status === 'running') {
      t.remainingMs = Math.max(0, t.endTimeMs - Date.now());
      t.endTimeMs = null;
      t.status = 'paused';
    } else if (t.status === 'paused') {
      t.endTimeMs = Date.now() + t.remainingMs;
      t.status = 'running';
    } else if (t.status === 'completed') {
      t.remainingMs = t.totalMs;
      t.warned15 = false;
      t.warned10 = false;
      t.warned5 = false;
      t.endTimeMs = Date.now() + t.totalMs;
      t.status = 'running';
    } else {
      t.remainingMs = t.totalMs;
      t.warned15 = false;
      t.warned10 = false;
      t.warned5 = false;
      t.endTimeMs = Date.now() + t.totalMs;
      t.status = 'running';
    }
    saveTimer();
    renderTimerUI();
  }

  function handleTimerReset() {
    state.timer.remainingMs = state.timer.totalMs;
    state.timer.status = 'ready';
    state.timer.endTimeMs = null;
    state.timer.warned15 = false;
    state.timer.warned10 = false;
    state.timer.warned5 = false;
    saveTimer();
    renderTimerUI();
  }

  function setTimerDurationMinutes(minutes, sessionLabel) {
    var ms = minutes * 60 * 1000;
    state.timer = {
      sessionName: sessionLabel || '',
      totalMs: ms,
      remainingMs: ms,
      status: 'ready',
      endTimeMs: null,
      warned15: false,
      warned10: false,
      warned5: false
    };
    saveTimer();

    var hInput = document.getElementById('timer-input-hours');
    var mInput = document.getElementById('timer-input-minutes');
    var nameInput = document.getElementById('timer-session-name');
    if (hInput) hInput.value = String(Math.floor(minutes / 60));
    if (mInput) mInput.value = String(minutes % 60);
    if (nameInput && sessionLabel !== undefined) nameInput.value = sessionLabel;

    renderTimerUI();
  }

  function loadExamIntoTimer(exam) {
    setTimerDurationMinutes(exam.durationMinutes, exam.name);
    switchView('timer');
    showInAppToast('Loaded "' + exam.name + '" (' + formatDurationLabel(exam.durationMinutes) + ') into Live Timer.');
  }

  function loadRemainingExamIntoTimer(name, remainingMs) {
    var ms = Math.max(60000, remainingMs);
    state.timer = {
      sessionName: name,
      totalMs: ms,
      remainingMs: ms,
      status: 'running',
      endTimeMs: Date.now() + ms,
      warned15: ms / 60000 <= 15,
      warned10: ms / 60000 <= 10,
      warned5: ms / 60000 <= 5
    };
    saveTimer();
    switchView('timer');
    renderTimerUI();
  }

  function populateTimerExamSelect() {
    var select = document.getElementById('timer-load-exam');
    if (!select) return;
    select.innerHTML = '<option value="">Select a scheduled exam...</option>';

    var sorted = state.exams.slice().sort(function (a, b) {
      var ba = computeExamBounds(a);
      var bb = computeExamBounds(b);
      return (ba ? ba.startMs : 0) - (bb ? bb.startMs : 0);
    });

    sorted.forEach(function (ex) {
      var opt = document.createElement('option');
      opt.value = ex.id;
      opt.textContent = ex.name + ' (' + formatDurationLabel(ex.durationMinutes) + ')';
      select.appendChild(opt);
    });
  }

  /* -------------------------------------------------------------------------- */
  /* Feature 6, 7 & 8: Multiple Exam Schedules, Reminders & Exam History        */
  /* -------------------------------------------------------------------------- */

  function openExamModal(editId) {
    var modalTitle = document.getElementById('modal-exam-title');
    var idField = document.getElementById('exam-edit-id');
    var nameField = document.getElementById('exam-name-input');
    var dateField = document.getElementById('exam-date-input');
    var timeField = document.getElementById('exam-time-input');
    var hoursField = document.getElementById('exam-dur-hours-input');
    var minsField = document.getElementById('exam-dur-mins-input');
    var remField = document.getElementById('exam-reminder-select');
    var errEl = document.getElementById('err-exam-modal');

    errEl.textContent = '';

    if (editId) {
      var found = state.exams.find(function (x) { return x.id === editId; });
      if (found) {
        modalTitle.textContent = 'Edit Exam Schedule';
        idField.value = found.id;
        nameField.value = found.name;
        dateField.value = found.date;
        timeField.value = found.startTime;
        hoursField.value = String(Math.floor(found.durationMinutes / 60));
        minsField.value = String(found.durationMinutes % 60);
        remField.value = String(typeof found.reminderMinutes === 'number' ? found.reminderMinutes : 30);
      }
    } else {
      modalTitle.textContent = 'Add Exam Schedule';
      idField.value = '';
      nameField.value = '';
      var tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      dateField.value = toLocalDateInputString(tomorrow);
      timeField.value = '09:00';
      hoursField.value = '3';
      minsField.value = '0';
      remField.value = '30';
    }

    updateModalFinishPreview();
    openModal('modal-exam');
  }

  function updateModalFinishPreview() {
    var dateVal = document.getElementById('exam-date-input').value;
    var timeVal = document.getElementById('exam-time-input').value;
    var hVal = parseNonNegativeInt(document.getElementById('exam-dur-hours-input').value, 72);
    var mVal = parseNonNegativeInt(document.getElementById('exam-dur-mins-input').value, 59);
    var preview = document.getElementById('modal-finish-preview');

    var start = parseLocalDateTime(dateVal, timeVal);
    if (!start || isNaN(hVal) || isNaN(mVal) || hVal * 60 + mVal <= 0) {
      preview.textContent = 'Enter a valid date, start time, and duration to preview finish time.';
      return;
    }

    var totalMin = hVal * 60 + mVal;
    var end = new Date(start.getTime() + totalMin * 60000);
    var startDay = new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime();
    var endDay = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
    var dayDiff = Math.round((endDay - startDay) / 86400000);

    preview.textContent =
      'Finishes at ' +
      formatClockDate(end, false) +
      ' on ' +
      formatDateReadable(end) +
      (dayDiff > 0 ? ' (Crosses midnight +' + dayDiff + 'd)' : '');
  }

  function handleSaveExamForm(event) {
    event.preventDefault();
    var idVal = document.getElementById('exam-edit-id').value;
    var nameVal = document.getElementById('exam-name-input').value.trim();
    var dateVal = document.getElementById('exam-date-input').value;
    var timeVal = document.getElementById('exam-time-input').value;
    var hVal = parseNonNegativeInt(document.getElementById('exam-dur-hours-input').value, 24);
    var mVal = parseNonNegativeInt(document.getElementById('exam-dur-mins-input').value, 59);
    var remVal = parseInt(document.getElementById('exam-reminder-select').value, 10);
    var errEl = document.getElementById('err-exam-modal');

    if (!nameVal) {
      errEl.textContent = 'Please enter an exam name.';
      return;
    }

    var startDt = parseLocalDateTime(dateVal, timeVal);
    if (!startDt) {
      errEl.textContent = 'Please enter a valid exam date and starting time.';
      return;
    }

    if (isNaN(hVal) || isNaN(mVal)) {
      errEl.textContent = 'Enter valid non-negative duration hours (0–24) and minutes (0–59).';
      return;
    }

    var durationMinutes = hVal * 60 + mVal;
    if (durationMinutes <= 0) {
      errEl.textContent = 'Exam duration must be at least 1 minute.';
      return;
    }

    errEl.textContent = '';

    if (idVal) {
      for (var i = 0; i < state.exams.length; i++) {
        if (state.exams[i].id === idVal) {
          state.exams[i].name = nameVal;
          state.exams[i].date = dateVal;
          state.exams[i].startTime = timeVal;
          state.exams[i].durationMinutes = durationMinutes;
          state.exams[i].reminderMinutes = isNaN(remVal) ? -1 : remVal;
          state.exams[i].reminderFired = false;
          state.exams[i].startedNotified = false;
          break;
        }
      }
      showInAppToast('Updated "' + nameVal + '".');
    } else {
      state.exams.push({
        id: 'exam_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        name: nameVal,
        date: dateVal,
        startTime: timeVal,
        durationMinutes: durationMinutes,
        reminderMinutes: isNaN(remVal) ? -1 : remVal,
        reminderFired: false,
        startedNotified: false,
        createdAt: Date.now()
      });
      showInAppToast('Scheduled "' + nameVal + '".');
    }

    saveExams();
    closeModal('modal-exam');
    renderHomeDashboard();
    renderExamsList();
    populateTimerExamSelect();
  }

  function requestConfirm(title, message, proceedLabel, callback) {
    document.getElementById('modal-confirm-title').textContent = title;
    document.getElementById('modal-confirm-message').textContent = message;
    document.getElementById('btn-confirm-proceed').textContent = proceedLabel;
    state.confirmCallback = callback;
    openModal('modal-confirm');
  }

  function deleteExamById(id) {
    var target = state.exams.find(function (x) { return x.id === id; });
    if (!target) return;
    requestConfirm(
      'Delete Exam',
      'Remove "' + target.name + '" from your saved schedules?',
      'Delete',
      function () {
        state.exams = state.exams.filter(function (x) { return x.id !== id; });
        saveExams();
        renderHomeDashboard();
        renderExamsList();
        populateTimerExamSelect();
        showInAppToast('Deleted "' + target.name + '".');
      }
    );
  }

  function deleteHistoryRecordById(id) {
    state.timerHistory = state.timerHistory.filter(function (x) { return x.id !== id; });
    saveTimerHistory();
    renderHomeDashboard();
    renderExamsList();
    showInAppToast('Removed timer record from history.');
  }

  function renderExamsList() {
    var container = document.getElementById('exams-main-list');
    if (!container) return;

    var nowMs = Date.now();
    var combined = [];

    for (var i = 0; i < state.exams.length; i++) {
      var ex = state.exams[i];
      var bounds = computeExamBounds(ex);
      if (!bounds) continue;
      var status = getExamStatus(bounds, nowMs);
      combined.push({
        source: 'schedule',
        id: ex.id,
        exam: ex,
        bounds: bounds,
        status: status,
        sortMs: bounds.startMs
      });
    }

    // Include completed Live Timer history records inside History / All views
    if (state.examFilter === 'history' || state.examFilter === 'all') {
      for (var j = 0; j < state.timerHistory.length; j++) {
        var h = state.timerHistory[j];
        var hBounds = computeExamBounds(h);
        if (!hBounds) continue;
        combined.push({
          source: 'timerHistory',
          id: h.id,
          exam: h,
          bounds: hBounds,
          status: 'completed',
          sortMs: h.completedAt || hBounds.endMs
        });
      }
    }

    var filtered = combined.filter(function (item) {
      if (state.examFilter === 'upcoming') {
        return item.status === 'upcoming' || item.status === 'live';
      }
      if (state.examFilter === 'history') {
        return item.status === 'completed';
      }
      return true;
    });

    filtered.sort(function (a, b) {
      return state.examSort === 'asc' ? a.sortMs - b.sortMs : b.sortMs - a.sortMs;
    });

    if (filtered.length === 0) {
      var emptyTitle = state.examFilter === 'history' ? 'No exam history yet' : 'No scheduled exams';
      var emptyBody =
        state.examFilter === 'history'
          ? 'Completed scheduled exams and finished Live Timer sessions appear here automatically.'
          : 'Tap New Exam to add an exam date, starting time, duration, and reminder.';

      container.innerHTML =
        '<div class="card empty-state">' +
        '<img src="./assets/empty-schedule.svg" alt="" class="empty-state-img" width="120" height="90" />' +
        '<strong>' + emptyTitle + '</strong>' +
        '<p>' + emptyBody + '</p>' +
        '</div>';
      return;
    }

    container.innerHTML = '';

    filtered.forEach(function (item) {
      var card = document.createElement('article');
      card.className = 'card exam-item-card';

      var top = document.createElement('div');
      top.className = 'exam-item-top';

      var title = document.createElement('h3');
      title.className = 'exam-item-title';
      title.textContent = item.exam.name;

      var statusEl = document.createElement('span');
      statusEl.className =
        'exam-status-label ' +
        (item.status === 'live'
          ? 'exam-status-live'
          : item.status === 'upcoming'
          ? 'exam-status-upcoming'
          : 'exam-status-completed');
      statusEl.textContent =
        item.status === 'live'
          ? 'In Progress'
          : item.status === 'upcoming'
          ? 'Upcoming'
          : item.source === 'timerHistory'
          ? 'Completed (Timer)'
          : 'Completed';

      top.appendChild(title);
      top.appendChild(statusEl);

      var reminderText = '';
      if (item.source === 'schedule' && typeof item.exam.reminderMinutes === 'number' && item.exam.reminderMinutes >= 0) {
        reminderText =
          item.exam.reminderMinutes === 0
            ? ' · Reminder at start'
            : item.exam.reminderMinutes >= 1440
            ? ' · Reminder 1 day before'
            : item.exam.reminderMinutes >= 60
            ? ' · Reminder ' + Math.round(item.exam.reminderMinutes / 60) + 'h before'
            : ' · Reminder ' + item.exam.reminderMinutes + 'm before';
      }

      var meta = document.createElement('div');
      meta.className = 'exam-item-meta tabular-nums';
      meta.textContent =
        formatDateReadable(item.bounds.start) +
        ' · Start ' +
        formatClockDate(item.bounds.start, false) +
        ' · Finish ' +
        formatClockDate(item.bounds.end, false) +
        (item.bounds.dayDiff > 0 ? ' (+' + item.bounds.dayDiff + 'd)' : '') +
        ' · Duration ' +
        formatDurationLabel(item.exam.durationMinutes) +
        reminderText;

      var actions = document.createElement('div');
      actions.className = 'exam-item-actions';

      if (item.source === 'schedule') {
        var timerBtn = document.createElement('button');
        timerBtn.type = 'button';
        timerBtn.className = 'exam-action-btn';
        timerBtn.textContent = 'Use in Timer';
        timerBtn.addEventListener('click', function () {
          loadExamIntoTimer(item.exam);
        });

        var editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'exam-action-btn';
        editBtn.textContent = 'Edit';
        editBtn.addEventListener('click', function () {
          openExamModal(item.id);
        });

        var delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'exam-action-btn exam-action-danger';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', function () {
          deleteExamById(item.id);
        });

        actions.appendChild(timerBtn);
        actions.appendChild(editBtn);
        actions.appendChild(delBtn);
      } else {
        var delHistBtn = document.createElement('button');
        delHistBtn.type = 'button';
        delHistBtn.className = 'exam-action-btn exam-action-danger';
        delHistBtn.textContent = 'Remove Record';
        delHistBtn.addEventListener('click', function () {
          deleteHistoryRecordById(item.id);
        });
        actions.appendChild(delHistBtn);
      }

      card.appendChild(top);
      card.appendChild(meta);
      card.appendChild(actions);
      container.appendChild(card);
    });
  }

  function checkExamRemindersAndTransitions() {
    var nowMs = Date.now();
    var changed = false;

    for (var i = 0; i < state.exams.length; i++) {
      var ex = state.exams[i];
      var bounds = computeExamBounds(ex);
      if (!bounds) continue;

      // Reminder trigger while app is open
      if (typeof ex.reminderMinutes === 'number' && ex.reminderMinutes >= 0 && !ex.reminderFired) {
        var reminderTriggerMs = bounds.startMs - ex.reminderMinutes * 60000;
        if (nowMs >= reminderTriggerMs && nowMs < bounds.endMs) {
          ex.reminderFired = true;
          changed = true;
          var msg =
            ex.reminderMinutes === 0
              ? '"' + ex.name + '" is starting now!'
              : '"' + ex.name + '" starts at ' + formatClockDate(bounds.start, false) + '.';
          playAlertTone('warn');
          showInAppToast('Reminder: ' + msg);
          sendBrowserNotification('Exam Reminder', msg);
        }
      }

      // Automatic start transition alert
      if (nowMs >= bounds.startMs && nowMs < bounds.endMs && !ex.startedNotified) {
        ex.startedNotified = true;
        changed = true;
        showInAppToast('"' + ex.name + '" has started.');
      }
    }

    if (changed) {
      saveExams();
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Feature 9: Settings, About, Privacy & Offline ZIP Exporter                 */
  /* -------------------------------------------------------------------------- */

  function openAboutModal() {
    document.getElementById('modal-info-title').textContent = 'About Exam Time Calculator';
    document.getElementById('modal-info-body').innerHTML =
      '<p><strong>Exam Time Calculator (v1.0.0)</strong> is a lightweight, offline-first utility crafted for students, candidates, and invigilators on mobile devices and Android WebView.</p>' +
      '<h3>Core Capabilities</h3>' +
      '<ul>' +
      '<li>Live exam countdowns in Days, Hours, Minutes, and Seconds with automatic start detection.</li>' +
      '<li>Duration &amp; finishing time calculator with full midnight-crossing support.</li>' +
      '<li>Time-per-question and decimal time-per-mark calculators.</li>' +
      '<li>Live exam timer with 15, 10, and 5 minute visual and audio alerts.</li>' +
      '<li>Unlimited exam schedules, local history, and active-session reminders.</li>' +
      '</ul>' +
      '<h3>Accuracy &amp; Timezone</h3>' +
      '<p>All schedules and countdowns use your device’s local timezone (including Asia/Dhaka Bangladesh Standard Time) and update every second.</p>';
    openModal('modal-info');
  }

  function openPrivacyModal() {
    document.getElementById('modal-info-title').textContent = 'Privacy Information';
    document.getElementById('modal-info-body').innerHTML =
      '<p>Exam Time Calculator operates <strong>100% offline</strong> on your device.</p>' +
      '<h3>Data Storage</h3>' +
      '<ul>' +
      '<li>All exam schedules, timer sessions, history records, and preferences are stored strictly inside your device’s local browser storage (<code>localStorage</code>).</li>' +
      '<li>No account, login, or registration is required.</li>' +
      '<li>No personal data is transmitted to external servers, analytics tools, or third-party networks.</li>' +
      '<li>There are zero advertisements or tracking SDKs.</li>' +
      '</ul>' +
      '<h3>Your Control</h3>' +
      '<p>You can edit or delete individual exams anytime, or erase all stored records permanently using the <strong>Clear All Saved Data</strong> button in Settings.</p>';
    openModal('modal-info');
  }

  function handleClearAllData() {
    requestConfirm(
      'Clear All Saved Data',
      'This will permanently delete all scheduled exams, exam history, running timer state, and custom preferences from this device.',
      'Clear Everything',
      function () {
        try {
          localStorage.removeItem(STORAGE_KEYS.EXAMS);
          localStorage.removeItem(STORAGE_KEYS.HISTORY);
          localStorage.removeItem(STORAGE_KEYS.TIMER);
          localStorage.removeItem(STORAGE_KEYS.SETTINGS);
        } catch (e) {}

        state.exams = [];
        state.timerHistory = [];
        state.timer = Object.assign({}, DEFAULT_TIMER);
        state.settings = Object.assign({}, DEFAULT_SETTINGS);

        applySettingsUI();
        renderHomeDashboard();
        renderTimerUI();
        renderExamsList();
        populateTimerExamSelect();
        calculateDurationFinish();
        calculateQuestionTime();
        calculateMarksTime();
        showInAppToast('All saved data has been cleared.');
      }
    );
  }

  /* Zero-Dependency Pure-JS ZIP Archive Builder (Store / Method 0 + CRC32) */
  var crcTable = null;
  function getCrcTable() {
    if (crcTable) return crcTable;
    crcTable = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
    return crcTable;
  }

  function crc32(bytes) {
    var table = getCrcTable();
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      crc = (crc >>> 8) ^ table[(crc ^ bytes[i]) & 0xff];
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZipBlob(files) {
    var encoder = new TextEncoder();
    var localChunks = [];
    var centralChunks = [];
    var offset = 0;

    files.forEach(function (file) {
      var nameBytes = encoder.encode(file.name);
      var dataBytes = typeof file.content === 'string' ? encoder.encode(file.content) : file.content;
      var crc = crc32(dataBytes);

      // Local File Header (30 bytes + name)
      var localHeader = new ArrayBuffer(30 + nameBytes.length);
      var lv = new DataView(localHeader);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true); // UTF-8
      lv.setUint16(8, 0, true); // Store (uncompressed)
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0x5421, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, dataBytes.length, true);
      lv.setUint32(22, dataBytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      new Uint8Array(localHeader, 30).set(nameBytes);

      localChunks.push(new Uint8Array(localHeader));
      localChunks.push(dataBytes);

      // Central Directory File Header (46 bytes + name)
      var centralHeader = new ArrayBuffer(46 + nameBytes.length);
      var cv = new DataView(centralHeader);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x5421, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, dataBytes.length, true);
      cv.setUint32(24, dataBytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      new Uint8Array(centralHeader, 46).set(nameBytes);

      centralChunks.push(new Uint8Array(centralHeader));
      offset += 30 + nameBytes.length + dataBytes.length;
    });

    var centralSize = centralChunks.reduce(function (acc, chunk) { return acc + chunk.length; }, 0);
    var eocd = new ArrayBuffer(22);
    var ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob(localChunks.concat(centralChunks, [new Uint8Array(eocd)]), { type: 'application/zip' });
  }

  function handleDownloadZip() {
    var fileList = [
      'index.html',
      'style.css',
      'script.js',
      'manifest.json',
      'sw.js',
      'assets/app-icon.svg',
      'assets/empty-schedule.svg'
    ];

    if (window.location.protocol === 'file:') {
      showInAppToast('ZIP packaging from local files requires an HTTP origin or Android asset bundler.');
      return;
    }

    Promise.all(
      fileList.map(function (path) {
        return fetch('./' + path).then(function (res) {
          if (!res.ok) throw new Error('Failed to load ' + path);
          return res.text().then(function (text) {
            if (path === 'index.html') {
              text = text
                .replace(/href="\.\/assets\/index-[^"]+\.css"/g, 'href="./style.css"')
                .replace(/href="\.\/assets\/manifest-[^"]+\.json"/g, 'href="./manifest.json"')
                .replace(/href="\.\/assets\/app-icon-[^"]+\.svg"/g, 'href="./assets/app-icon.svg"');
            }
            return { name: 'exam-time-calculator/' + path, content: text };
          });
        });
      })
    )
      .then(function (files) {
        var zipBlob = buildZipBlob(files);
        var url = URL.createObjectURL(zipBlob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'exam-time-calculator.zip';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 2000);
        showInAppToast('Downloaded exam-time-calculator.zip (' + files.length + ' files).');
      })
      .catch(function () {
        showInAppToast('Could not package project files into ZIP in this environment.');
      });
  }

  /* -------------------------------------------------------------------------- */
  /* Service Worker Registration (HTTP/HTTPS only, skipped safely in file://)   */
  /* -------------------------------------------------------------------------- */

  function registerOfflineWorker() {
    if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(function () {});
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Event Binding & Initialization                                             */
  /* -------------------------------------------------------------------------- */

  function bindEvents() {
    // Navigation buttons
    var navTriggers = document.querySelectorAll('[data-nav-target]');
    for (var i = 0; i < navTriggers.length; i++) {
      navTriggers[i].addEventListener('click', function () {
        var target = this.getAttribute('data-nav-target');
        var calcTab = this.getAttribute('data-calc-tab');
        switchView(target);
        if (calcTab) {
          applyCalcFilter(calcTab);
        }
      });
    }

    // Add Exam buttons
    document.getElementById('btn-top-add-exam').addEventListener('click', function () {
      openExamModal(null);
    });
    document.getElementById('btn-exams-add').addEventListener('click', function () {
      openExamModal(null);
    });

    // Modal close buttons & backdrop click
    var closeBtns = document.querySelectorAll('[data-close-modal]');
    for (var c = 0; c < closeBtns.length; c++) {
      closeBtns[c].addEventListener('click', function () {
        closeModal(this.getAttribute('data-close-modal'));
      });
    }

    var backdrops = document.querySelectorAll('.modal-backdrop');
    for (var b = 0; b < backdrops.length; b++) {
      backdrops[b].addEventListener('click', function (e) {
        if (e.target === this) {
          closeModal(this.id);
        }
      });
    }

    // Exam modal form & live preview
    document.getElementById('form-exam-modal').addEventListener('submit', handleSaveExamForm);
    ['exam-date-input', 'exam-time-input', 'exam-dur-hours-input', 'exam-dur-mins-input'].forEach(function (id) {
      document.getElementById(id).addEventListener('input', updateModalFinishPreview);
    });

    // Confirm modal proceed
    document.getElementById('btn-confirm-proceed').addEventListener('click', function () {
      var cb = state.confirmCallback;
      state.confirmCallback = null;
      closeModal('modal-confirm');
      if (typeof cb === 'function') cb();
    });

    // Calculator filter tabs
    var calcFilterBtns = document.querySelectorAll('[data-calc-filter]');
    for (var cf = 0; cf < calcFilterBtns.length; cf++) {
      calcFilterBtns[cf].addEventListener('click', function () {
        applyCalcFilter(this.getAttribute('data-calc-filter'));
      });
    }

    // Calculator forms + live input recalculation
    document.getElementById('form-calc-duration').addEventListener('submit', function (e) {
      e.preventDefault();
      calculateDurationFinish();
    });
    ['calc-start-time', 'calc-dur-hours', 'calc-dur-minutes'].forEach(function (id) {
      document.getElementById(id).addEventListener('input', calculateDurationFinish);
    });

    document.getElementById('form-calc-question').addEventListener('submit', function (e) {
      e.preventDefault();
      calculateQuestionTime();
    });
    ['calc-q-count', 'calc-q-hours', 'calc-q-minutes'].forEach(function (id) {
      document.getElementById(id).addEventListener('input', calculateQuestionTime);
    });

    document.getElementById('form-calc-marks').addEventListener('submit', function (e) {
      e.preventDefault();
      calculateMarksTime();
    });
    ['calc-m-total', 'calc-m-hours', 'calc-m-minutes'].forEach(function (id) {
      document.getElementById(id).addEventListener('input', calculateMarksTime);
    });

    // Live Exam Timer controls
    document.getElementById('btn-timer-start-pause').addEventListener('click', handleTimerStartPause);
    document.getElementById('btn-timer-reset').addEventListener('click', handleTimerReset);

    var presetBtns = document.querySelectorAll('[data-timer-preset]');
    for (var p = 0; p < presetBtns.length; p++) {
      presetBtns[p].addEventListener('click', function () {
        var mins = parseInt(this.getAttribute('data-timer-preset'), 10);
        var label = document.getElementById('timer-session-name').value.trim();
        setTimerDurationMinutes(mins, label);
      });
    }

    document.getElementById('form-timer-setup').addEventListener('submit', function (e) {
      e.preventDefault();
      var h = parseNonNegativeInt(document.getElementById('timer-input-hours').value, 24);
      var m = parseNonNegativeInt(document.getElementById('timer-input-minutes').value, 59);
      var label = document.getElementById('timer-session-name').value.trim();
      var errEl = document.getElementById('err-timer-setup');

      if (isNaN(h) || isNaN(m)) {
        errEl.textContent = 'Enter valid non-negative hours (0–24) and minutes (0–59).';
        return;
      }
      var totalMin = h * 60 + m;
      if (totalMin <= 0) {
        errEl.textContent = 'Timer duration must be at least 1 minute.';
        return;
      }
      errEl.textContent = '';
      setTimerDurationMinutes(totalMin, label);
      showInAppToast('Timer set to ' + formatDurationLabel(totalMin) + '.');
    });

    document.getElementById('timer-load-exam').addEventListener('change', function () {
      var id = this.value;
      if (!id) return;
      var ex = state.exams.find(function (x) { return x.id === id; });
      if (ex) {
        setTimerDurationMinutes(ex.durationMinutes, ex.name);
        showInAppToast('Loaded "' + ex.name + '" into timer.');
      }
      this.value = '';
    });

    // Exams filter & sort
    var examFilterBtns = document.querySelectorAll('[data-exam-filter]');
    for (var ef = 0; ef < examFilterBtns.length; ef++) {
      examFilterBtns[ef].addEventListener('click', function () {
        state.examFilter = this.getAttribute('data-exam-filter');
        for (var k = 0; k < examFilterBtns.length; k++) {
          var isSel = examFilterBtns[k] === this;
          examFilterBtns[k].classList.toggle('is-active', isSel);
          examFilterBtns[k].setAttribute('aria-selected', isSel ? 'true' : 'false');
        }
        renderExamsList();
      });
    }

    document.getElementById('exam-sort-order').addEventListener('change', function () {
      state.examSort = this.value === 'desc' ? 'desc' : 'asc';
      renderExamsList();
    });

    document.getElementById('btn-request-notifications').addEventListener('click', handleNotificationButtonClick);

    // Settings controls
    document.getElementById('btn-theme-light').addEventListener('click', function () {
      state.settings.theme = 'light';
      saveSettings();
      applySettingsUI();
    });

    document.getElementById('btn-theme-dark').addEventListener('click', function () {
      state.settings.theme = 'dark';
      saveSettings();
      applySettingsUI();
    });

    document.getElementById('btn-clock-12').addEventListener('click', function () {
      state.settings.clockFormat = '12';
      saveSettings();
      applySettingsUI();
      renderHomeDashboard();
      renderExamsList();
      renderTimerUI();
      calculateDurationFinish();
    });

    document.getElementById('btn-clock-24').addEventListener('click', function () {
      state.settings.clockFormat = '24';
      saveSettings();
      applySettingsUI();
      renderHomeDashboard();
      renderExamsList();
      renderTimerUI();
      calculateDurationFinish();
    });

    document.getElementById('btn-toggle-sound').addEventListener('click', function () {
      state.settings.soundEnabled = !state.settings.soundEnabled;
      saveSettings();
      applySettingsUI();
    });

    document.getElementById('btn-download-zip').addEventListener('click', handleDownloadZip);
    document.getElementById('btn-open-about').addEventListener('click', openAboutModal);
    document.getElementById('btn-open-privacy').addEventListener('click', openPrivacyModal);
    document.getElementById('btn-clear-all-data').addEventListener('click', handleClearAllData);
  }

  function init() {
    loadAllState();
    applySettingsUI();
    initBackNavigation();
    bindEvents();
    registerOfflineWorker();

    // Initial computations & renders
    calculateDurationFinish();
    calculateQuestionTime();
    calculateMarksTime();
    renderHomeDashboard();
    renderTimerUI();
    renderExamsList();
    populateTimerExamSelect();
    updateNotificationStatusUI();
    checkExamRemindersAndTransitions();

    // Sync timer inputs with restored state
    var totalMins = Math.round(state.timer.totalMs / 60000);
    document.getElementById('timer-input-hours').value = String(Math.floor(totalMins / 60));
    document.getElementById('timer-input-minutes').value = String(totalMins % 60);
    document.getElementById('timer-session-name').value = state.timer.sessionName || '';

    // 1-second precision loop for countdown, live clock, reminders & live timer
    setInterval(function () {
      renderHeroAndLiveClock();
      tickLiveTimer();
      checkExamRemindersAndTransitions();
    }, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();