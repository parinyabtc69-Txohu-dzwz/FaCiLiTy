// ============================================================================
// 🔔 FaCiLiTy Real-Time In-App Notification Hub & Web Push Center
// พัฒนาโดย: Taohx_dz_parinya | AI Assistant: Antigravity
// ฟรี 100% ไร้ขีดจำกัดโควต้า รองรับ In-App Toast, Web Audio Chime และ Service Worker
// ============================================================================

const NotificationHub = (function () {
  // รหัสเซสชันเฉพาะของแท็บ/เบราว์เซอร์นี้ (สำหรับแยกแยะเครื่องที่สั่งยิง เพื่อไม่ให้ดังซ้ำ)
  const CURRENT_SESSION_ID = 'sess_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);

  // Set สำหรับจดจำ Notification IDs ที่เคยเห็นหรือประมวลผลแล้ว ป้องกันการเด้งซ้ำ 100%
  const knownDocIds = new Set();

  // สถานะภายในของระบบ
  let notifications = [];
  let pendingTickets = [];
  let startedOrClosedTicketIds = new Set();
  let closedTicketIds = new Set();
  let archivedTicketIds = new Set();
  let allTicketIds = new Set();
  let hasTicketsLoaded = false;
  let latestTicketDocs = [];
  let isTicketsWindowTruncated = false;
  const ticketSubscribers = new Set();
  const TICKET_LISTEN_LIMIT = 150;
  const NOTIF_LISTEN_LIMIT = 50;
  let pendingCatchupDocs = [];
  const viewedTicketTimestamps = new Map();
  const prunedDocIds = new Set();
  let pruneRunning = false;
  let currentTab = 'all'; // 'all' | 'unread' | 'my'
  let isListenerActive = false;
  let unsubNotifications = null;
  let unsubTickets = null;
  let hasBoundDocumentEvents = false;
  let hasBoundAuthObserver = false;
  let audioContextInstance = null;
  let audioElementInstance = null;

  // คีย์สำหรับเก็บประวัติที่อ่านแล้วและที่ลบแล้วในเครื่อง
  const STORAGE_READ_KEY = 'facility_read_notif_ids_v1';
  const STORAGE_DELETED_KEY = 'facility_deleted_notif_ids_v1';
  const STORAGE_SOUND_KEY = 'facility_notif_sound_enabled';

  // คีย์ VAPID สำหรับ Firebase Cloud Messaging Web Push (ล็อกหน้าจอ / สลีป)
  const FCM_VAPID_KEY = 'BAU_fcE9IXe9lm6ExVioCModZ_tSUJi5D6T5WjcelG772_jGcdN4lRhU88NQxIT_SudIcPFzXcrUuhDvR2jBwfo';
  let isFcmListenerSet = false;
  let currentFcmToken = null;

  // ── 1. ระบบจำสถานะการอ่านและรายการที่ถูกลบ (Read / Deleted) ────────────────
  function escHtml(v) {
    const s = (v === null || v === undefined) ? '' : String(v);
    if (typeof window.sanitizeHtml === 'function') return window.sanitizeHtml(s);
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#x27;');
  }

  function getCurrentUserEmail() {
    return (
      (typeof currentEmail !== 'undefined' && currentEmail) ||
      window.currentEmail ||
      localStorage.getItem('logged_email') ||
      ''
    ).toLowerCase().trim();
  }

  function getReadIds() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_READ_KEY) || '[]');
    } catch (e) {
      return [];
    }
  }

  function saveReadId(id) {
    if (!id) return;
    const ids = getReadIds();
    if (!ids.includes(id)) {
      ids.push(id);
      // จำกัดเก็บไม่เกิน 500 ID ล่าสุดเพื่อประหยัดหน่วยความจำ
      if (ids.length > 500) ids.splice(0, ids.length - 500);
      try {
        localStorage.setItem(STORAGE_READ_KEY, JSON.stringify(ids));
      } catch (e) { }
    }
  }

  function markReadInFirestore(ids) {
    const email = getCurrentUserEmail();
    if (!email || !Array.isArray(ids) || ids.length === 0) return;

    const cleanIds = ids.filter(id => id && !String(id).startsWith('pending_') && !String(id).startsWith('local_') && !String(id).startsWith('fcm_'));
    if (cleanIds.length === 0) return;

    // อัปเดตในหน่วยความจำทันที
    const idSet = new Set(cleanIds);
    notifications.forEach(n => {
      if (idSet.has(n.id)) {
        if (!Array.isArray(n.readBy)) n.readBy = [];
        if (!n.readBy.some(e => String(e || '').toLowerCase().trim() === email)) {
          n.readBy.push(email);
        }
      }
    });

    if (!window.firestoreDb || typeof firebase === 'undefined' || !firebase.firestore || !firebase.firestore.FieldValue) return;
    try {
      const val = firebase.firestore.FieldValue.arrayUnion(email);
      Promise.all(
        cleanIds.map(id => {
          try {
            return Promise.resolve(window.firestoreDb.collection('notifications').doc(id).update({ readBy: val })).catch(() => { });
          } catch (_) {
            return Promise.resolve();
          }
        })
      ).catch(() => { });
    } catch (_) { }
  }

  function getDeletedIds() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_DELETED_KEY) || '[]');
    } catch (e) {
      return [];
    }
  }

  function saveDeletedId(id) {
    if (!id) return;
    const ids = getDeletedIds();
    if (!ids.includes(id)) {
      ids.push(id);
      if (ids.length > 500) ids.splice(0, ids.length - 500);
      try {
        localStorage.setItem(STORAGE_DELETED_KEY, JSON.stringify(ids));
      } catch (e) { }
    }
  }

  // ── 2. ระบบเสียงแจ้งเตือนสังเคราะห์ 2 โทน (Web Audio API & HTML5 Audio Chime) ───
  // เล่นเสียง "ตึ้ง... ตึ้ง..." ใสกังวาน ไม่ต้องดาวน์โหลดไฟล์ภายนอก โหลดทันที 0ms
  let isAudioUnlocked = false;

  function unlockAudioContext() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!audioContextInstance && AudioCtx) {
        audioContextInstance = new AudioCtx();
      }
      if (audioContextInstance) {
        if (audioContextInstance.state === 'suspended') {
          audioContextInstance.resume().catch(() => { });
        }
        // ปลดล็อก audio pipeline บน iOS WebKit โดยรัน silent buffer ทันทีระหว่าง touch gesture
        if (!isAudioUnlocked) {
          try {
            const buffer = audioContextInstance.createBuffer(1, 1, 22050);
            const source = audioContextInstance.createBufferSource();
            source.buffer = buffer;
            source.connect(audioContextInstance.destination);
            source.start(0);
            isAudioUnlocked = true;
          } catch (_) { }
        }
      }

      // เตรียม HTML5 Audio Instance สำรองไว้ล่วงหน้า และ Prime ทันทีใน touch gesture เพื่อให้ iOS ยอมรับ async play
      if (!audioElementInstance) {
        const src = window.CHIME_WAV_BASE64 || (typeof CHIME_WAV_BASE64 !== 'undefined' ? CHIME_WAV_BASE64 : '');
        if (src) {
          audioElementInstance = new Audio(src);
          audioElementInstance.volume = 0.85;
          audioElementInstance.play().then(() => {
            audioElementInstance.pause();
            audioElementInstance.currentTime = 0;
          }).catch(() => { });
        }
      }
    } catch (_) { }
  }

  function playAudioElementFallback() {
    try {
      const src = window.CHIME_WAV_BASE64 || (typeof CHIME_WAV_BASE64 !== 'undefined' ? CHIME_WAV_BASE64 : '');
      if (!src) return;
      if (!audioElementInstance) {
        audioElementInstance = new Audio(src);
        audioElementInstance.volume = 0.85;
      }
      audioElementInstance.currentTime = 0;
      const p = audioElementInstance.play();
      if (p !== undefined) {
        p.catch(() => { });
      }
    } catch (_) { }
  }

  // ฟังก์ชันกำเนิดโทนเสียงระฆัง/กระดิ่งแก้ว (Chime Tone Generator)
  function playBellTone(ctx, freq, startTime, duration, volume = 0.22) {
    try {
      // 1. คลื่นความถี่หลัก (Fundamental Sine) ให้เสียงทุ้มอุ่น ละมุน ("ตึ้ง")
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(freq, startTime);
      gain1.gain.setValueAtTime(0.001, startTime);
      gain1.gain.linearRampToValueAtTime(volume, startTime + 0.018);
      gain1.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(startTime);
      osc1.stop(startTime + duration);

      // 2. คลื่นความถี่โอเวอร์โทน (Harmonic Overtone) ให้เสียงใสกังวานเหมือนระฆังจริง
      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(freq * 2.0, startTime);
      gain2.gain.setValueAtTime(0.001, startTime);
      gain2.gain.linearRampToValueAtTime(volume * 0.3, startTime + 0.015);
      gain2.gain.exponentialRampToValueAtTime(0.0001, startTime + (duration * 0.75));
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(startTime);
      osc2.stop(startTime + duration);
    } catch (_) { }
  }

  async function playChime() {
    try {
      if (!isNotificationEligibleRole()) return;
      const soundEnabled = localStorage.getItem(STORAGE_SOUND_KEY) !== 'false';
      if (!soundEnabled) return;

      unlockAudioContext();

      // 1. ลองเล่นผ่าน Web Audio API (ความหน่วง 0ms เสียงก้องคมชัด)
      if (audioContextInstance) {
        try {
          if (audioContextInstance.state === 'suspended') {
            await audioContextInstance.resume();
          }
          const now = audioContextInstance.currentTime;
          // 🔔 ตึ้ง ครั้งที่ 1: C5 (523.25 Hz) กังวานยาว 0.65 วิ
          playBellTone(audioContextInstance, 523.25, now, 0.65, 0.24);
          // 🔔 ตึ้ง ครั้งที่ 2: G5 (783.99 Hz) กังวานยาว 0.95 วิ หลังเว้น 0.38 วิ
          playBellTone(audioContextInstance, 783.99, now + 0.38, 0.95, 0.28);
        } catch (_) { }
      }

      // 2. เสริมด้วย HTML5 Audio Element Fallback เสมอเพื่อความชัวร์ 100% บนทุกเบราว์เซอร์
      playAudioElementFallback();

      // 3. ระบบสั่นมือถือ 2 จังหวะ "ตึ้ง... ตึ้ง..." สอดคล้องกับเสียง
      if (navigator.vibrate) {
        try { navigator.vibrate([180, 180, 280]); } catch (_) { }
      }

    } catch (err) {
      console.warn('[NotificationHub] Audio chime error:', err);
    }
  }

  // ── 3. กำหนดไอคอนและสีประจำประเภทงาน (Helper) ─────────────────────────────
  function getCategoryVisuals(category, taskType) {
    const cat = (category || '').toLowerCase();
    const type = (taskType || '').toLowerCase();

    if (cat.includes('แอร์') || cat.includes('ความเย็น')) {
      return { icon: 'fa-snowflake', color: '#0284c7', bg: '#e0f2fe', label: 'งานแอร์' };
    }
    if (cat.includes('ไฟ') || cat.includes('สว่าง')) {
      return { icon: 'fa-bolt', color: '#d97706', bg: '#fef3c7', label: 'งานไฟฟ้า' };
    }
    if (cat.includes('ประปา') || cat.includes('น้ำ')) {
      return { icon: 'fa-faucet', color: '#0891b2', bg: '#cffafe', label: 'งานประปา' };
    }
    if (type.includes('it') || cat.includes('ไอที') || cat.includes('คอม')) {
      return { icon: 'fa-desktop', color: '#4f46e5', bg: '#e0e7ff', label: 'งานไอที' };
    }
    if (type.includes('av') || cat.includes('โสต') || cat.includes('เสียง')) {
      return { icon: 'fa-microphone-lines', color: '#7c3aed', bg: '#ede9fe', label: 'งานโสตฯ' };
    }
    if (type.includes('chat') || cat.includes('แชท')) {
      return { icon: 'fa-comment-dots', color: '#059669', bg: '#d1fae5', label: 'แชทงาน' };
    }
    return { icon: 'fa-wrench', color: '#265D5A', bg: '#B0EDE6', label: 'งานซ่อม' };
  }

  // ── 4. แปลงเวลาสัมพัทธ์ (Relative Time Formatter) ──────────────────────────
  function formatRelativeTime(dateInput) {
    if (!dateInput) return 'เมื่อสักครู่';
    let d;
    if (dateInput.toDate && typeof dateInput.toDate === 'function') d = dateInput.toDate();
    else if (dateInput instanceof Date) d = dateInput;
    else d = new Date(dateInput);

    if (isNaN(d.getTime())) return 'เมื่อสักครู่';

    const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
    if (diffSec < 45) return 'เมื่อสักครู่';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} นาทีที่แล้ว`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} ชั่วโมงที่แล้ว`;
    if (diffSec < 172800) return 'เมื่อวานนี้';
    return d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' });
  }

  // ── 5. แสดงกล่องแจ้งเตือนลอยหน้าจอ (Floating Toast Banner) ─────────────────
  function showToast(item) {
    if (!isNotificationEligibleRole()) return;
    const container = document.getElementById('toast-notification-container');
    if (!container) return;

    const visuals = getCategoryVisuals(item.category, item.taskType);
    const toastId = 'toast_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);

    const toast = document.createElement('div');
    toast.id = toastId;
    toast.className = 'toast-item-enter bg-white/95 backdrop-blur-md rounded-2xl shadow-2xl border border-slate-200/90 p-3.5 flex flex-col gap-2 pointer-events-auto transition-all relative overflow-hidden text-slate-800';

    const safeTitle = escHtml(item.title || 'แจ้งเตือนงานซ่อม');
    const safeBody = escHtml(item.body || item.subject || '');
    const safeLocation = escHtml(item.location || '');
    const safeTicketId = escHtml(item.ticketId || '');
    const safeNotifId = escHtml(item.id || '');
    const safeToastId = escHtml(toastId);

    toast.innerHTML = `
      <div class="flex items-start gap-3">
        <div class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-sm" style="background-color: ${visuals.bg}; color: ${visuals.color};">
          <i class="fa-solid ${visuals.icon} text-lg"></i>
        </div>
        <div class="flex-1 min-w-0 pr-4">
          <div class="flex items-center gap-2 mb-0.5">
            <span class="text-[10px] font-bold px-1.5 py-0.5 rounded-md uppercase" style="background-color: ${visuals.bg}; color: ${visuals.color};">
              ${visuals.label}
            </span>
            <span class="text-[10px] text-slate-400 font-medium">เมื่อสักครู่</span>
          </div>
          <p class="text-xs font-bold text-slate-800 truncate">${safeTitle}</p>
          <p class="text-[11px] text-slate-600 line-clamp-2 mt-0.5 leading-snug">${safeBody}</p>
          ${safeLocation ? `<p class="text-[10px] text-slate-400 mt-1 flex items-center gap-1"><i class="fa-solid fa-location-dot"></i> ${safeLocation}</p>` : ''}
        </div>
        <button type="button" data-toast-id="${safeToastId}" onclick="NotificationHub.dismissToast(this.dataset.toastId)" class="text-slate-400 hover:text-slate-600 p-1 -mr-1 -mt-1 transition-colors" title="ปิด">
          <i class="fa-solid fa-xmark text-sm"></i>
        </button>
      </div>
      <div class="flex items-center justify-between gap-2 pt-1 border-t border-slate-100">
        <span class="text-[10px] text-slate-400 font-medium">#${safeTicketId}</span>
        <button type="button" data-ticket-id="${safeTicketId}" data-toast-id="${safeToastId}" data-notif-id="${safeNotifId}" onclick="NotificationHub.openTicketAndDismiss(this.dataset.ticketId, this.dataset.toastId, this.dataset.notifId)"
          class="px-3 py-1 rounded-lg text-xs font-bold text-white transition-all shadow-sm active:scale-95" style="background-color: #265D5A;">
          ดูรายละเอียด <i class="fa-solid fa-arrow-right ml-1"></i>
        </button>
      </div>
      <div class="toast-progress-bar absolute bottom-0 left-0 h-1" style="background-color: #265D5A;"></div>
    `;

    container.appendChild(toast);

    // เลื่อนปิดอัตโนมัติเมื่อครบ 6 วินาที
    setTimeout(() => {
      dismissToast(toastId);
    }, 6000);
  }

  function dismissToast(toastId) {
    const el = document.getElementById(toastId);
    if (!el) return;
    el.classList.remove('toast-item-enter');
    el.classList.add('toast-item-leave');
    setTimeout(() => {
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }, 320);
  }

  // ── 5.5 แปลงและรวมรายการงานค้าง / คัดกรองงานที่เสร็จสิ้นแล้ว ────────────────────────
  function normalizeTicketId(id) {
    return String(id || '').replace(/^#/, '').trim();
  }

  function isTestTicketId(ticketId) {
    const tid = normalizeTicketId(ticketId);
    return Boolean(tid && (tid.startsWith('FAC-TEST-') || tid.startsWith('TEST-')));
  }

  function isFinishedTicketStatus(t) {
    if (!t) return false;
    if (t.isArchived === true || t.archived === true) return true;
    const s = String(t.status || '').trim();
    const type = String(t.type || '').toLowerCase().trim();
    const tid = normalizeTicketId(t.ticketId || t.id);
    const isProject = type === 'project' || /^(PRJ\d*-|PROJ)/i.test(tid);

    if (/ยกเลิก|ไม่อนุมัติ|ปฏิเสธ/.test(s)) return true;
    if (/เสร็จ|เรียบร้อย|ปิดงาน|ปิดโครงการ|คืนเรียบร้อย|คืนอุปกรณ์/.test(s)) return true;
    return false;
  }

  function isChatNotification(n) {
    if (!n) return false;
    const type = String(n.taskType || '').toLowerCase();
    const cat = String(n.category || '').toLowerCase();
    const title = String(n.title || '');
    return type === 'chat' || cat.includes('แชท') || title.includes('ข้อความใหม่ในงาน');
  }

  function isNewTicketNotification(n) {
    if (!n) return false;
    if (n.notifKind === 'new') return true;
    const title = String(n.title || '');
    return title.includes('งานแจ้งซ่อมใหม่') ||
      title.includes('แจ้งซ่อมไอทีใหม่') ||
      title.includes('งานโสตทัศนูปกรณ์ใหม่') ||
      title.includes('เสนอโครงการใหม่');
  }

  function isCompletionNotification(n) {
    if (!n || isChatNotification(n)) return false;
    if (n.notifKind === 'completed') return true;
    const title = String(n.title || '');
    return title.includes('งานซ่อมเสร็จสิ้นแล้ว') ||
      title.includes('โครงการได้รับการอนุมัติแล้ว') ||
      title.includes('แจ้งผลการพิจารณาโครงการ') ||
      title.includes('เสร็จสิ้น') ||
      title.includes('ปิดงาน');
  }

  function isNotificationRead(n, readIds = getReadIds()) {
    if (!n || n.isPendingTask) return false;
    if (readIds.includes(n.id)) return true;

    const myEmail = getCurrentUserEmail();
    if (myEmail && Array.isArray(n.readBy)) {
      if (n.readBy.some(e => String(e || '').toLowerCase().trim() === myEmail)) {
        return true;
      }
    }

    const tid = normalizeTicketId(n.ticketId);
    if (tid && viewedTicketTimestamps.has(tid)) {
      const viewedAt = viewedTicketTimestamps.get(tid) || 0;
      const itemMs = getItemTimestampMs(n);
      if (!itemMs || itemMs <= viewedAt) return true;
    }

    return false;
  }

  function isPendingTicketStatus(t) {
    if (!t || isFinishedTicketStatus(t)) return false;
    const s = String(t.status || 'รอดำเนินการ').trim();
    const tech = String(t.techName || t.tech || t.technician || '').trim();
    const hasTech = Boolean(tech && tech !== '-');

    if (/กำลัง|รอตรวจรับ|แก้ไข/.test(s)) return false;
    if (/มอบหมาย|อนุมัติ|รับเรื่องแล้ว|รับงาน|ใช้งานอยู่|จัดเตรียมแล้ว/.test(s) && !/^รอ/.test(s)) return false;
    // หากมอบหมายช่างแล้ว (มี techName) ในระบบติดตามงานจะจัดอยู่ในหมวด "กำลังดำเนินการ" จึงไม่นับเป็นงานรอมอบหมาย
    if (hasTech) return false;
    return true;
  }

  function getItemTimestampMs(item) {
    if (!item) return 0;
    if (item.createdAtMs) return Number(item.createdAtMs) || 0;
    if (item.clientTimestamp) return Number(item.clientTimestamp) || 0;
    const c = item.createdAt;
    if (!c) return 0;
    if (typeof c.toMillis === 'function') return c.toMillis();
    if (c.seconds) return c.seconds * 1000;
    if (c instanceof Date) return c.getTime();
    const parsed = new Date(c).getTime();
    return isNaN(parsed) ? 0 : parsed;
  }

  function ticketToPendingNotif(docId, t) {
    const ticketId = String(t.ticketId || docId || '').trim();
    const status = String(t.status || 'รอดำเนินการ').trim();
    const techName = String(t.techName || t.tech || t.technician || '').trim();
    const hasTech = Boolean(techName && techName !== '-');
    const type = String(t.type || 'building').toLowerCase();
    const isWaitingAssign = !hasTech && (status === 'รอดำเนินการ' || status === 'รอมอบหมาย');

    let titlePrefix = '⏳ งานค้างรอดำเนินการ';
    if (type === 'project' && /อนุมัติ/.test(status) && (/^รอ/.test(status) || status.includes('พิจารณา'))) {
      titlePrefix = '📋 โครงการรออนุมัติ';
    } else if (type === 'project' && /อนุมัติ/.test(status)) {
      titlePrefix = '🏗️ โครงการอนุมัติแล้ว (รอปิดโครงการ)';
    } else if (isWaitingAssign) {
      titlePrefix = '⏳ รอดำเนินการ/มอบหมาย';
    } else if (status.includes('กำลัง')) {
      titlePrefix = '🔧 กำลังดำเนินการ';
    }

    const createdMs = getItemTimestampMs(t);
    const catLabel = type === 'it' ? 'งานไอที'
                   : type === 'av' ? 'งานโสตฯ'
                   : type === 'project' ? 'โครงการ'
                   : (t.category || 'งานซ่อม');
    const repName = t.reporterName || t.reporter || t.borrower || 'ผู้แจ้ง';

    return {
      id: 'pending_' + ticketId,
      ticketId: ticketId,
      title: `${titlePrefix} #${ticketId}`,
      body: `${t.subject || t.title || 'งานแจ้งซ่อม'}${t.location ? ' (' + t.location + ')' : ''} — โดย ${repName}`,
      category: catLabel,
      taskType: type,
      status: status,
      hasTech: hasTech,
      isWaitingAssign: isWaitingAssign,
      targetTechnician: techName,
      technician: techName,
      reporterName: repName,
      reporterEmail: t.reporterEmail || '',
      location: t.location || '',
      createdAt: t.createdAt || (createdMs ? new Date(createdMs) : new Date()),
      createdAtMs: createdMs,
      isPendingTask: true
    };
  }

  function shouldHideNotification(n, readIds, pendingTicketIds) {
    if (!n) return true;
    const deletedIds = getDeletedIds();
    if (deletedIds.includes(n.id)) return true;
    if (n.title === 'Test Auth Write') return true;
    if (!isTargetRecipient(n)) return true;

    const tid = normalizeTicketId(n.ticketId);
    const isChat = isChatNotification(n);
    const isTest = n.isTest === true || isTestTicketId(tid);

    if (tid && pendingTicketIds.has(tid) && !isChat) {
      return true; // แสดงผ่านรายการงานค้างที่มีสถานะสดแล้ว ไม่ให้ซ้ำซ้อน
    }
    if (tid && startedOrClosedTicketIds.has(tid) && !isChat && isNewTicketNotification(n)) {
      return true; // หากงานนั้นเริ่มทำแล้วหรือเสร็จสิ้นแล้ว ไม่ต้องค้างแจ้งเตือนงานใหม่เดิม
    }

    if (tid && !isTest && hasTicketsLoaded) {
      // งานถูกลบออกจากระบบหรือถูกจัดเก็บเข้าคลังแล้ว -> นำออกจากการแจ้งเตือนทันที (กรณีโหลดครบทั้งคอลเลกชัน)
      if ((!isTicketsWindowTruncated && !allTicketIds.has(tid)) || archivedTicketIds.has(tid)) {
        return true;
      }
      // งานเสร็จสิ้นแล้ว: ลบแจ้งเตือนระหว่างทางทันที ส่วนแจ้งเตือนผล "เสร็จสิ้น/อนุมัติ" ซ่อนเมื่อกดเข้าไปดูแล้ว/อ่านแล้ว
      if (closedTicketIds.has(tid)) {
        if (!isCompletionNotification(n)) {
          return true;
        }
        if (isNotificationRead(n, readIds)) {
          return true;
        }
      }
    }

    return false;
  }

  function getCombinedItems() {
    const readIds = getReadIds();

    // 1. งานค้างทั้งหมดที่ยังไม่ได้ดำเนินการ/ยังไม่เสร็จสิ้น (ค้างไว้เสมอตามสิทธิ์บทบาท)
    const activePending = pendingTickets.filter(p => isTargetRecipient(p));
    const pendingTicketIds = new Set(activePending.map(p => normalizeTicketId(p.ticketId)));

    // 2. รายการแจ้งเตือนอื่นๆ จากคอลเลกชัน notifications
    const extraNotifs = notifications.filter(n => !shouldHideNotification(n, readIds, pendingTicketIds));

    const combined = [...activePending, ...extraNotifs];

    // เรียงลำดับ: งานค้างรอดำเนินการ/ยังไม่มอบหมายช่างขึ้นก่อน ตามด้วยงานกำลังซ่อมและรายการล่าสุด
    combined.sort((a, b) => {
      const aWait = a.isPendingTask && (a.status === 'รอดำเนินการ' || a.isWaitingAssign) ? 1 : 0;
      const bWait = b.isPendingTask && (b.status === 'รอดำเนินการ' || b.isWaitingAssign) ? 1 : 0;
      if (aWait !== bWait) return bWait - aWait;

      const aPend = a.isPendingTask ? 1 : 0;
      const bPend = b.isPendingTask ? 1 : 0;
      if (aPend !== bPend) return bPend - aPend;

      return getItemTimestampMs(b) - getItemTimestampMs(a);
    });

    return combined;
  }

  // ── 6. อัปเดตตัวเลขแจ้งเตือนที่ปุ่มกระดิ่ง (Badge Counter) ───────────────────
  function updateBadge() {
    const readIds = getReadIds();
    const allItems = getCombinedItems();
    const pendingCount = allItems.filter(n => n.isPendingTask).length;
    const unreadExtraCount = allItems.filter(n => !n.isPendingTask && !isNotificationRead(n, readIds)).length;
    const totalAlertCount = pendingCount + unreadExtraCount;

    const globalBadge = document.getElementById('global-overdue-badge');
    if (globalBadge) {
      if (totalAlertCount > 0) {
        globalBadge.textContent = totalAlertCount > 99 ? '99+' : totalAlertCount;
        globalBadge.classList.remove('hidden');
      } else {
        globalBadge.classList.add('hidden');
      }
    }

    const dropdownCount = document.getElementById('dropdown-unread-count');
    if (dropdownCount) {
      if (totalAlertCount > 0) {
        dropdownCount.textContent = pendingCount > 0 ? `${pendingCount} งานค้าง` : `${totalAlertCount} ใหม่`;
        dropdownCount.classList.remove('hidden');
      } else {
        dropdownCount.classList.add('hidden');
      }
    }
  }

  // ── 7. แสดงผลรายการใน Dropdown ศูนย์การแจ้งเตือน ───────────────────────────
  function renderList() {
    const listEl = document.getElementById('notification-list');
    if (!listEl) return;

    const readIds = getReadIds();
    const myName = (window.currentTeacher || localStorage.getItem('logged_teacher') || '').toLowerCase().trim();
    const myEmail = (window.currentEmail || localStorage.getItem('logged_email') || '').toLowerCase().trim();

    const activeNotifications = getCombinedItems();

    let filtered = activeNotifications;
    if (currentTab === 'unread') {
      // แท็บยังไม่อ่าน/งานค้าง: แสดงงานค้างทั้งหมดที่ยังทำไม่เสร็จ + แจ้งเตือนที่ยังไม่อ่าน
      filtered = activeNotifications.filter(n => n.isPendingTask || !isNotificationRead(n, readIds));
    } else if (currentTab === 'my') {
      filtered = activeNotifications.filter(n => {
        const rName = (n.reporterName || '').toLowerCase();
        const rEmail = (n.reporterEmail || n.targetUserEmail || '').toLowerCase();
        const tTech = (n.targetTechnician || n.technician || '').toLowerCase();
        return (myName && (rName.includes(myName) || tTech.includes(myName))) ||
          (myEmail && rEmail === myEmail);
      });
    }

    if (filtered.length === 0) {
      listEl.innerHTML = `
        <div class="p-8 text-center text-slate-400 text-xs">
          <i class="fa-regular fa-bell-slash text-2xl mb-2 text-slate-300 block"></i>
          ไม่มีงานค้างหรือการแจ้งเตือนในหมวดนี้
        </div>
      `;
      return;
    }

    let html = '';
    filtered.forEach(item => {
      const isRead = !item.isPendingTask && isNotificationRead(item, readIds);
      const visuals = getCategoryVisuals(item.category, item.taskType);
      const timeStr = escHtml(formatRelativeTime(item.createdAt));
      const safeTech = escHtml(item.technician || '');
      const safeStatus = escHtml(item.status || '');
      const safeTitle = escHtml(item.title || 'แจ้งเตือน');
      const safeBody = escHtml(item.body || item.subject || '');
      const safeTicketId = escHtml(item.ticketId || '');
      const safeItemId = escHtml(item.id || '');

      let statusPillHtml = '';
      if (item.isPendingTask) {
        if (item.isWaitingAssign) {
          statusPillHtml = `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 border border-rose-200">⚠️ รอมอบหมาย/ดำเนินการ</span>`;
        } else if (item.status === 'รอดำเนินการ') {
          statusPillHtml = `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-orange-100 text-orange-700 border border-orange-200">⏳ รอดำเนินการ${safeTech ? ' (' + safeTech + ')' : ''}</span>`;
        } else if (String(item.status || '').includes('กำลัง')) {
          statusPillHtml = `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">🔧 กำลังซ่อม${safeTech ? ' (' + safeTech + ')' : ''}</span>`;
        } else {
          statusPillHtml = `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 border border-violet-200">${safeStatus}</span>`;
        }
      }

      const rowBgClass = item.isPendingTask
        ? (item.isWaitingAssign ? 'bg-rose-50/40 hover:bg-rose-50/80' : 'bg-amber-50/30 hover:bg-amber-50/70')
        : (isRead ? 'opacity-85 hover:bg-slate-50' : 'bg-emerald-50/30 hover:bg-slate-50');

      html += `
        <div data-ticket-id="${safeTicketId}" data-notif-id="${safeItemId}" onclick="NotificationHub.openTicketAndDismiss(this.dataset.ticketId, null, this.dataset.notifId)"
          class="group p-2.5 rounded-xl transition-colors cursor-pointer flex items-start gap-2.5 relative ${rowBgClass}">
          <div class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5 text-xs font-bold" style="background-color: ${visuals.bg}; color: ${visuals.color};">
            <i class="fa-solid ${visuals.icon}"></i>
          </div>
          <div class="flex-1 min-w-0 pr-1">
            <div class="flex items-center justify-between gap-1">
              <p class="text-xs font-bold text-slate-800 truncate">${safeTitle}</p>
              <span class="text-[10px] text-slate-400 shrink-0">${timeStr}</span>
            </div>
            <p class="text-[11px] text-slate-600 line-clamp-1 mt-0.5">${safeBody}</p>
            <div class="flex items-center flex-wrap gap-1.5 mt-1">
              <span class="text-[9px] font-semibold px-1.5 py-0.5 rounded" style="background-color: ${visuals.bg}; color: ${visuals.color};">
                ${visuals.label}
              </span>
              ${statusPillHtml}
              ${safeTicketId ? `<span class="text-[9px] font-mono font-semibold text-slate-500">#${safeTicketId}</span>` : ''}
            </div>
          </div>
          ${item.isPendingTask ? `
            <span class="px-2 py-1 rounded-lg bg-[#265D5A]/10 text-[#265D5A] group-hover:bg-[#265D5A] group-hover:text-white text-[10px] font-bold transition-colors shrink-0 mt-1 flex items-center gap-1" title="คลิกเพื่อเปิดดูและจัดการงานนี้">
              จัดการ <i class="fa-solid fa-chevron-right text-[8px]"></i>
            </span>
          ` : `
            <button type="button" data-notif-id="${safeItemId}" onclick="event.stopPropagation(); NotificationHub.deleteItem(this.dataset.notifId);"
              class="w-7 h-7 rounded-lg text-slate-300 hover:text-rose-600 hover:bg-rose-50 active:scale-95 flex items-center justify-center transition-all shrink-0 mt-0.5"
              title="ลบการแจ้งเตือนนี้">
              <i class="fa-solid fa-trash-can text-xs"></i>
            </button>
          `}
          ${!isRead ? `<span class="w-2 h-2 rounded-full ${item.isWaitingAssign ? 'bg-rose-500' : 'bg-emerald-500'} absolute bottom-2 right-2.5" title="งานค้าง / ยังไม่อ่าน"></span>` : ''}
        </div>
      `;
    });

    listEl.innerHTML = html;
  }

  // ── 8. สลับแท็บตัวกรอง (Tab Switcher) ──────────────────────────────────────
  function setTab(tab) {
    currentTab = tab;
    ['all', 'unread', 'my'].forEach(t => {
      const btn = document.getElementById(`notif-tab-${t}`);
      if (btn) {
        if (t === tab) {
          btn.className = 'flex-1 py-2 text-center text-[#265D5A] border-b-2 border-[#265D5A] transition-colors';
        } else {
          btn.className = 'flex-1 py-2 text-center text-slate-500 hover:text-slate-800 border-b-2 border-transparent transition-colors';
        }
      }
    });
    renderList();
  }

  // ── 9. ทำเครื่องหมายว่าอ่านแล้วทั้งหมด (Mark all as read) ──────────────────
  function markAllAsRead() {
    const visibleNonPending = getCombinedItems().filter(n => !n.isPendingTask);
    const idsToMark = Array.from(new Set([
      ...notifications.map(n => n.id),
      ...visibleNonPending.map(n => n.id)
    ].filter(Boolean)));
    idsToMark.forEach(id => saveReadId(id));
    markReadInFirestore(idsToMark);
    updateBadge();
    renderList();
  }

  // ── 9.5 ลบเอกสารในคอลเลกชัน notifications เป็นชุด และเคลียร์แจ้งเตือนตามรหัสงาน ──
  async function deleteNotificationDocs(docIds) {
    if (!window.firestoreDb || !Array.isArray(docIds) || docIds.length === 0) return;
    try {
      const uniqueIds = Array.from(new Set(docIds.filter(Boolean)));
      for (let i = 0; i < uniqueIds.length; i += 400) {
        const batch = window.firestoreDb.batch();
        uniqueIds.slice(i, i + 400).forEach(id => {
          batch.delete(window.firestoreDb.collection('notifications').doc(id));
        });
        await batch.commit();
      }
    } catch (err) {
      console.warn('[NotificationHub] Batch delete error:', err);
    }
  }

  function markTicketAsViewed(rawTicketId) {
    const cleanId = normalizeTicketId(rawTicketId);
    if (!cleanId) return;
    viewedTicketTimestamps.set(cleanId, Date.now());

    const matchingIds = notifications
      .filter(n => normalizeTicketId(n.ticketId) === cleanId)
      .map(n => n.id);

    if (matchingIds.length > 0) {
      matchingIds.forEach(id => saveReadId(id));
      markReadInFirestore(matchingIds);
    }
    updateBadge();
    renderList();
  }

  async function clearByTicketId(rawTicketId, options = {}) {
    const cleanId = normalizeTicketId(rawTicketId);
    if (!cleanId) return;
    const excludeId = options.excludeId || '';
    const includeCompletion = options.includeCompletion !== false;

    const matchingLocal = notifications.filter(n => {
      if (!n || n.id === excludeId) return false;
      if (normalizeTicketId(n.ticketId) !== cleanId) return false;
      if (!includeCompletion && isCompletionNotification(n)) return false;
      return true;
    });

    if (matchingLocal.length > 0) {
      const removeSet = new Set(matchingLocal.map(n => n.id));
      matchingLocal.forEach(n => saveDeletedId(n.id));
      notifications = notifications.filter(n => !removeSet.has(n.id));
      updateBadge();
      renderList();
    }

    if (!window.firestoreDb) return;
    try {
      const docsToDelete = new Set(matchingLocal.map(n => n.id));
      const snap = await window.firestoreDb.collection('notifications')
        .where('ticketId', '==', cleanId)
        .get();
      snap.forEach(doc => {
        if (doc.id === excludeId) return;
        const data = { id: doc.id, ...(doc.data() || {}) };
        if (!includeCompletion && isCompletionNotification(data)) return;
        docsToDelete.add(doc.id);
      });
      await deleteNotificationDocs(Array.from(docsToDelete));
    } catch (err) {
      console.warn('[NotificationHub] clearByTicketId Firestore cleanup note:', err);
    }
  }

  async function pruneStaleFinishedNotifs() {
    if (pruneRunning || !hasTicketsLoaded || !window.firestoreDb) return;
    const MAX_COMPLETION_AGE_MS = 14 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const candidates = [];

    notifications.forEach(n => {
      if (!n || !n.id || prunedDocIds.has(n.id)) return;
      const tid = normalizeTicketId(n.ticketId);
      if (!tid || n.isTest === true || isTestTicketId(tid)) return;

      const isDeletedTicket = !isTicketsWindowTruncated && !allTicketIds.has(tid);
      const isArchivedTicket = archivedTicketIds.has(tid);
      const isClosedTicket = closedTicketIds.has(tid);

      let shouldPrune = false;
      if (isDeletedTicket || isArchivedTicket) {
        shouldPrune = true;
      } else if (isClosedTicket) {
        if (!isCompletionNotification(n)) {
          shouldPrune = true;
        } else {
          const itemMs = getItemTimestampMs(n);
          if (itemMs && (now - itemMs > MAX_COMPLETION_AGE_MS)) {
            shouldPrune = true;
          }
        }
      }

      if (shouldPrune) {
        candidates.push(n.id);
      }
    });

    if (candidates.length === 0) return;
    pruneRunning = true;
    candidates.forEach(id => prunedDocIds.add(id));
    try {
      await deleteNotificationDocs(candidates);
      console.log(`[NotificationHub] 🧹 Pruned ${candidates.length} stale notification(s) for finished/deleted tickets`);
    } finally {
      pruneRunning = false;
    }
  }

  // ── 10. ลบการแจ้งเตือนรายข้อ (Delete Single Notification) ───────────────────
  async function deleteItem(id) {
    if (!id) return;
    saveDeletedId(id);
    notifications = notifications.filter(n => n.id !== id);
    updateBadge();
    renderList();

    // ลบออกจาก Firestore
    if (window.firestoreDb) {
      try {
        await window.firestoreDb.collection('notifications').doc(id).delete();
      } catch (_) { }
    }
  }

  // ── 11. ลบการแจ้งเตือนทั้งหมด (Clear All Notifications - คงงานค้างที่ยังไม่เสร็จไว้เสมอ) ────
  async function clearAll() {
    const activeItems = getCombinedItems().filter(n => !n.isPendingTask);
    const activePendingCount = pendingTickets.filter(p => isTargetRecipient(p)).length;

    if (activeItems.length === 0) {
      if (typeof Swal !== 'undefined') {
        Swal.fire({
          icon: 'info',
          title: activePendingCount > 0 ? 'คงเหลือเฉพาะงานค้าง' : 'ไม่มีการแจ้งเตือน',
          text: activePendingCount > 0
            ? `รายการงานค้างทั้ง ${activePendingCount} งานจะแสดงค้างไว้ในกระดิ่งจนกว่างานจะดำเนินการเสร็จสิ้นครับ`
            : 'ไม่มีรายการแจ้งเตือนค้างอยู่ในระบบครับ',
          timer: 2200,
          showConfirmButton: false
        });
      }
      return;
    }

    let confirm = true;
    if (typeof Swal !== 'undefined') {
      const res = await Swal.fire({
        title: 'ล้างประวัติแจ้งเตือนทั่วไป?',
        text: activePendingCount > 0
          ? `จะลบเฉพาะแจ้งเตือนทั่วไป ส่วนงานค้างที่ยังไม่เสร็จสิ้น (${activePendingCount} งาน) จะยังคงแสดงอยู่ในกระดิ่งครับ`
          : 'ต้องการลบประวัติการแจ้งเตือนทั้งหมดออกจากระบบใช่หรือไม่',
        icon: 'warning',
        showCancelButton: true,
        confirmButtonColor: '#e11d48',
        cancelButtonColor: '#64748b',
        confirmButtonText: '<i class="fa-solid fa-trash-can mr-1"></i> ล้างแจ้งเตือนทั่วไป',
        cancelButtonText: 'ยกเลิก'
      });
      confirm = res.isConfirmed;
    }

    if (!confirm) return;

    const idsToDelete = activeItems.map(n => n.id).filter(Boolean);
    const deleteSet = new Set(idsToDelete);
    idsToDelete.forEach(id => saveDeletedId(id));

    await deleteNotificationDocs(idsToDelete);

    notifications = notifications.filter(n => !deleteSet.has(n.id));
    updateBadge();
    renderList();

    if (typeof Swal !== 'undefined') {
      Swal.fire({
        icon: 'success',
        title: 'ล้างแจ้งเตือนทั่วไปเรียบร้อย',
        text: activePendingCount > 0
          ? `คงเหลือรายการงานค้าง ${activePendingCount} งานที่รอดำเนินการครับ`
          : 'ลบรายการแจ้งเตือนทั้งหมดออกจากระบบเรียบร้อยครับ',
        timer: 1800,
        showConfirmButton: false
      });
    }
  }

  // ── 12. เปิดดูงานและทำเครื่องหมายว่าอ่านแล้ว (งานที่เสร็จสิ้นแล้วเมื่อกดเข้าไปดูจะหายออกจากกระดิ่ง) ──
  function openTicketAndDismiss(ticketId, toastId, notifId) {
    if (toastId) dismissToast(toastId);
    const cleanId = normalizeTicketId(ticketId);

    if (notifId && !String(notifId).startsWith('pending_')) {
      saveReadId(notifId);
      markReadInFirestore([notifId]);
    }

    if (cleanId && closedTicketIds.has(cleanId)) {
      markTicketAsViewed(cleanId);
    }

    // ปิด dropdown หากเปิดอยู่
    const notifDropdown = document.getElementById('notification-dropdown');
    if (notifDropdown && !notifDropdown.classList.contains('hidden')) {
      notifDropdown.classList.add('hidden');
    }

    updateBadge();
    renderList();

    if (!cleanId || isTestTicketId(cleanId)) return;

    // เปิดดูรายละเอียดงานในระบบ TrackUI ทันที
    if (window.TrackUI && typeof window.TrackUI.open === 'function') {
      window.TrackUI.open(cleanId);
    } else if (window.TrackUI && typeof window.TrackUI.showTicketDetailModal === 'function') {
      window.TrackUI.showTicketDetailModal(cleanId);
    } else if (typeof window.openTaskDetailModal === 'function') {
      window.openTaskDetailModal(cleanId);
    } else if (typeof window.nav === 'function') {
      window.nav('page-track');
    }
  }

  // ── 11. ตรวจสอบสิทธิ์ผู้รับตามบทบาทหน้าที่ (เปิดทุกโรล ยกเว้น Teacher) ─
  const ALL_OPERATIONAL_ROLES = ['admin', 'supervisor', 'staff', 'tech', 'av', 'executive'];
  const ROLE_TEST_TARGETS = [
    { key: 'admin', label: 'Admin (ผู้ดูแลระบบ)', shortLabel: 'Admin', roles: ['admin'], icon: 'fa-shield-halved', badgeBg: 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100' },
    { key: 'supervisor', label: 'Supervisor (หัวหน้างาน)', shortLabel: 'Supervisor', roles: ['supervisor'], icon: 'fa-user-tie', badgeBg: 'bg-teal-50 text-teal-700 border-teal-200 hover:bg-teal-100' },
    { key: 'staff', label: 'Staff (เจ้าหน้าที่ส่วนกลาง)', shortLabel: 'Staff', roles: ['staff'], icon: 'fa-headset', badgeBg: 'bg-cyan-50 text-cyan-700 border-cyan-200 hover:bg-cyan-100' },
    { key: 'tech', label: 'Tech (ช่างซ่อมบำรุง / ไอที)', shortLabel: 'Tech', roles: ['tech'], icon: 'fa-wrench', badgeBg: 'bg-blue-50 text-blue-700 border-blue-200 hover:bg-blue-100' },
    { key: 'av', label: 'AV (เจ้าหน้าที่โสตฯ)', shortLabel: 'AV', roles: ['av'], icon: 'fa-microphone-lines', badgeBg: 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100' },
    { key: 'executive', label: 'Executive (ผู้บริหาร)', shortLabel: 'Executive', roles: ['executive'], icon: 'fa-crown', badgeBg: 'bg-violet-50 text-violet-700 border-violet-200 hover:bg-violet-100' },
    { key: 'all', label: 'ทุกบทบาท (ยกเว้นครู)', shortLabel: 'ALL', roles: ALL_OPERATIONAL_ROLES.slice(), icon: 'fa-bullhorn', badgeBg: 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100' }
  ];

  function getCurrentRoleNormalized() {
    const role = (
      (typeof currentRole !== 'undefined' && currentRole) ||
      window.currentRole ||
      localStorage.getItem('logged_role') ||
      ''
    );
    return String(role || '').trim().toLowerCase();
  }

  function hasActiveLoginSession_() {
    const email = (
      (typeof currentEmail !== 'undefined' && currentEmail) ||
      window.currentEmail ||
      localStorage.getItem('logged_email') ||
      ''
    ).trim();
    const name = (
      (typeof currentTeacher !== 'undefined' && currentTeacher) ||
      window.currentTeacher ||
      localStorage.getItem('logged_teacher') ||
      ''
    ).trim();
    return Boolean(email || name);
  }

  function hasFirebaseWriteAuth_() {
    if (!hasActiveLoginSession_()) return false;
    const isLocalHost = typeof location !== 'undefined' && ['localhost', '127.0.0.1'].includes(location.hostname);
    if (isLocalHost && localStorage.getItem('local_dev_bypass') === '1') return true;
    const authInst = (typeof window !== 'undefined' && window.firebaseAuth) || null;
    if (authInst) return Boolean(authInst.currentUser);
    return true;
  }

  function isNotificationEligibleRole(roleOverride) {
    if (!hasActiveLoginSession_()) return false;
    const role = String(roleOverride !== undefined ? roleOverride : getCurrentRoleNormalized()).trim().toLowerCase();
    if (!role || role === 'teacher' || role === 'user' || role === 'guest' || role.includes('ครู')) {
      return false;
    }
    return matchesTargetRoles_(role, ALL_OPERATIONAL_ROLES);
  }

  function isStrictAdmin() {
    return getCurrentRoleNormalized() === 'admin';
  }

  function getTargetRolesForTaskType(_taskType, _urgency = '') {
    return ALL_OPERATIONAL_ROLES.slice();
  }

  function matchesTargetRoles_(userRoleStr, targetRoles) {
    if (!Array.isArray(targetRoles) || targetRoles.length === 0) return false;
    const role = String(userRoleStr || '').trim().toLowerCase();
    if (!role || role === 'teacher' || role === 'user' || role === 'guest' || role.includes('ครู')) return false;
    return targetRoles.some(raw => {
      const r = String(raw || '').trim().toLowerCase();
      if (!r || r === 'teacher' || r === 'user' || r === 'guest') return false;
      if (role === r || role.includes(r)) return true;
      if (r === 'admin' && role.includes('ผู้ดูแล')) return true;
      if (r === 'tech' && role.includes('ช่าง')) return true;
      if (r === 'av' && role.includes('โสต')) return true;
      if (r === 'executive' && role.includes('ผู้บริหาร')) return true;
      return false;
    });
  }

  function isTargetRecipient(item) {
    if (!item) return false;

    // 0. ปิดการแจ้งเตือนทั้งหมดสำหรับโรลครู (Teacher) และผู้ที่ยังไม่เข้าสู่ระบบ
    if (!isNotificationEligibleRole()) {
      return false;
    }

    // 1. การแจ้งเตือนทดสอบระบบ: ถ้าระบุ targetRoles ชัดเจน ให้ส่งเฉพาะโรลเป้าหมาย (ไม่รวม Teacher); ถ้าไม่ระบุ ให้เปิดทุกโรลที่ไม่ใช่ครู
    const isTestItem = item.isTest === true || isTestTicketId(item.ticketId);
    if (isTestItem) {
      const tRoles = Array.isArray(item.targetRoles)
        ? item.targetRoles.map(r => String(r || '').trim().toLowerCase()).filter(Boolean)
        : [];
      if (tRoles.length === 0) {
        return true;
      }
      return matchesTargetRoles_(getCurrentRoleNormalized(), tRoles);
    }

    // 2. งานจริงในระบบทุกประเภท: เปิดแจ้งเตือนผ่านแอปให้ครบทุกโรลที่ไม่ใช่ครู (Admin / Supervisor / Staff / Tech / AV / Executive)
    return true;
  }

  // ── 12. ระบบจัดการสิทธิ์การแจ้งเตือนบนอุปกรณ์ (Device Push & Native Permission) ───
  function checkIsAdminUser() {
    return isNotificationEligibleRole();
  }

  function checkNotificationPermission() {
    if (!('Notification' in window)) {
      return 'unsupported';
    }
    return Notification.permission; // 'default' | 'granted' | 'denied'
  }

  function updatePermissionUI() {
    const perm = checkNotificationPermission();
    const dropdownBanner = document.getElementById('notif-permission-status');
    const homeBanners = document.querySelectorAll('.notif-permission-prompt-card');
    const bellBtn = document.getElementById('notification-bell');
    const notifDropdown = document.getElementById('notification-dropdown');
    const adminActions = document.getElementById('notif-admin-actions');
    const canNotify = isNotificationEligibleRole();

    // ปิด/ซ่อนระบบแจ้งเตือนผ่านแอปทั้งหมดสำหรับโรลครู (Teacher) และผู้ที่ยังไม่เข้าสู่ระบบ
    if (!canNotify) {
      homeBanners.forEach(el => el.classList.add('hidden'));
      if (dropdownBanner) dropdownBanner.classList.add('hidden');
      if (adminActions) {
        adminActions.classList.add('hidden');
        adminActions.classList.remove('flex');
      }
      if (bellBtn) bellBtn.classList.add('hidden');
      if (notifDropdown) notifDropdown.classList.add('hidden');
      return;
    }

    if (bellBtn) bellBtn.classList.remove('hidden');

    if (perm === 'granted') {
      // ✅ ได้รับอนุญาตแล้ว: ปิดซ่อนการ์ดขอสิทธิ์
      homeBanners.forEach(el => el.classList.add('hidden'));

      if (dropdownBanner) {
        dropdownBanner.innerHTML = `
          <div class="flex items-center gap-2">
            <span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
            <span class="text-[11px] font-semibold text-emerald-800">เปิดการแจ้งเตือนบนอุปกรณ์แล้ว</span>
          </div>
          <button onclick="NotificationHub.testDeviceNotification()" class="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white rounded-lg text-[10px] font-bold shadow-sm transition-all flex items-center gap-1 shrink-0">
            <i class="fa-solid fa-bell"></i> ยิงทดสอบเตือน
          </button>
        `;
        dropdownBanner.className = 'px-3 py-1.5 bg-emerald-50 border-b border-emerald-100 flex items-center justify-between text-xs';
        dropdownBanner.classList.remove('hidden');
      }
    } else if (perm === 'denied') {
      // ⚠️ ผู้ใช้เคยกดปฏิเสธไว้
      homeBanners.forEach(el => el.classList.add('hidden'));

      if (dropdownBanner) {
        dropdownBanner.innerHTML = `
          <div class="flex items-center gap-2 text-rose-700 text-[11px]">
            <i class="fa-solid fa-bell-slash text-rose-500 shrink-0"></i>
            <span>การแจ้งเตือนถูกปิดกั้นในเบราว์เซอร์ (แตะรูปกุญแจหน้า URL เพื่ออนุญาต)</span>
          </div>
        `;
        dropdownBanner.className = 'px-3 py-1.5 bg-rose-50 border-b border-rose-100 flex items-center justify-between text-xs';
        dropdownBanner.classList.remove('hidden');
      }
    } else if (perm === 'default') {
      // 🔔 ยังไม่เคยขออนุญาต: แสดงการ์ดขอสิทธิ์ให้ผู้ใช้เปิดใช้งาน
      homeBanners.forEach(el => el.classList.remove('hidden'));

      if (dropdownBanner) {
        dropdownBanner.innerHTML = `
          <div class="flex items-center gap-2">
            <i class="fa-solid fa-bell text-amber-500 animate-bounce text-sm"></i>
            <div>
              <p class="text-xs font-bold text-amber-900">เปิดการแจ้งเตือนบนโทรศัพท์</p>
              <p class="text-[10px] text-amber-700">รับเสียงเตือนงานซ่อมทันทีแม้พับจอ</p>
            </div>
          </div>
          <button onclick="NotificationHub.requestNativePermission()" class="px-3 py-1.5 bg-[#265D5A] hover:bg-[#1a403d] active:scale-95 text-white rounded-xl text-xs font-bold shadow transition-all shrink-0">
            เปิดใช้งาน
          </button>
        `;
        dropdownBanner.className = 'px-3 py-2 bg-gradient-to-r from-amber-50 to-orange-50 border-b border-amber-200 flex items-center justify-between gap-2 text-xs';
        dropdownBanner.classList.remove('hidden');
      }
    } else {
      // 📱 unsupported (เช่น Safari บน iOS ที่ยังไม่ได้ Add to Home Screen)
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
      const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;

      if (isIOS && !isStandalone) {
        homeBanners.forEach(el => {
          el.innerHTML = `
            <div class="flex items-start sm:items-center gap-3">
              <div class="w-10 h-10 rounded-xl bg-[#265D5A] text-white flex items-center justify-center text-lg shrink-0 shadow-sm">
                <i class="fa-solid fa-arrow-up-from-bracket"></i>
              </div>
              <div>
                <p class="text-xs sm:text-sm font-bold text-slate-800">เพิ่มแอปลงหน้าจอโฮมเพื่อเปิดการแจ้งเตือน (iOS)</p>
                <p class="text-[11px] text-slate-500">แตะปุ่มแชร์ <i class="fa-solid fa-arrow-up-from-bracket"></i> ใน Safari แล้วเลือก <strong>"เพิ่มไปยังหน้าจอโฮม (Add to Home Screen)"</strong> เพื่อรับเสียงเตือนเต็มรูปแบบ</p>
              </div>
            </div>
          `;
          el.classList.remove('hidden');
        });
      } else {
        homeBanners.forEach(el => el.classList.add('hidden'));
      }
      if (dropdownBanner) dropdownBanner.classList.add('hidden');
    }

    // เปิดปุ่มควบคุมทดสอบแจ้งเตือนสำหรับทุกบทบาทที่ไม่ใช่ครู
    if (adminActions) {
      adminActions.classList.remove('hidden');
      adminActions.classList.add('flex');
    }
  }

  async function requestNativePermission() {
    if (!isNotificationEligibleRole()) return;
    unlockAudioContext();

    // 1. ตรวจสอบว่าอนุญาตไปแล้วหรือยัง เพื่อป้องกันการแจ้งเตือนซ้ำซ้อน
    if ('Notification' in window && Notification.permission === 'granted') {
      updatePermissionUI();
      requestFCMToken();
      testDeviceNotification();
      return;
    }

    if (!('Notification' in window)) {
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
      if (isIOS) {
        if (typeof Swal !== 'undefined') {
          Swal.fire({
            icon: 'info',
            title: 'วิธีเปิดการแจ้งเตือนบน iPhone / iPad',
            html: `
              <div class="text-left text-xs text-slate-600 space-y-2">
                <p>1. แตะปุ่ม <strong>แชร์ (Share <i class="fa-solid fa-arrow-up-from-bracket"></i>)</strong> ด้านล่างของ Safari</p>
                <p>2. เลื่อนลงแล้วเลือก <strong>"เพิ่มไปยังหน้าจอโฮม (Add to Home Screen)"</strong></p>
                <p>3. เปิดแอปจากหน้าจอโฮม จะสามารถเปิดเสียงเตือนและ Web Push ได้ 100% ครับ</p>
              </div>
            `,
            confirmButtonText: 'รับทราบ',
            confirmButtonColor: '#265D5A'
          });
        }
      } else {
        if (typeof Swal !== 'undefined') {
          Swal.fire({
            icon: 'info',
            title: 'การแจ้งเตือนในระบบ',
            text: 'ระบบแจ้งเตือนแบบ In-App และเสียงสังเคราะห์พร้อมใช้งานแล้วครับ'
          });
        }
      }
      return;
    }

    try {
      const permission = await Notification.requestPermission();
      updatePermissionUI();

      if (permission === 'granted') {
        playChime();

        showToast({
          id: 'perm_ok_' + Date.now(),
          title: '✅ เปิดรับการแจ้งเตือนบนอุปกรณ์สำเร็จ!',
          body: 'คุณจะได้รับเสียงเตือนและข้อความงานซ่อมแบบเรียลไทม์ แม้พับหน้าจอครับ',
          category: 'ทั่วไป'
        });

        showDeviceNotification('🎉 FaCiLiTy เปิดการแจ้งเตือนบนเครื่องแล้ว', {
          body: 'ระบบพร้อมส่งเสียงเตือนและแจ้งเตือนงานซ่อมทันทีเมื่อมีรายการใหม่ครับ',
          tag: 'facility-welcome'
        });

        // 2. ขอ FCM Web Push Token และบันทึกลง Firestore (fcm_tokens) สำหรับแจ้งเตือนตอนล็อกหน้าจอ
        requestFCMToken();

      } else if (permission === 'denied') {
        if (typeof Swal !== 'undefined') {
          Swal.fire({
            icon: 'warning',
            title: 'การแจ้งเตือนถูกปิดกั้น',
            text: 'คุณครูได้กดปฏิเสธไว้ หากต้องการเปิดรับเสียงแจ้งเตือน ให้แตะไอคอนแม่กุญแจหน้า URL แล้วเลือก "อนุญาตการแจ้งเตือน" ครับ',
            confirmButtonText: 'เข้าใจแล้ว',
            confirmButtonColor: '#265D5A'
          });
        }
      }
    } catch (err) {
      console.warn('[NotificationHub] requestPermission error:', err);
    }
  }

  function showDeviceNotification(title, options = {}) {
    try {
      if (!isNotificationEligibleRole()) return;
      if (!('Notification' in window)) return;
      if (Notification.permission !== 'granted') return;

      const defaultOpts = {
        body: options.body || 'มีงานแจ้งซ่อมหรืออัปเดตใหม่ในระบบ',
        icon: './img/icon-192.png',
        badge: './img/logo.png',
        vibrate: [200, 100, 200],
        tag: options.tag || ('facility-notif-' + Date.now()),
        renotify: true,
        data: {
          url: options.url || (((typeof window !== 'undefined' && window.location) ? (window.location.origin + window.location.pathname) : './') + (options.ticketId ? ('?ticketId=' + encodeURIComponent(options.ticketId)) : '')),
          ticketId: options.ticketId || ''
        }
      };

      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(reg => {
          reg.showNotification(title, defaultOpts);
        }).catch(() => {
          try { new Notification(title, defaultOpts); } catch (e) { }
        });
      } else {
        try { new Notification(title, defaultOpts); } catch (e) { }
      }
    } catch (e) {
      console.warn('[NotificationHub] showDeviceNotification error:', e);
    }
  }

  function showWebPush(item) {
    showDeviceNotification(item.title || 'FaCiLiTy • มีการแจ้งเตือนใหม่', {
      body: item.body || item.subject || 'มีงานแจ้งซ่อมหรืออัปเดตใหม่ในระบบ',
      ticketId: item.ticketId
    });
  }

  // ── 11.1 ขอสิทธิ์และดึง FCM Token สำหรับ Web Push ล็อกหน้าจอ ────────────
  async function requestFCMToken(retryCount = 0) {
    try {
      if (!isNotificationEligibleRole() || !hasFirebaseWriteAuth_()) {
        return null;
      }
      if (!('Notification' in window) || Notification.permission !== 'granted') {
        console.log('[NotificationHub] Notification permission not granted, skipping FCM token request');
        return null;
      }

      if (!window.firebaseMessaging) {
        if (retryCount < 5) {
          setTimeout(() => requestFCMToken(retryCount + 1), 600);
        } else {
          console.warn('[NotificationHub] Firebase Messaging not available after retry');
        }
        return null;
      }

      // รอ Service Worker registration ให้พร้อม
      let swReg = null;
      if (navigator.serviceWorker) {
        swReg = await navigator.serviceWorker.ready.catch(() => null);
      }

      console.log('[NotificationHub] 📲 Requesting FCM Token with VAPID Key...');
      const tokenOptions = {
        vapidKey: FCM_VAPID_KEY
      };
      if (swReg) {
        tokenOptions.serviceWorkerRegistration = swReg;
      }

      const token = await window.firebaseMessaging.getToken(tokenOptions);
      if (token) {
        currentFcmToken = token;
        try { localStorage.setItem('facility_fcm_token', token); } catch (_) { }
        console.log('[NotificationHub] 🎯 FCM Token obtained successfully:', token.substring(0, 15) + '...');
        await saveFCMTokenToFirestore(token);
        setupFCMForegroundListener();
        return token;
      } else {
        console.warn('[NotificationHub] No FCM token returned. Check notification permission and VAPID key.');
        return null;
      }
    } catch (err) {
      console.warn('[NotificationHub] FCM getToken error:', err);
      return null;
    }
  }

  // ── 11.2 บันทึก FCM Token ลง Firestore (fcm_tokens) พร้อมผูกบทบาทและอีเมล ──
  async function saveFCMTokenToFirestore(token) {
    if (!token) return;
    if (!isNotificationEligibleRole() || !hasFirebaseWriteAuth_()) return;
    if (!window.firestoreDb) {
      setTimeout(() => saveFCMTokenToFirestore(token), 1000);
      return;
    }

    try {
      const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
      const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
      const platform = isIOS ? (isStandalone ? 'ios_pwa' : 'ios_safari') : (isMobile ? 'android' : 'desktop');
      
      const currentUser = (typeof currentTeacher !== 'undefined' && currentTeacher) || window.currentTeacher || localStorage.getItem('logged_teacher') || 'ผู้ใช้งาน';
      const currentUserEmail = (typeof currentEmail !== 'undefined' && currentEmail) || window.currentEmail || localStorage.getItem('logged_email') || '';
      let userRole = (typeof currentRole !== 'undefined' && currentRole) || window.currentRole || localStorage.getItem('logged_role') || 'Teacher';
      if (isStrictAdmin() && (!userRole || userRole === 'Teacher' || userRole === 'user')) {
        userRole = 'Admin';
      }

      const safeTokenId = token.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 80);

      await window.firestoreDb.collection('fcm_tokens').doc(safeTokenId).set({
        token: token,
        userName: currentUser,
        userEmail: currentUserEmail,
        role: userRole,
        platform: platform,
        isStandalone: isStandalone,
        userAgent: navigator.userAgent,
        updatedAt: (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue)
          ? firebase.firestore.FieldValue.serverTimestamp()
          : new Date(),
        updatedAtMs: Date.now()
      }, { merge: true });

      console.log('[NotificationHub] 💾 FCM Token saved with role:', platform, currentUser, userRole, currentUserEmail);

      // บันทึกลง Google Sheets ผ่าน Apps Script ควบคู่ไปด้วยสำหรับการส่ง Web Push จากหลังบ้าน
      try {
        const scriptEndpoint = (typeof scriptURL !== 'undefined') ? scriptURL : 'https://script.google.com/macros/s/AKfycbyMZhZ6AftlGNqrcu15xKGXjIxq9zPCaJZbJooi9qBykjT4pjA71mQpn1kfz8-qyaiaLg/exec';
        fetch(scriptEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({
            action: 'register_fcm_token',
            token: token,
            userName: currentUser,
            userEmail: currentUserEmail,
            role: userRole,
            platform: platform,
            isStandalone: isStandalone,
            userAgent: navigator.userAgent
          })
        }).catch(() => { });
      } catch (errSync) { }
    } catch (e) {
      console.warn('[NotificationHub] saveFCMToken error:', e);
    }
  }

  // อัปเดตข้อมูลบทบาทและอีเมลของ Token เมื่อผู้ใช้ล็อกอินหรือสลับบัญชี
  function refreshTokenProfile() {
    const token = currentFcmToken || localStorage.getItem('facility_fcm_token');
    if (token) {
      saveFCMTokenToFirestore(token);
    }
  }

  // ลบ Token ของอุปกรณ์ออกจาก Firestore เมื่อผู้ใช้ล็อกเอาต์ (กันเด้งแจ้งเตือนค้างบนเครื่องเดิม)
  function unregisterFCMProfile() {
    const token = currentFcmToken || localStorage.getItem('facility_fcm_token');
    if (!token || !window.firestoreDb) return;
    try {
      const authInst = window.firebaseAuth || null;
      if (!authInst || !authInst.currentUser) return;
      const safeTokenId = token.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 80);
      const colRef = window.firestoreDb.collection('fcm_tokens');
      const docRef = colRef && typeof colRef.doc === 'function' ? colRef.doc(safeTokenId) : null;
      if (docRef && typeof docRef.delete === 'function') {
        Promise.resolve(docRef.delete()).catch(() => { });
      }
    } catch (_) { }
  }

  // ── 11.3 ดักฟังข้อความ FCM เมื่อเปิดแอปอยู่หน้าจอ (Foreground Listener) ─────────
  function setupFCMForegroundListener() {
    if (isFcmListenerSet || !window.firebaseMessaging) return;
    try {
      window.firebaseMessaging.onMessage(payload => {
        console.log('[NotificationHub] 🔔 FCM Foreground message received:', payload);
        const ticketId = (payload.data && payload.data.ticketId) || '';

        // ป้องกันเสียงและ Toast เด้งซ้ำ 2 รอบหาก Firestore Real-Time ทำงานไปแล้ว
        if (ticketId && knownDocIds.has(ticketId)) {
          console.log('[NotificationHub] ⏭️ Skipping duplicate FCM toast, already displayed by Firestore:', ticketId);
          return;
        }
        if (ticketId) knownDocIds.add(ticketId);

        const title = (payload.notification && payload.notification.title) ||
                      (payload.data && payload.data.title) ||
                      'FaCiLiTy แจ้งเตือน';
        const body = (payload.notification && payload.notification.body) ||
                     (payload.data && payload.data.body) ||
                     '';

        playChime();
        showToast({
          id: 'fcm_' + Date.now(),
          ticketId: ticketId,
          title: title,
          body: body,
          category: 'งานซ่อม',
          taskType: 'repair',
          location: 'ศูนย์ FaCiLiTy',
          createdAt: new Date()
        });
      });
      isFcmListenerSet = true;
      console.log('[NotificationHub] 🎧 FCM Foreground listener configured');
    } catch (e) {
      console.warn('[NotificationHub] setupFCMForegroundListener error:', e);
    }
  }

  function requireStrictAdminAlert_() {
    if (isNotificationEligibleRole()) return true;
    if (typeof Swal !== 'undefined') {
      Swal.fire({
        icon: 'info',
        title: 'ปิดการแจ้งเตือนสำหรับบทบาทครู',
        text: 'การแจ้งเตือนผ่านแอปเปิดให้ใช้งานสำหรับผู้ดูแลและทีมงานทุกบทบาท (ยกเว้นครู) ครับ',
        timer: 2200,
        showConfirmButton: false
      });
    }
    return false;
  }

  function resolveRoleTestConfig_(roleKey) {
    if (Array.isArray(roleKey)) {
      const normalized = roleKey.map(r => String(r || '').trim().toLowerCase()).filter(Boolean);
      const labels = normalized.map(k => {
        const match = ROLE_TEST_TARGETS.find(t => t.key === k);
        return match ? match.shortLabel : k;
      });
      return {
        key: normalized.join('_') || 'admin',
        shortLabel: labels.join(', ') || 'Custom',
        label: labels.join(', ') || 'Custom',
        roles: normalized.length ? normalized : ['admin']
      };
    }
    const cleanKey = String(roleKey || 'admin').trim().toLowerCase();
    return ROLE_TEST_TARGETS.find(t => t.key === cleanKey) || {
      key: cleanKey,
      shortLabel: cleanKey,
      label: cleanKey,
      roles: [cleanKey]
    };
  }

  function dispatchTestNotification_({ testId, title, body, targetRoles, targetLabel, skipWebPush = false, triggerOS = false, allowSelfPushFallback = false }) {
    unlockAudioContext();
    playChime();

    // แสดงป้าย Toast บนหน้าจอผู้กดทันที เพื่อยืนยันผลการยิงทดสอบ
    showToast({
      id: 'local_test_' + Date.now(),
      ticketId: testId,
      title,
      body,
      category: targetLabel ? `ทดสอบ (${targetLabel})` : 'ทดสอบ',
      taskType: 'test',
      isTest: true,
      targetRoles,
      location: 'ศูนย์ FaCiLiTy',
      createdAt: new Date()
    });

    if (triggerOS && 'Notification' in window && Notification.permission === 'granted') {
      showDeviceNotification(title, {
        body: `[ทดสอบ ${testId}] ${body}`,
        tag: 'facility-test-' + Date.now(),
        ticketId: testId
      });
    }

    const testPayload = {
      ticketId: testId,
      title,
      body,
      category: 'ทดสอบ',
      taskType: 'test',
      isTest: true,
      targetRoles,
      targetRoleLabel: targetLabel || '',
      location: 'ศูนย์ FaCiLiTy',
      reporterName: window.currentTeacher || localStorage.getItem('logged_teacher') || 'Admin',
      skipWebPush: Boolean(skipWebPush)
    };

    if (window.firestoreDb) {
      publish(testPayload).catch(err => {
        console.warn('[NotificationHub] test broadcast error:', err);
      });

      if (!skipWebPush && allowSelfPushFallback) {
        setTimeout(() => {
          if (document.visibilityState === 'hidden' && currentFcmToken) {
            dispatchFCMWebPush(testPayload, true).catch(() => { });
          }
        }, 3000);
      }
    } else {
      console.warn('[NotificationHub] firestoreDb not ready for test broadcast');
    }

    return testId;
  }

  function testDeviceNotification() {
    if (!requireStrictAdminAlert_()) return false;

    const testId = 'FAC-TEST-' + Math.floor(1000 + Math.random() * 9000);
    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    const deviceLabel = isMobile ? 'โทรศัพท์มือถือ' : 'คอมพิวเตอร์';

    return dispatchTestNotification_({
      testId,
      title: '🔔 ทดสอบการแจ้งเตือนแบบเรียลไทม์',
      body: `ยิงทดสอบจาก ${deviceLabel} — เสียงเตือนและป้าย In-App ส่งถึงทุกบทบาท (ยกเว้นครู)`,
      targetRoles: ALL_OPERATIONAL_ROLES.slice(),
      targetLabel: 'ทุกบทบาท (ยกเว้นครู)',
      skipWebPush: false,
      triggerOS: true,
      allowSelfPushFallback: true
    });
  }

  // ยิงทดสอบแจ้งเตือนเจาะจงตามบทบาท (Role-Targeted Test Notification)
  function testRoleNotification(roleKey = 'admin', options = {}) {
    if (!requireStrictAdminAlert_()) return false;

    const cfg = resolveRoleTestConfig_(roleKey);
    const roleTag = String(cfg.shortLabel || 'ROLE').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'ROLE';
    const testId = `FAC-TEST-${roleTag}-${Math.floor(1000 + Math.random() * 9000)}`;
    const customMsg = options && options.message ? String(options.message).trim() : '';
    const skipWebPush = Boolean(options && options.skipWebPush);
    const sender = window.currentTeacher || localStorage.getItem('logged_teacher') || 'ผู้ใช้งาน';

    const title = `🎯 [ทดสอบโรล: ${cfg.shortLabel}] ทดสอบแจ้งเตือน`;
    const body = customMsg || `ยิงทดสอบจาก ${sender} ถึงบทบาท ${cfg.label} (ตรวจสอบการกรองสิทธิ์ In-App & Web Push)`;

    return dispatchTestNotification_({
      testId,
      title,
      body,
      targetRoles: cfg.roles,
      targetLabel: cfg.shortLabel,
      skipWebPush,
      triggerOS: matchesTargetRoles_(getCurrentRoleNormalized(), cfg.roles),
      allowSelfPushFallback: false
    });
  }

  // ล้างเอกสารแจ้งเตือนทดสอบทั้งหมด (isTest: true หรือ FAC-TEST-*) จาก Firestore
  async function clearTestNotifications() {
    if (!requireStrictAdminAlert_()) return 0;

    let deletedCount = 0;
    const localTestIds = notifications
      .filter(n => n && (n.isTest === true || isTestTicketId(n.ticketId)))
      .map(n => n.id);
    if (localTestIds.length > 0) {
      const localSet = new Set(localTestIds);
      localTestIds.forEach(id => saveDeletedId(id));
      notifications = notifications.filter(n => !localSet.has(n.id));
      updateBadge();
      renderList();
    }

    if (window.firestoreDb) {
      try {
        const snap = await window.firestoreDb.collection('notifications').where('isTest', '==', true).get();
        const docIds = [];
        if (snap) snap.forEach(doc => docIds.push(doc.id));
        const allIds = Array.from(new Set([...localTestIds, ...docIds]));
        deletedCount = allIds.length;
        if (allIds.length > 0) {
          await deleteNotificationDocs(allIds);
        }
      } catch (err) {
        console.warn('[NotificationHub] clearTestNotifications error:', err);
      }
    }

    if (typeof Swal !== 'undefined') {
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: deletedCount > 0 ? `ล้างแจ้งเตือนทดสอบแล้ว ${deletedCount} รายการ` : 'ไม่มีแจ้งเตือนทดสอบค้างอยู่',
        showConfirmButton: false,
        timer: 2000
      });
    }
    return deletedCount;
  }

  // หน้าต่างเลือกยิงทดสอบตามโรล (แสดงเฉพาะ Admin เท่านั้น)
  function openRoleTestModal() {
    if (!requireStrictAdminAlert_()) return;
    if (typeof Swal === 'undefined') return;

    const buttonsHtml = ROLE_TEST_TARGETS.map(t => `
      <button type="button" data-role-key="${escHtml(t.key)}"
        class="role-test-target-btn flex items-center gap-2 p-2.5 rounded-xl border text-left text-xs font-bold transition-all active:scale-95 ${t.badgeBg}">
        <i class="fa-solid ${t.icon} w-4 text-center shrink-0"></i>
        <span class="truncate">${escHtml(t.label)}</span>
      </button>
    `).join('');

    Swal.fire({
      title: '🎯 ยิงทดสอบแจ้งเตือนตามโรล',
      html: `
        <div class="text-left space-y-3 mt-1">
          <p class="text-xs text-slate-500">เลือกบทบาทเป้าหมายที่ต้องการทดสอบ (เปิดใช้งานทุกบทบาท ยกเว้นครู)</p>
          <div>
            <label class="block text-[11px] font-bold text-slate-600 mb-1">ข้อความทดสอบเพิ่มเติม (ไม่บังคับ)</label>
            <input type="text" id="role-test-custom-msg" class="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500" placeholder="เช่น ทดสอบระบบแจ้งเตือนรอบเช้า...">
          </div>
          <label class="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer select-none">
            <input type="checkbox" id="role-test-send-push" checked class="w-4 h-4 accent-indigo-600 rounded">
            <span>ส่ง Web Push ปลุกหน้าจอล็อกมือถือด้วย (FCM)</span>
          </label>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1" id="role-test-btn-grid">
            ${buttonsHtml}
          </div>
          <div class="pt-2 border-t border-slate-200 flex items-center justify-between gap-2">
            <span class="text-[10px] text-slate-400">เปิดใช้งานทุกบทบาท (ยกเว้น Teacher)</span>
            <button type="button" id="btn-clear-all-test-notifs" class="px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 transition-colors">
              <i class="fa-solid fa-broom mr-1"></i> ล้างแจ้งเตือนทดสอบทั้งหมด
            </button>
          </div>
        </div>
      `,
      showConfirmButton: false,
      showCloseButton: true,
      width: '500px',
      didOpen: () => {
        const container = document.getElementById('role-test-btn-grid');
        if (container) {
          container.querySelectorAll('.role-test-target-btn').forEach(btn => {
            btn.addEventListener('click', () => {
              const roleKey = btn.dataset.roleKey;
              const msgEl = document.getElementById('role-test-custom-msg');
              const pushEl = document.getElementById('role-test-send-push');
              const customMsg = msgEl ? msgEl.value.trim() : '';
              const skipWebPush = pushEl ? !pushEl.checked : false;
              Swal.close();
              const tid = testRoleNotification(roleKey, { message: customMsg, skipWebPush });
              if (tid) {
                const cfg = resolveRoleTestConfig_(roleKey);
                Swal.fire({
                  toast: true,
                  position: 'top-end',
                  icon: 'success',
                  title: `ส่งทดสอบไปที่ ${cfg.shortLabel} (${tid})`,
                  showConfirmButton: false,
                  timer: 2500
                });
              }
            });
          });
        }
        const clearBtn = document.getElementById('btn-clear-all-test-notifs');
        if (clearBtn) {
          clearBtn.addEventListener('click', async () => {
            Swal.close();
            await clearTestNotifications();
          });
        }
      }
    });
  }

  // ── 12.1 ทดสอบส่งแจ้งเตือนเข้า LINE กลุ่ม (มีเสียงเตือนบนหน้าจอล็อกโทรศัพท์ 100%) ───
  async function testLineNotification() {
    if (!requireStrictAdminAlert_()) return;
    if (typeof Swal !== 'undefined') {
      Swal.fire({
        title: 'กำลังส่งแจ้งเตือนเข้า LINE กลุ่ม...',
        text: 'โปรดตรวจสอบการแจ้งเตือนบน LINE ในโทรศัพท์ของคุณ',
        allowOutsideClick: false,
        didOpen: () => { Swal.showLoading(); }
      });
    }

    try {
      const apiKeyVal = (typeof ResourceHubCore !== 'undefined' && ResourceHubCore.api && ResourceHubCore.api.apiKey)
        ? ResourceHubCore.api.apiKey
        : 'FACILITY_SECURE_API_v1';
      const url = (typeof scriptURL !== 'undefined') ? scriptURL : 'https://script.google.com/macros/s/AKfycbyMZhZ6AftlGNqrcu15xKGXjIxq9zPCaJZbJooi9qBykjT4pjA71mQpn1kfz8-qyaiaLg/exec';
      const testId = 'TEST-' + Math.floor(1000 + Math.random() * 9000);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          apiKey: apiKeyVal,
          action: 'notify_chat',
          ticketId: testId,
          senderName: window.currentTeacher || 'เต้าหู้ ปริญญา',
          role: 'admin',
          taskTitle: 'ทดสอบระบบแจ้งเตือนเข้าโทรศัพท์ผ่าน LINE',
          message: '🔔 ทดสอบส่งเสียงและแจ้งเตือนเข้าโทรศัพท์ผ่าน LINE กลุ่ม FaCiLiTy สำเร็จเรียบร้อย (ดังและสั่นแม้พับหน้าจอ 100%)'
        })
      });
      const rawText = await res.text();
      let json = null;
      try { json = rawText ? JSON.parse(rawText) : null; } catch (_) {}
      const lineRes = json && json.lineResult ? json.lineResult : null;
      if (!res.ok || (json && json.status === 'error')) {
        throw new Error((json && json.message) || (`HTTP ${res.status}`));
      }
      if (lineRes && lineRes.ok === false) {
        const detailMsg = lineRes.reason === 'NO_TOKENS'
          ? 'ไม่พบ LINE Bot Token ใน Google Apps Script (Script Properties: LINE_CHANNEL_ACCESS_TOKENS / LINE_CHANNEL_ACCESS_TOKEN)'
          : (lineRes.reason === 'NO_TARGETS'
            ? 'ยังไม่ได้เปิดส่งเข้ากลุ่ม LINE (ตรวจสอบ ENABLE_LINE_GROUP_NOTIFY = true และ ACTIVE_LINE_GROUP_ID)'
            : ((Array.isArray(lineRes.responses) && lineRes.responses.join(' | ')) || lineRes.reason || 'LINE API ส่งไม่สำเร็จ'));
        if (typeof Swal !== 'undefined') {
          Swal.fire({
            icon: 'warning',
            title: 'ส่งเข้า LINE ไม่สำเร็จ',
            text: detailMsg
          });
        }
        return lineRes;
      }
      if (typeof Swal !== 'undefined') {
        Swal.fire({
          icon: 'success',
          title: 'ส่งเข้า LINE สำเร็จ!',
          text: 'ข้อความถูกส่งเข้า LINE กลุ่มเรียบร้อย โทรศัพท์จะสั่นและมีเสียงเตือนทันทีครับ',
          timer: 2200,
          showConfirmButton: false
        });
      }
      return json || { status: 'success' };
    } catch (e) {
      if (typeof Swal !== 'undefined') {
        Swal.fire({
          icon: 'error',
          title: 'เชื่อมต่อส่ง LINE ไม่สำเร็จ',
          text: (e && e.message) ? e.message : 'ไม่สามารถติดต่อ Google Apps Script ได้ กรุณาลองใหม่อีกครั้ง'
        });
      }
      return { status: 'error', message: e && e.message ? e.message : 'Network error' };
    }
  }

  // ── 13. เชื่อมต่อ Firebase Firestore Real-Time Listener ───────────────────
  function isStaleForAlert(data) {
    if (!data || !hasTicketsLoaded) return false;
    const tid = normalizeTicketId(data.ticketId);
    if (!tid || data.isTest === true || isTestTicketId(tid)) return false;
    if (!allTicketIds.has(tid) || archivedTicketIds.has(tid)) return true;
    if (closedTicketIds.has(tid) && !isCompletionNotification(data)) return true;
    return false;
  }

  function flushCatchupAlerts() {
    if (!hasTicketsLoaded || pendingCatchupDocs.length === 0) return;
    const readIds = getReadIds();
    const deletedIds = getDeletedIds();
    const queue = pendingCatchupDocs.splice(0, pendingCatchupDocs.length);

    queue.forEach(data => {
      if (!data || deletedIds.includes(data.id)) return;
      if (isNotificationRead(data, readIds)) return;
      if (isStaleForAlert(data)) return;
      if (!isTargetRecipient(data)) return;

      console.log('[NotificationHub] 🔔 Catch-up alert triggered upon device wake-up:', data.title);
      setTimeout(() => {
        showToast(data);
        playChime();
        showWebPush(data);
      }, 600);
    });
  }

  function stopListeners() {
    if (typeof unsubNotifications === 'function') {
      try { unsubNotifications(); } catch (_) { }
      unsubNotifications = null;
    }
    if (typeof unsubTickets === 'function') {
      try { unsubTickets(); } catch (_) { }
      unsubTickets = null;
    }
    isListenerActive = false;
    notifications = [];
    pendingTickets = [];
    startedOrClosedTicketIds = new Set();
    closedTicketIds = new Set();
    archivedTicketIds = new Set();
    allTicketIds = new Set();
    hasTicketsLoaded = false;
    latestTicketDocs = [];
    isTicketsWindowTruncated = false;
    ticketSubscribers.clear();
    pendingCatchupDocs = [];
    viewedTicketTimestamps.clear();
    updateBadge();
    renderList();
  }

  function initListener() {
    if (isListenerActive) return;
    if (!isNotificationEligibleRole() || !hasFirebaseWriteAuth_()) {
      return;
    }
    if (!window.firestoreDb) {
      setTimeout(initListener, 400);
      return;
    }

    try {
      isListenerActive = true;
      let isFirstLoad = true;
      console.log('[NotificationHub] 🎧 Firestore Real-Time listener connected successfully (Session: ' + CURRENT_SESSION_ID + ')');

      unsubNotifications = window.firestoreDb.collection('notifications')
        .orderBy('createdAt', 'desc')
        .limit(NOTIF_LISTEN_LIMIT)
        .onSnapshot(snapshot => {
          snapshot.docChanges().forEach(change => {
            const docId = change.doc.id;
            const data = change.doc.data() || {};
            data.id = docId;

            if (change.type === 'added') {
              const isAlreadyKnown = knownDocIds.has(docId);
              knownDocIds.add(docId);

              // ถ้าไม่ใช่การโหลดหน้าเว็บครั้งแรก และยังไม่เคยประมวลผล ID นี้มาก่อน
              if (!isFirstLoad && !isAlreadyKnown) {
                // ข้ามถ้าเป็นเครื่องนี้เองที่เพิ่งสั่งยิง (เพราะดังในเครื่องตัวเองไปแล้ว)
                if (data.senderSessionId && data.senderSessionId === CURRENT_SESSION_ID) {
                  console.log('[NotificationHub] ⏭️ Skipping self-triggered notification:', docId);
                  return;
                }

                // แจ้งเตือนเมื่อเป็นผู้รับเป้าหมาย (ข้ามแจ้งเตือนระหว่างทางของงานที่เสร็จสิ้น/ถูกลบแล้ว)
                if (!isStaleForAlert(data) && isTargetRecipient(data)) {
                  console.log('[NotificationHub] 🔔 Real-time alert triggered on this device from remote:', data.title, data.ticketId);
                  showToast(data);
                  playChime();
                  showWebPush(data);
                }
              } else if (isFirstLoad && !isAlreadyKnown) {
                // ถ้าเป็นการโหลดครั้งแรก (เช่น โทรศัพท์เพิ่งถูกปลดล็อกหน้าจอ หรือเปิดเข้ามาใหม่)
                // ตรวจสอบว่ามีรายการสดใหม่ที่เพิ่งส่งเข้ามาไม่เกิน 5 นาที ที่ยังไม่ได้อ่านหรือไม่
                const itemTime = getItemTimestampMs(data);
                const isRecent = itemTime && (Date.now() - itemTime < 300000);
                const deletedIds = getDeletedIds();
                const isUnread = !isNotificationRead(data) && !deletedIds.includes(docId);
                const isNotSelf = !data.senderSessionId || data.senderSessionId !== CURRENT_SESSION_ID;

                if (isRecent && isUnread && isNotSelf && isTargetRecipient(data)) {
                  pendingCatchupDocs.push(data);
                }
              }
            }
          });

          // เรียงลำดับรายการทั้งหมดจากใหม่ไปเก่าสำหรับแสดงใน Notification Center Dropdown
          const deletedIds = getDeletedIds();
          notifications = snapshot.docs
            .map(doc => {
              const d = doc.data() || {};
              d.id = doc.id;
              return d;
            })
            .filter(n => !deletedIds.includes(n.id));

          // ซิงก์สถานะอ่านแล้วสำหรับงานเสร็จสิ้นที่ผู้ใช้เปิดดูในเซสชันนี้แบบ cold-start
          if (viewedTicketTimestamps.size > 0) {
            const coldViewedIds = [];
            notifications.forEach(n => {
              const tid = normalizeTicketId(n.ticketId);
              if (!tid || !viewedTicketTimestamps.has(tid)) return;
              const viewedAt = viewedTicketTimestamps.get(tid) || 0;
              const itemMs = getItemTimestampMs(n);
              if (!itemMs || itemMs <= viewedAt) {
                saveReadId(n.id);
                coldViewedIds.push(n.id);
              }
            });
            if (coldViewedIds.length > 0) {
              markReadInFirestore(coldViewedIds);
            }
          }

          if (hasTicketsLoaded) {
            flushCatchupAlerts();
            pruneStaleFinishedNotifs();
          }
          updateBadge();
          renderList();
          isFirstLoad = false;
        }, err => {
          console.warn('[NotificationHub] Firestore snapshot error:', err);
          isListenerActive = false;
          setTimeout(initListener, 2000);
        });

      // ดักฟังรายการงานล่าสุดในตาราง tickets แบบจำกัดจำนวนเพื่อประหยัด Read Quota และแชร์ข้อมูลร่วมกับหน้าอื่น
      let isTicketsFirstLoad = true;
      const ticketsRef = window.firestoreDb.collection('tickets');
      const useLimitedTickets = typeof ticketsRef.orderBy === 'function' && typeof ticketsRef.limit === 'function';
      const ticketsQuery = useLimitedTickets
        ? ticketsRef.orderBy('createdAt', 'desc').limit(TICKET_LISTEN_LIMIT)
        : ticketsRef;

      unsubTickets = ticketsQuery
        .onSnapshot(snap => {
          const currentPending = [];
          const currentStartedOrClosed = new Set();
          const currentClosed = new Set();
          const currentArchived = new Set();
          const currentAll = new Set();
          const cachedDocs = [];

          snap.docs.forEach(doc => {
            const t = doc.data() || {};
            cachedDocs.push({ id: doc.id, data: t });
            const docId = normalizeTicketId(doc.id);
            const tid = normalizeTicketId(t.ticketId || doc.id);
            if (docId) currentAll.add(docId);
            if (tid) currentAll.add(tid);

            const ticketKey = tid || docId;
            if (isTicketsFirstLoad && ticketKey) {
              knownDocIds.add('ticket_' + ticketKey);
            }

            if (t.isArchived === true || t.archived === true) {
              if (docId) { currentArchived.add(docId); currentClosed.add(docId); currentStartedOrClosed.add(docId); }
              if (tid) { currentArchived.add(tid); currentClosed.add(tid); currentStartedOrClosed.add(tid); }
              return;
            }

            if (isFinishedTicketStatus({ ...t, id: doc.id })) {
              if (docId) { currentClosed.add(docId); currentStartedOrClosed.add(docId); }
              if (tid) { currentClosed.add(tid); currentStartedOrClosed.add(tid); }
            } else if (isPendingTicketStatus(t)) {
              currentPending.push(ticketToPendingNotif(doc.id, t));
            } else {
              if (docId) currentStartedOrClosed.add(docId);
              if (tid) currentStartedOrClosed.add(tid);
            }
          });

          pendingTickets = currentPending;
          startedOrClosedTicketIds = currentStartedOrClosed;
          closedTicketIds = currentClosed;
          archivedTicketIds = currentArchived;
          allTicketIds = currentAll;
          latestTicketDocs = cachedDocs;
          isTicketsWindowTruncated = Boolean(useLimitedTickets && snap.docs.length >= TICKET_LISTEN_LIMIT);
          hasTicketsLoaded = true;

          ticketSubscribers.forEach(cb => {
            try { cb(latestTicketDocs.slice(), { limit: TICKET_LISTEN_LIMIT, truncated: isTicketsWindowTruncated }); } catch (_) { }
          });

          flushCatchupAlerts();
          pruneStaleFinishedNotifs();
          updateBadge();
          renderList();

          if (isTicketsFirstLoad) {
            isTicketsFirstLoad = false;
            return;
          }

          snap.docChanges().forEach(change => {
            if (change.type === 'added') {
              if (change.doc && change.doc.metadata && change.doc.metadata.hasPendingWrites) return;
              const ticket = change.doc.data() || {};
              const ticketId = normalizeTicketId(ticket.ticketId || change.doc.id);
              if (!ticketId || knownDocIds.has('ticket_' + ticketId)) return;
              knownDocIds.add('ticket_' + ticketId);

              if (isFinishedTicketStatus({ ...ticket, id: change.doc.id })) {
                return;
              }

              // ตรวจสอบอายุของ ticket (ต้องสร้างไม่เกิน 3 นาที เพื่อป้องกันงานเก่าเด้งซ้ำ)
              const ticketTime = getItemTimestampMs(ticket);
              if (ticketTime && (Date.now() - ticketTime > 180000)) {
                return; // งานเก่า ไม่ต้องแจ้งเตือนซ้ำ
              }

              // ตรวจสอบว่ามี notification ในคอลเลกชัน notifications แล้วหรือยัง หากยังไม่มีให้เด้ง Toast
              const exists = notifications.some(n => normalizeTicketId(n.ticketId) === ticketId);
              if (!exists && ticketId) {
                const notifObj = {
                  id: 'local_' + ticketId,
                  ticketId: ticketId,
                  title: '🛠️ มีงานแจ้งซ่อมใหม่!',
                  body: `${ticket.subject || ticket.title || 'งานซ่อม'} (${ticket.location || 'ไม่ระบุสถานที่'})`,
                  category: ticket.category || 'งานซ่อม',
                  taskType: ticket.type || 'building',
                  reporterName: ticket.reporter || ticket.reporterName || 'ผู้แจ้ง',
                  createdAt: new Date()
                };
                if (isTargetRecipient(notifObj)) {
                  showToast(notifObj);
                  playChime();
                  showWebPush(notifObj);
                }
              }
            }
          });
        }, () => { });

    } catch (e) {
      console.warn('[NotificationHub] Listener init failed:', e);
      isListenerActive = false;
      setTimeout(initListener, 2000);
    }
  }

  // ── 13.5 ระบบยิง FCM v1 Web Push ผ่าน Google Apps Script Backend (Server-Side Secure Dispatch) ─────────
  async function dispatchFCMWebPush(item, forceCurrentTokenOnly = false) {
    if (!item) return;
    try {
      const pushTitle = item.title || 'FaCiLiTy • มีการแจ้งเตือนใหม่';
      const pushBody = item.body || item.subject || 'มีรายการอัปเดตใหม่ในระบบ FaCiLiTy';
      const ticketId = String(item.ticketId || '');

      // ส่งคำขอไปยัง Google Apps Script Backend ให้ dispatch FCM v1 Web Push ในเบื้องหลัง
      // ปลอดภัย 100%: ไม่ต้องเปิดเผย Service Account Private Key หรือ Tokens ในเบราว์เซอร์ (SEC-01)
      if (typeof ResourceHubCore !== 'undefined' && ResourceHubCore.api && ResourceHubCore.api.post) {
        ResourceHubCore.api.post({
          action: 'send_fcm_push',
          title: pushTitle,
          body: pushBody,
          ticketId: ticketId,
          filterOptions: {
            isTest: Boolean(forceCurrentTokenOnly || item.isTest || isTestTicketId(ticketId)),
            targetRoles: item.targetRoles || [],
            targetTech: item.targetTechnician || '',
            targetTechEmail: item.targetTechEmail || item.technicianEmail || '',
            targetEmail: item.targetUserEmail || '',
            ticketType: item.ticketType || item.taskType || '',
            priority: item.priority || ''
          }
        }).catch(err => console.warn('[NotificationHub] send_fcm_push via backend warning:', err));
        console.log('[NotificationHub] 📲 Dispatched FCM Web Push via backend for ticket:', ticketId || 'GENERAL');
      }
    } catch (err) {
      console.warn('[NotificationHub] dispatchFCMWebPush error:', err);
    }
  }

  // ── 14. ฟังก์ชันสำหรับยิงแจ้งเตือนใหม่เข้า Firestore และส่ง Web Push ปลุกจอล็อก ───
  async function publish(dataObj) {
    if (!window.firestoreDb) {
      console.warn('[NotificationHub] Cannot publish: firestoreDb not ready');
      return false;
    }
    try {
      const notifId = (dataObj && dataObj.id) || ('notif_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6));
      // จดจำ ID นี้ไว้ล่วงหน้าทันที เพื่อไม่ให้ snapshot บนเครื่องตัวเองเด้งซ้ำ
      knownDocIds.add(notifId);
      if (dataObj && dataObj.ticketId) {
        const cleanTid = normalizeTicketId(dataObj.ticketId);
        knownDocIds.add(cleanTid);
        knownDocIds.add('ticket_' + cleanTid);
      }

      const skipPush = Boolean(dataObj && dataObj.skipWebPush);
      const cleanData = { ...(dataObj || {}) };
      delete cleanData.skipWebPush;

      const payload = {
        senderSessionId: CURRENT_SESSION_ID,
        clientTimestamp: Date.now(),
        createdAtMs: Date.now(),
        createdAt: (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue)
          ? firebase.firestore.FieldValue.serverTimestamp()
          : new Date(),
        ...cleanData,
        id: notifId
      };
      await window.firestoreDb.collection('notifications').doc(notifId).set(payload);
      console.log('[NotificationHub] 🚀 Real-time notification published to Firestore successfully:', notifId, payload.title);

      // ส่ง FCM v1 Web Push ปลุกหน้าจออุปกรณ์ที่ปิดแอปหรือล็อกหน้าจออยู่ทันที
      if (!skipPush) {
        dispatchFCMWebPush(payload).catch(() => { });
      }

      return notifId;
    } catch (e) {
      console.warn('[NotificationHub] publish error:', e);
      return false;
    }
  }

  // ── 15. ทดสอบยิงแจ้งเตือนจำลอง (Test Trigger) ─────────────────────────────
  function test() {
    testDeviceNotification();
  }

  function bindAuthObserver_() {
    if (hasBoundAuthObserver) return;
    const authInst = (typeof window !== 'undefined' && window.firebaseAuth) || null;
    if (!authInst || typeof authInst.onAuthStateChanged !== 'function') return;
    hasBoundAuthObserver = true;
    authInst.onAuthStateChanged(user => {
      updatePermissionUI();
      if (user && isNotificationEligibleRole()) {
        initListener();
        updateBadge();
        renderList();
        if ('Notification' in window && Notification.permission === 'granted') {
          requestFCMToken();
        }
      } else if (!user && !hasFirebaseWriteAuth_()) {
        stopListeners();
      }
    });
  }

  // ── 16. เริ่มการทำงาน (Init) ──────────────────────────────────────────────
  function init() {
    bindAuthObserver_();
    updatePermissionUI();
    if (!isNotificationEligibleRole()) {
      stopListeners();
      return;
    }

    initListener();
    updateBadge();
    renderList();

    // ขอ / ต่ออายุ FCM Web Push Token อัตโนมัติหากผู้ใช้เคยให้สิทธิ์แล้ว
    if ('Notification' in window && Notification.permission === 'granted') {
      setTimeout(() => {
        requestFCMToken();
      }, 1200);
    }

    // ปลดล็อกระบบเสียงบนอุปกรณ์เคลื่อนที่เมื่อผู้ใช้แตะหรือคลิกหน้าจอ (ผูกครั้งเดียว)
    if (!hasBoundDocumentEvents) {
      hasBoundDocumentEvents = true;
      const unlockHandler = () => {
        unlockAudioContext();
      };
      document.addEventListener('touchstart', unlockHandler, { passive: true });
      document.addEventListener('click', unlockHandler, { passive: true });
      document.addEventListener('pointerdown', unlockHandler, { passive: true });

      // ปลดล็อกเสียงและอัปเดตสถานะทันทีเมื่อสลับกลับมาที่แอป
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          unlockAudioContext();
          updateBadge();
          renderList();
        }
      });
    }
  }

  // ── 17. ล้างแคชและบังคับอัปเดตแอปสู่เวอร์ชันล่าสุดทันที ──────────────────────
  async function forceUpdateApp() {
    if (typeof Swal !== 'undefined') {
      Swal.fire({
        title: 'กำลังอัปเดตแอป...',
        text: 'กำลังล้างแคชเก่าและดึงข้อมูลระบบเวอร์ชันล่าสุด v1.0',
        allowOutsideClick: false,
        timer: 1600,
        showConfirmButton: false,
        didOpen: () => { Swal.showLoading(); }
      });
    }

    try {
      if ('caches' in window) {
        const names = await caches.keys();
        await Promise.all(names.map(n => caches.delete(n)));
      }
      if (navigator.serviceWorker) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
    } catch (e) {
      console.warn('forceUpdateApp cleanup error:', e);
    }

    setTimeout(() => {
      window.location.replace(window.location.origin + window.location.pathname + '?v=' + Date.now());
    }, 500);
  }

  function getLatestTickets() {
    return {
      active: isListenerActive,
      loaded: hasTicketsLoaded,
      limit: TICKET_LISTEN_LIMIT,
      truncated: isTicketsWindowTruncated,
      docs: latestTicketDocs.slice()
    };
  }

  function subscribeTickets(cb) {
    if (typeof cb !== 'function') return () => {};
    ticketSubscribers.add(cb);
    if (hasTicketsLoaded) {
      try {
        cb(latestTicketDocs.slice(), { limit: TICKET_LISTEN_LIMIT, truncated: isTicketsWindowTruncated });
      } catch (_) { }
    }
    return () => {
      ticketSubscribers.delete(cb);
    };
  }

  return {
    init,
    stopListeners,
    getLatestTickets,
    subscribeTickets,
    playChime,
    unlockAudioContext,
    showToast,
    dismissToast,
    setTab,
    markAllAsRead,
    markTicketAsViewed,
    clearByTicketId,
    isFinishedTicketStatus,
    isTargetRecipient,
    deleteItem,
    clearAll,
    openTicketAndDismiss,
    requestPushPermission: requestNativePermission,
    requestNativePermission,
    requestFCMToken,
    getFCMToken: () => currentFcmToken,
    checkNotificationPermission,
    updatePermissionUI,
    isStrictAdmin,
    isNotificationEligibleRole,
    showDeviceNotification,
    testDeviceNotification,
    testRoleNotification,
    openRoleTestModal,
    clearTestNotifications,
    testLineNotification,
    forceUpdateApp,
    publish,
    refreshTokenProfile,
    unregisterFCMProfile,
    getTargetRolesForTaskType,
    test: testDeviceNotification,
    renderList,
    updateBadge
  };
})();

window.NotificationHub = NotificationHub;

document.addEventListener('DOMContentLoaded', () => {
  NotificationHub.init();
});

