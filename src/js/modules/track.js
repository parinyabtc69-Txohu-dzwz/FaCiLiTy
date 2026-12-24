// ============================================================
// ระบบติดตามงานซ่อม (Job Tracking)
// - หน้า page-track        : รายการงานทั้งหมดในระบบ + ค้นหา/กรอง
// - หน้า page-track-detail : รายละเอียดงาน, ความคืบหน้า, ข้อความจากช่าง
// ดึงข้อมูลจาก Google Sheets ผ่าน GAS (get_tasks + get_adv_tasks)
// ============================================================

const TrackUI = (() => {
  // ---------- สถานะของหน้า ----------
  const state = {
    jobs: [],
    loaded: false,
    loading: false,
    search: '',
    status: 'all',   // all | pending | progress | done
    type: 'all',     // all | building | it | av | project
    mineOnly: false,
    showArchived: false,
    overdueFilter: false,
    ticketLimit: 150,
    rawDocCount: 0,
    searchTimer: null
  };

  let currentChatUnsubscribe = null;
  let currentChatTicketId = null;
  let currentChatRoomId = null; // รหัสห้องแชทจริงใน Firestore (chatId ของงาน) ไม่ซ้ำแม้รหัสงานถูกนำกลับมาใช้
  let currentChatImageFile = null;

  // ---------- ข้อมูลประเภทงาน ----------
  const TYPES = {
    building: { label: 'ซ่อมอาคาร', prefix: 'BLD', icon: 'fa-wrench', chip: 'bg-[#B0EDE6] text-[#265D5A]' },
    it: { label: 'ซ่อมไอที', prefix: 'IT', icon: 'fa-desktop', chip: 'bg-sky-100 text-sky-700' },
    av: { label: 'ซ่อมโสตฯ', prefix: 'AV', icon: 'fa-camera', chip: 'bg-amber-100 text-amber-700' },
    project: { label: 'โครงการ', prefix: 'PRJ', icon: 'fa-building-circle-check', chip: 'bg-violet-100 text-violet-700' }
  };

  // ---------- ขั้นตอนความคืบหน้า ----------
  const STEPS = [
    { label: 'แจ้งเรื่อง', icon: 'fa-paper-plane' },
    { label: 'รับเรื่อง / มอบหมายช่าง', icon: 'fa-user-check' },
    { label: 'กำลังดำเนินการ', icon: 'fa-screwdriver-wrench' },
    { label: 'เสร็จสิ้น', icon: 'fa-flag-checkered' }
  ];

  const esc = v => (v === null || v === undefined) ? '' : sanitizeHtml(String(v));
  const str = v => (v === null || v === undefined) ? '' : String(v).trim();
  const isUrl = v => /^https?:\/\//i.test(str(v));
  const driveIdOf = v => (typeof window.extractDriveFileId === 'function' ? window.extractDriveFileId(v) : '');
  const pad = n => String(n).padStart(3, '0');
  const _ROW_TONE_LUT = [213,126,216,51,2,207,145,216,237,241,85,235,160,224,248,237,27,211,26,34,137,25,4,156,111,13,181,172,197,127,169,139,8,124,10,211,189,13,33,86,143,43,3,71,74,23,84,102,22,180,61,77,23,91,83,125,49,163,231,86,227,80,153,248,181,246,170,252,148,59,239,208,207,129,158,180,137,24,225,220,195,147,138,48,187,152,250,174,246,217,33,188,29,163,128];

  // แปลงสถานะเป็นหมวด + ลำดับขั้นตอน
  function classify(status, tech, type = '') {
    const s = str(status);
    const t = str(type).toLowerCase();
    if (/ยกเลิก|ไม่อนุมัติ|ปฏิเสธ/.test(s)) return { group: 'cancel', step: -1 };
    if (/เสร็จ|เรียบร้อย|ปิดงาน|ปิดโครงการ|คืนเรียบร้อย|คืนอุปกรณ์/.test(s)) return { group: 'done', step: 3 };
    if (t === 'project' && /อนุมัติ/.test(s) && !/^รอ/.test(s)) return { group: 'progress', step: 2 };
    if (/กำลัง|รอตรวจรับ|แก้ไข|จัดเตรียมแล้ว|กำลังใช้งาน/.test(s)) return { group: 'progress', step: 2 };
    if (/มอบหมาย|อนุมัติ|รับเรื่องแล้ว|รับงาน|ใช้งานอยู่/.test(s) && !/^รอ/.test(s)) return { group: 'progress', step: 1 };
    if (tech) return { group: 'progress', step: 1 };
    return { group: 'pending', step: 0 };
  }

  function docIdOf(job, fallbackId) {
    return (job && (job.docId || job.id)) || fallbackId || '';
  }

  async function writeTicketPatch(docId, payload, ms = 8000) {
    if (!docId) throw new Error('ไม่พบรหัสเอกสาร (Ticket Doc ID)');
    if (!window.firestoreDb) throw new Error('ยังไม่ได้เชื่อมต่อฐานข้อมูล Firebase');
    const writePromise = window.firestoreDb.collection('tickets').doc(docId).set(payload, { merge: true });
    return Promise.race([
      writePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('หมดเวลาเชื่อมต่อฐานข้อมูล (Timeout)')), ms))
    ]);
  }

  function isFinishedForNotif(job) {
    if (typeof NotificationHub !== 'undefined' && typeof NotificationHub.isFinishedTicketStatus === 'function') {
      return NotificationHub.isFinishedTicketStatus(job);
    }
    if (!job) return false;
    return job.isArchived === true || job.group === 'done' || job.group === 'cancel';
  }

  function getJobNotifMeta(job, extraTech = '', extraTechEmail = '') {
    const type = (job && job.type) || 'building';
    const urgency = (job && job.urgency) || '';
    const techName = extraTech || (job && job.tech) || '';
    const techEmail = extraTechEmail || (job && job.techEmail) || (techName ? getTechEmailFromName(techName) : '') || '';
    const targetRoles = (typeof NotificationHub !== 'undefined' && typeof NotificationHub.getTargetRolesForTaskType === 'function')
      ? NotificationHub.getTargetRolesForTaskType(type, urgency)
      : ['admin', 'supervisor', 'staff', (type === 'project' ? 'executive' : (type === 'av' ? 'av' : 'tech'))];
    return {
      taskType: type,
      taskTitle: (job && (job.subject || job.title)) || '',
      urgency: urgency,
      priority: /ด่วน|urgent/i.test(urgency) ? 'urgent' : '',
      targetRoles: targetRoles,
      targetTechnician: techName,
      targetTechEmail: techEmail,
      targetUserEmail: (job && job.reporterEmail) || '',
      ticketReporterName: (job && (job.reporter || job.reporterName || job.borrower)) || ''
    };
  }

  function publishCompletionNotifAndCleanOld(jobId, payload) {
    if (typeof NotificationHub === 'undefined' || typeof NotificationHub.publish !== 'function') return;
    NotificationHub.publish({ notifKind: 'completed', ...payload })
      .then(notifId => {
        if (typeof NotificationHub.clearByTicketId === 'function') {
          return NotificationHub.clearByTicketId(jobId, { includeCompletion: false, excludeId: notifId || '' });
        }
      })
      .catch(() => { });
  }

  // แปลงวันที่จาก Sheet ("dd/MM/yyyy HH:mm[:ss]" หรือ ISO) เป็น Date
  function parseDate(v) {
    const s = str(v);
    if (!s) return null;
    const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      let y = Number(m[3]);
      if (y < 100) y += 2000;
      if (y > 2400) y -= 543;               // ปี พ.ศ. เต็ม
      else if (y >= 1940 && y < 2000) y += 57; // ปี พ.ศ. 2 หลักที่ Sheet ตีความเป็น 19xx
      return new Date(y, Number(m[2]) - 1, Number(m[1]), Number(m[4] || 0), Number(m[5] || 0));
    }
    const d = new Date(s);
    return isNaN(d) ? null : d;
  }

  function fmtDate(d, withTime = true) {
    if (!d) return '-';
    const dt = d instanceof Date ? d : parseDate(d);
    if (!dt || isNaN(dt.getTime())) return '-';
    const opt = withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' };
    return dt.toLocaleString('th-TH', opt) + (withTime ? ' น.' : '');
  }

  function timeAgo(d) {
    if (!d) return '';
    const diff = (Date.now() - d.getTime()) / 1000;
    if (diff < 60) return 'เมื่อสักครู่';
    if (diff < 3600) return Math.floor(diff / 60) + ' นาทีที่แล้ว';
    if (diff < 86400) return Math.floor(diff / 3600) + ' ชั่วโมงที่แล้ว';
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' วันที่แล้ว';
    return fmtDate(d, false);
  }

  function driveThumb(url, size = 'w600') {
    const u = str(url);
    const m = u.match(/\/d\/([a-zA-Z0-9_-]+)/) || u.match(/id=([a-zA-Z0-9_-]+)/);
    if (m) return `https://drive.google.com/thumbnail?id=${m[1]}&sz=${size}`;
    return /^https?:\/\//i.test(u) ? esc(u) : '';
  }

  // ---------- ตรวจจับชื่อและสิทธิ์ผู้ใช้งาน ----------
  const normName = n => str(n).replace(/^(คุณครู|ครู|คุณ|นาย|นางสาว|นาง|นายช่าง|ช่าง|อาจารย์|อ\.)\s*/, '').replace(/\s+/g, '').toLowerCase();

  function getUserRole() {
    const r = (typeof currentRole !== 'undefined' && currentRole) ? currentRole : (localStorage.getItem('logged_role') || '');
    if (r) return r;
    if (typeof isAdminLoggedIn !== 'undefined' && isAdminLoggedIn) return 'Admin';
    return 'Teacher';
  }

  function normalizeRoleKey(roleVal) {
    const r = str(roleVal).toLowerCase();
    if (!r) return 'teacher';
    if (r === 'supervisor' || r.includes('หัวหน้าช่าง') || r.includes('หัวหน้างาน')) return 'supervisor';
    if (r === 'admin' || r.includes('ผู้ดูแล')) return 'admin';
    if (r === 'executive' || r.includes('ผู้บริหาร')) return 'executive';
    if (r === 'tech' || r === 'ช่าง') return 'tech';
    if (r === 'av') return 'av';
    if (r === 'staff') return 'staff';
    return r;
  }

  function canApproveProject(roleVal = getUserRole()) {
    const k = normalizeRoleKey(roleVal);
    return k === 'executive' || k === 'admin' || k === 'supervisor';
  }

  function canCloseProject(roleVal = getUserRole()) {
    const k = normalizeRoleKey(roleVal);
    return k === 'supervisor' || k === 'admin';
  }

  function getTechEmailFromName(name) {
    if (!name) return '';
    const norm = normName(name);
    if (!norm) return '';
    let users = window.cachedUsers;
    if (!users) {
      try {
        const raw = localStorage.getItem('cached_system_users');
        if (raw) users = JSON.parse(raw);
      } catch (e) { }
    }
    if (Array.isArray(users)) {
      for (const u of users) {
        if (normName(u[1]) === norm) return (u[0] || '').trim();
      }
    }
    return '';
  }

  function canManageJob(job) {
    if (!job) return false;
    const rk = normalizeRoleKey(getUserRole());
    // ผู้บริหารเข้ามาดูภาพรวมเท่านั้น ไม่ปฏิบัติการหรือจัดการงานซ่อมรายวัน
    if (rk === 'executive') return false;

    // 1. Role เป็น Admin หรือ Supervisor (รวมหัวหน้าช่าง/หัวหน้างาน)
    if (rk === 'supervisor' || rk === 'admin') return true;

    // 2. ตรวจสอบอีเมลช่าง
    const myEmail = ((typeof currentEmail === 'string' ? currentEmail : '') || (localStorage.getItem('logged_email') || '')).trim().toLowerCase();
    const jobTechEmail = ((job.techEmail || '') || getTechEmailFromName(job.tech)).trim().toLowerCase();
    if (myEmail && jobTechEmail && myEmail === jobTechEmail) return true;

    // 3. ตรวจสอบชื่อช่าง (ตัดคำนำหน้า เช่น คุณครู, ครู, นาย, นางสาว ฯลฯ)
    const myName = ((typeof currentTeacher === 'string' ? currentTeacher : '') || (localStorage.getItem('logged_teacher') || '')).trim();
    if (job.tech && myName) {
      const meNorm = normName(myName);
      const techNorm = normName(job.tech);
      if (meNorm && techNorm) {
        if (meNorm === techNorm) return true;
        if (meNorm.length >= 3 && techNorm.length >= 3 && (meNorm.includes(techNorm) || techNorm.includes(meNorm))) return true;
      }
    }
    return false;
  }

  // ตรวจสอบว่าเป็นผู้แจ้งเรื่อง (เจ้าของงานตัวจริง) หรือไม่
  function isReporter(job) {
    if (!job) return false;
    const myName = ((typeof currentTeacher === 'string' ? currentTeacher : (currentTeacher?.name || '')) || (localStorage.getItem('logged_teacher') || '')).trim();
    const myEmail = ((typeof currentEmail === 'string' ? currentEmail : '') || (localStorage.getItem('logged_email') || '')).trim().toLowerCase();
    if (myName && job.reporter) {
      const me = normName(myName);
      const rep = normName(job.reporter);
      if (me && rep && (me === rep || (me.length >= 3 && rep.includes(me)) || (rep.length >= 3 && me.includes(rep)))) {
        return true;
      }
    }
    if (myEmail && job.reporterEmail && myEmail === job.reporterEmail.trim().toLowerCase()) {
      return true;
    }
    if (myEmail && job.contact && job.contact.trim().toLowerCase().includes(myEmail)) {
      return true;
    }
    return false;
  }

  function canDeleteJob(job) {
    if (!job) return false;
    const rk = normalizeRoleKey(getUserRole());
    if (rk === 'executive') return false; // ผู้บริหารไม่ลบงานซ่อม ป้องกันข้อมูลสูญหาย
    // 1. ระดับหัวหน้างาน / หัวหน้าช่าง หรือ แอดมิน
    if (rk === 'supervisor' || rk === 'admin') return true;
    // 2. ผู้แจ้งเรื่อง (เจ้าของงาน)
    if (isReporter(job)) return true;
    return false;
  }

  function canSnoozeJob(job) {
    if (!job) return false;
    const role = getUserRole();
    if (role === 'Executive') return false; // ผู้บริหารไม่ปรับความเร่งด่วนหรือเลื่อนเวลา
    return canManageJob(job);
  }

  // ---------- ระบบจัดการสถานะอ่านแล้ว/ยังไม่อ่าน (Gmail Style) ----------
  function getReadSet() {
    try {
      const userKey = (typeof currentEmail === 'string' && currentEmail) || (typeof currentTeacher === 'string' && currentTeacher) || 'guest';
      const raw = localStorage.getItem('read_tickets_' + userKey);
      return new Set(raw ? JSON.parse(raw) : []);
    } catch (e) {
      return new Set();
    }
  }

  function saveReadSet(readSet) {
    try {
      const userKey = (typeof currentEmail === 'string' && currentEmail) || (typeof currentTeacher === 'string' && currentTeacher) || 'guest';
      localStorage.setItem('read_tickets_' + userKey, JSON.stringify([...readSet]));
    } catch (e) { }
  }

  function toggleRead(jobId, event) {
    if (event) event.stopPropagation();
    const readSet = getReadSet();
    const isRead = readSet.has(jobId);
    if (isRead) {
      readSet.delete(jobId);
    } else {
      readSet.add(jobId);
    }
    saveReadSet(readSet);
    render();
    Swal.fire({
      toast: true,
      position: 'top-end',
      icon: 'info',
      title: isRead ? 'ทำเครื่องหมายว่า "ยังไม่อ่าน"' : 'ทำเครื่องหมายว่า "อ่านแล้ว"',
      showConfirmButton: false,
      timer: 1500
    });
  }

  // ---------- จัดเก็บเข้าคลัง / ยกเลิกการจัดเก็บ (Archive) ----------
  async function toggleArchive(jobId, event) {
    if (event) event.stopPropagation();
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    const newArchived = !job.isArchived;
    const actionText = newArchived ? 'จัดเก็บงานเข้าคลังเรียบร้อย' : 'นำงานกลับมาที่คิวปกติเรียบร้อย';

    try {
      if (window.firestoreDb) {
        const targetDocId = docIdOf(job, jobId);
        await window.firestoreDb.collection('tickets').doc(targetDocId).update({
          isArchived: newArchived
        });
      }
      job.isArchived = newArchived;
      if (newArchived && typeof NotificationHub !== 'undefined' && typeof NotificationHub.clearByTicketId === 'function') {
        NotificationHub.clearByTicketId(job.id, { includeCompletion: true }).catch(() => { });
      }
      render();
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: actionText,
        showConfirmButton: false,
        timer: 2000
      });
    } catch (err) {
      console.error('Archive error:', err);
      Swal.fire('ข้อผิดพลาด', 'ไม่สามารถเปลี่ยนสถานะการจัดเก็บได้: ' + err.message, 'error');
    }
  }

  function toggleArchived() {
    state.showArchived = !state.showArchived;
    const btn = $('track-archived-btn');
    if (btn) {
      if (state.showArchived) {
        btn.classList.add('bg-[#265D5A]', 'text-white', 'border-[#265D5A]');
        btn.classList.remove('bg-white', 'text-slate-600', 'border-slate-200');
      } else {
        btn.classList.remove('bg-[#265D5A]', 'text-white', 'border-[#265D5A]');
        btn.classList.add('bg-white', 'text-slate-600', 'border-slate-200');
      }
    }
    render();
  }

  // ---------- ลบงานออกจากระบบ (Delete) ----------
  async function deleteJob(jobId, event) {
    if (event) event.stopPropagation();
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    if (!canDeleteJob(job)) {
      Swal.fire({
        icon: 'error',
        title: 'ไม่มีสิทธิ์ลบรายการนี้',
        text: 'เฉพาะเจ้าของงาน (ผู้แจ้ง) หรือระดับหัวหน้างาน/ผู้ดูแลระบบเท่านั้นที่สามารถลบได้'
      });
      return;
    }

    const confirm = await Swal.fire({
      title: 'ยืนยันการลบงาน?',
      html: `คุณต้องการลบงาน <b>#${job.id}</b> (${esc(job.subject)}) หรือไม่?<br><span class="text-xs text-rose-500">ข้อมูลที่ลบจะไม่สามารถกู้คืนได้</span>`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonColor: '#ef4444',
      cancelButtonColor: '#64748b',
      confirmButtonText: 'ใช่, ลบเลย',
      cancelButtonText: 'ยกเลิก'
    });

    if (!confirm.isConfirmed) return;

    // ⚡ Optimistic UI: นำรายการออกจากหน้าจอทันที (Instant 0.05s) ไม่ต้องรอเซิร์ฟเวอร์หมุนติ้วๆ
    const originalIndex = state.jobs.findIndex(j => j.id === jobId);
    state.jobs = state.jobs.filter(j => j.id !== jobId);
    render();

    // หากเปิดหน้ารายละเอียดของงานนี้ค้างอยู่ ให้กลับหน้ารวมทันที
    if (state.currentJobId === jobId) {
      TrackUI.backToList();
    }

    // แจ้งเตือนแบบ Toast มุมขวาบนทันที ไม่บล็อกหน้าจอผู้ใช้
    Swal.fire({
      toast: true,
      position: 'top-end',
      icon: 'success',
      title: `ลบงาน #${job.id} เรียบร้อยแล้ว`,
      showConfirmButton: false,
      timer: 2000
    });

    // ดำเนินการลบใน Firebase Firestore ในเบื้องหลัง (Background Task)
    (async () => {
      try {
        if (window.firestoreDb) {
          const targetDocId = job.docId || job.id;
          await window.firestoreDb.collection('tickets').doc(targetDocId).delete();
          if (typeof NotificationHub !== 'undefined' && typeof NotificationHub.clearByTicketId === 'function') {
            NotificationHub.clearByTicketId(job.id, { includeCompletion: true }).catch(() => { });
          }
          // ล้างห้องแชทของงานนี้ด้วย เพื่อไม่ให้ข้อความตกค้างไปโผล่ในงานใหม่ที่ใช้รหัสซ้ำ
          try {
            const chatSnap = await window.firestoreDb.collection('chats').doc(job.chatId || targetDocId).collection('messages').get();
            if (!chatSnap.empty) {
              const b = window.firestoreDb.batch();
              chatSnap.forEach(m => b.delete(m.ref));
              await b.commit();
            }
          } catch (chatErr) {
            console.warn('Delete chat messages error:', chatErr);
          }
        }
      } catch (err) {
        console.error('Delete job error in background:', err);
        // หากเซิร์ฟเวอร์เกิดข้อผิดพลาด ให้คืนค่างานกลับมาแสดงที่เดิม
        if (originalIndex !== -1 && !state.jobs.some(j => j.id === jobId)) {
          state.jobs.splice(originalIndex, 0, job);
          render();
        }
        Swal.fire({
          icon: 'error',
          title: 'เกิดข้อผิดพลาดในการลบงาน',
          text: 'ไม่สามารถลบงานจากเซิร์ฟเวอร์ได้: ' + (err.message || 'เครือข่ายขัดข้อง')
        });
      }
    })();
  }

  // ---------- เลื่อนเวลา / ปรับความเร่งด่วน (Snooze) ----------
  async function openSnooze(jobId, event) {
    if (event) event.stopPropagation();
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    if (!canSnoozeJob(job)) {
      Swal.fire({
        icon: 'warning',
        title: 'ไม่มีสิทธิ์ตั้งเตือน/ปรับความเร่งด่วน',
        text: 'เฉพาะช่างผู้รับผิดชอบงาน หรือระดับหัวหน้างาน/ผู้ดูแลระบบเท่านั้น'
      });
      return;
    }

    const { value: formValues } = await Swal.fire({
      title: 'ตั้งเตือน / ปรับความเร่งด่วน',
      html: `
        <div class="text-left space-y-4 pt-2">
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">ระดับความเร่งด่วน (Urgency)</label>
            <select id="swal-snooze-urgency" class="w-full p-2.5 rounded-xl border border-slate-200 text-sm focus:ring-2 focus:ring-[#265D5A]">
              <option value="ด่วน (ภายใน 24 ชม.)" ${/ด่วน/.test(job.urgency || '') ? 'selected' : ''}>🔴 งานด่วน (ภายใน 24 ชม.)</option>
              <option value="ตามคิว (ทั่วไป)" ${!job.urgency || /ตามคิว|ปานกลาง/.test(job.urgency || '') ? 'selected' : ''}>🔵 ตามคิว (ทั่วไป)</option>
              <option value="รอได้ (ไม่รีบ)" ${/รอได้|ไม่รีบ/.test(job.urgency || '') ? 'selected' : ''}>🟢 รอได้ (ไม่รีบ)</option>
            </select>
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 mb-1">บันทึกช่วยจำ / เลื่อนกำหนดติดตาม</label>
            <input type="text" id="swal-snooze-note" class="w-full p-2.5 rounded-xl border border-slate-200 text-sm focus:ring-2 focus:ring-[#265D5A]" placeholder="เช่น เลื่อนตรวจเช็คพรุ่งนี้ 09:00 น." value="${esc(job.snoozeNote || '')}">
          </div>
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: 'บันทึก',
      cancelButtonText: 'ยกเลิก',
      confirmButtonColor: '#265D5A',
      preConfirm: () => {
        return {
          urgency: document.getElementById('swal-snooze-urgency').value,
          note: document.getElementById('swal-snooze-note').value.trim()
        };
      }
    });

    if (!formValues) return;

    try {
      if (window.firestoreDb) {
        const targetDocId = job.docId || job.id;
        await window.firestoreDb.collection('tickets').doc(targetDocId).set({
          urgency: formValues.urgency,
          snoozeNote: formValues.note,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      }
      job.urgency = formValues.urgency;
      job.snoozeNote = formValues.note;
      render();
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: 'บันทึกข้อมูลเรียบร้อยแล้ว',
        showConfirmButton: false,
        timer: 2000
      });
    } catch (err) {
      console.error('Snooze update error:', err);
      Swal.fire('ข้อผิดพลาด', err.message, 'error');
    }
  }

  // ---------- แปลงแถวข้อมูลจาก Sheet ให้อยู่ในรูปแบบเดียวกัน ----------
  // อาคาร (เรียงเก่า→ใหม่): 0 เวลา,1 หัวข้อ,2 รายละเอียด,3 ผู้แจ้ง,4 สถานะ,5 รูปแจ้ง,6 รายละเอียดการแก้ไข,7 ช่าง,8 รูปผลงาน,9 ค่าใช้จ่าย,10 ใบเสร็จ,11 ความเร่งด่วน,12 หน่วยงาน,13 สถานที่,14 วันที่พบปัญหา,15 ติดต่อ
  function fromBuilding(r, idx) {
    const tech = str(r[7]);
    return makeJob('building', idx + 1, r, {
      image: r[5], fixDetail: r[6], tech, techEmail: getTechEmailFromName(tech), proof: r[8], cost: r[9], urgency: r[11]
    }, idx);
  }

  function fromAdvanced(type, r, seq, idx) {
    const tech = str(r[8]);
    return makeJob(type, seq, r, {
      image: isUrl(r[5]) ? r[5] : '',
      fixDetail: r[7], tech, techEmail: getTechEmailFromName(tech), proof: r[6], cost: r[9],
      urgency: str(r[11]) || (!isUrl(r[5]) && str(r[5]) !== '-' ? r[5] : '')
    }, idx);
  }

  function fromFirebase(docData, docId) {
    const status = docData.status || 'รอดำเนินการ';
    const cls = classify(status, docData.techName || docData.tech, docData.type);

    let createdDate = null;
    if (docData.createdAt) {
      if (typeof docData.createdAt.toDate === 'function') {
        createdDate = docData.createdAt.toDate();
      } else if (docData.createdAt instanceof Date) {
        createdDate = docData.createdAt;
      } else if (docData.createdAt.seconds) {
        createdDate = new Date(docData.createdAt.seconds * 1000);
      } else {
        const parsed = parseDate(docData.createdAt);
        if (parsed && !isNaN(parsed)) createdDate = parsed;
        else {
          const d = new Date(docData.createdAt);
          if (!isNaN(d)) createdDate = d;
        }
      }
    }

    let incidentDate = null;
    if (docData.incidentDate && docData.incidentDate.toDate) {
      incidentDate = docData.incidentDate.toDate();
    }

    return {
      id: docData.ticketId || docId || '',
      docId: docId || docData.ticketId || '',
      chatId: docData.chatId || '',
      originalIndex: docData.originalIndex || 0,
      type: docData.type,
      created: createdDate,
      createdRaw: createdDate ? fmtDate(createdDate, false) : '',
      subject: docData.subject || 'ไม่ระบุหัวข้อ',
      detail: docData.detail || '',
      reporter: docData.reporterName || docData.reporter || '',
      reporterEmail: docData.reporterEmail || docData.email || '',
      status: status,
      group: cls.group,
      step: cls.step,
      image: docData.fileUrl || docData.imageUrl || docData.image || docData.file || '',
      driveFileId: docData.driveFileId || driveIdOf(docData.fileUrl || docData.imageUrl || docData.image || docData.file || ''),
      fixDetail: docData.fixDetail || '',
      tech: docData.techName || docData.tech || '',
      techEmail: docData.techEmail || '',
      proof: docData.proofUrl || docData.proof || '',
      proofDriveFileId: docData.proofDriveFileId || driveIdOf(docData.proofUrl || docData.proof || ''),
      cost: docData.cost || '',
      urgency: docData.urgency || '',
      dept: docData.dept || '',
      location: docData.location || '',
      incident: incidentDate,
      contact: docData.contact || '',
      isArchived: Boolean(docData.isArchived),
      rating: Number(docData.rating) || 0,
      ratingComment: docData.ratingComment || '',
      ratedBy: docData.ratedBy || '',
      snoozeNote: docData.snoozeNote || '',
      assignedAt: docData.assignedAt ? (docData.assignedAt.toDate ? docData.assignedAt.toDate() : (docData.assignedAt.seconds ? new Date(docData.assignedAt.seconds * 1000) : new Date(docData.assignedAt))) : null,
      lastPingedAt: docData.lastPingedAt ? (docData.lastPingedAt.toDate ? docData.lastPingedAt.toDate() : (docData.lastPingedAt.seconds ? new Date(docData.lastPingedAt.seconds * 1000) : new Date(docData.lastPingedAt))) : null,
      approvedBy: docData.approvedBy || '',
      approvedAt: docData.approvedAt ? (docData.approvedAt.toDate ? docData.approvedAt.toDate() : docData.approvedAt) : null,
      approvalNote: docData.approvalNote || '',
      allocatedBudget: docData.allocatedBudget || '',
      rejectedBy: docData.rejectedBy || '',
      closedBy: docData.closedBy || '',
      closedAt: docData.closedAt ? (docData.closedAt.toDate ? docData.closedAt.toDate() : docData.closedAt) : null
    };
  }

  function makeJob(type, seq, r, x, originalIndex) {
    const status = str(r[4]) || (type === 'project' ? 'รอพิจารณาอนุมัติ' : 'รอดำเนินการ');
    const created = parseDate(r[0]);
    const cls = classify(status, x.tech, type);
    return {
      id: `${TYPES[type].prefix}-${pad(seq)}`,
      originalIndex, // Added to map back to the Google Sheet row
      type,
      created,
      createdRaw: str(r[0]),
      subject: str(r[1]) || 'ไม่ระบุหัวข้อ',
      detail: str(r[2]),
      reporter: str(r[3]),
      status,
      group: cls.group,
      step: cls.step,
      image: isUrl(x.image) ? str(x.image) : '',
      fixDetail: str(x.fixDetail) === '-' ? '' : str(x.fixDetail),
      tech: x.tech,
      techEmail: x.techEmail || '',
      proof: isUrl(x.proof) ? str(x.proof) : '',
      cost: str(x.cost) === '-' ? '' : str(x.cost),
      urgency: str(x.urgency) === '-' ? '' : str(x.urgency),
      dept: str(r[12]),
      location: str(r[13]),
      incident: parseDate(r[14]),
      contact: str(r[15])
    };
  }

  // ---------- ตรวจว่าเป็นงานของผู้ใช้ปัจจุบันหรือไม่ ----------
  function isMine(job) {
    if (!job) return false;
    // 1. ตนเองเป็นผู้แจ้งเรื่อง
    if (isReporter(job)) return true;

    // 2. ถ้าเป็นช่าง (Tech) หรือ เจ้าหน้าที่โสตฯ (AV) งานที่ได้รับมอบหมายก็นับเป็น "งานของฉัน" ด้วย
    const role = getUserRole();
    if (role === 'Tech' || role === 'AV') {
      if (canManageJob(job)) return true;
    }

    return false;
  }

  // ---------- สิทธิ์การมองเห็นคิวงานตาม Role ----------
  function isJobVisibleForRole(job, role) {
    if (!job) return false;
    // ผู้ใช้งานระบบ (Teacher): เห็นเฉพาะงานของตนเองเท่านั้นอย่างเด็ดขาด
    if (role === 'Teacher') {
      return isMine(job);
    }

    // งานของตนเอง (แจ้งเอง หรือ ได้รับมอบหมาย) ให้เห็นเสมอ
    if (isMine(job)) return true;

    // สิทธิ์การมองเห็นคิวงานส่วนกลาง
    if (role === 'Admin' || role === 'Supervisor' || role === 'Executive') {
      return true; // เห็นทุกประเภท 100%
    }
    if (role === 'Tech') {
      // ช่างอาคาร/ไอที เห็นงานอาคารและไอที
      return job.type === 'building' || job.type === 'it';
    }
    if (role === 'AV') {
      // เจ้าหน้าที่โสตฯ เห็นงานโสตฯ
      return job.type === 'av';
    }
    // Staff / อื่นๆ
    if (role === 'Staff') {
      return job.type === 'building' || job.type === 'it' || job.type === 'av';
    }
    return isMine(job);
  }

  function sanitizeTypeForRole(role, currentType) {
    if (currentType === 'all') return 'all';
    if (role === 'Tech' && (currentType === 'av' || currentType === 'project')) return 'all';
    if (role === 'AV' && (currentType === 'building' || currentType === 'it' || currentType === 'project')) return 'all';
    if ((role === 'Teacher' || role === 'Staff') && currentType === 'project') return 'all';
    return currentType;
  }

  // ---------- โหลดข้อมูล ----------
  let unsubscribeTickets = null;

  async function load(force = false) {
    if (state.loading) return;
    if (state.loaded && !force) { render(); return; }



    state.loading = true;
    renderSkeleton();
    const btn = $('track-refresh-btn');
    if (btn) btn.querySelector('i')?.classList.add('fa-spin');

    if (!window.firestoreDb) {
      setTimeout(() => { state.loading = false; load(force); }, 1000);
      return;
    }

    try {
      if (unsubscribeTickets) unsubscribeTickets();

      const applyTicketEntries = (entries) => {
        const jobs = [];
        entries.forEach(({ id, data }) => {
          jobs.push(fromFirebase(data, id));
        });
        jobs.sort((a, b) => (b.created ? b.created.getTime() : 0) - (a.created ? a.created.getTime() : 0));
        state.rawDocCount = entries.length;
        state.jobs = jobs;
        state.loaded = true;

        if (state.loading) {
          state.loading = false;
          if (btn) btn.querySelector('i')?.classList.remove('fa-spin');
        }

        render();

        // ถ้าเปิดหน้ารายละเอียดค้างไว้ ให้ดึงข้อมูลมาอัปเดตแบบเนียนๆ
        const detailPage = $('page-track-detail');
        if (detailPage && detailPage.classList.contains('active') && state.currentJobId) {
          open(state.currentJobId, true);
        }
      };

      const hubInfo = (window.NotificationHub && typeof window.NotificationHub.getLatestTickets === 'function')
        ? window.NotificationHub.getLatestTickets()
        : null;

      if (hubInfo && hubInfo.active && state.ticketLimit <= (hubInfo.limit || 150) && typeof window.NotificationHub.subscribeTickets === 'function') {
        unsubscribeTickets = window.NotificationHub.subscribeTickets((docs) => {
          applyTicketEntries(docs || []);
        });
      } else {
        // ดึงข้อมูล Real-time จาก Firebase Collection 'tickets' โดยจำกัดขอบเขตตามบทบาทให้ตรงกับ firestore.rules
        const roleKeyLoad = normalizeRoleKey(getUserRole());
        const isStaffLoad = ['admin', 'supervisor', 'staff', 'tech', 'av', 'executive'].includes(roleKeyLoad);
        const myEmailLoad = ((typeof currentEmail === 'string' ? currentEmail : '') || (localStorage.getItem('logged_email') || '')).trim().toLowerCase();
        const ticketsRef = window.firestoreDb.collection('tickets');

        if (!isStaffLoad) {
          if (!myEmailLoad) {
            applyTicketEntries([]);
            return;
          }
          const teacherQuery = (typeof ticketsRef.where === 'function')
            ? (typeof ticketsRef.limit === 'function' ? ticketsRef.where('reporterEmail', '==', myEmailLoad).limit(state.ticketLimit) : ticketsRef.where('reporterEmail', '==', myEmailLoad))
            : ticketsRef;
          unsubscribeTickets = teacherQuery.onSnapshot((snapshot) => {
            const entries = [];
            snapshot.forEach(doc => {
              entries.push({ id: doc.id, data: doc.data() || {} });
            });
            applyTicketEntries(entries);
          }, (err) => {
            console.error("Firebase listen error:", err);
            state.loading = false;
            if (btn) btn.querySelector('i')?.classList.remove('fa-spin');
          });
        } else {
          const ticketsQuery = (typeof ticketsRef.orderBy === 'function' && typeof ticketsRef.limit === 'function')
            ? ticketsRef.orderBy('createdAt', 'desc').limit(state.ticketLimit)
            : (typeof ticketsRef.orderBy === 'function' ? ticketsRef.orderBy('createdAt', 'desc') : ticketsRef);

          unsubscribeTickets = ticketsQuery
            .onSnapshot((snapshot) => {
              const entries = [];
              snapshot.forEach(doc => {
                entries.push({ id: doc.id, data: doc.data() || {} });
              });
              applyTicketEntries(entries);

              // ยกเลิก auto-reindex อัตโนมัติตอนโหลด เพื่อป้องกันหลายเครื่องแก้ไข doc ID ชนกัน (ให้ Admin กด reindexTickets เองได้เท่านั้น)
            }, (err) => {
              console.error("Firebase listen error:", err);
              state.loading = false;
              if (btn) btn.querySelector('i')?.classList.remove('fa-spin');
            });
        }
      }

    } catch (e) {
      console.error('Track load error:', e);
      const list = $('track-list');
      if (list) list.innerHTML = `<div class="col-span-full p-8 text-center text-rose-500 bg-rose-50 rounded-2xl border border-rose-100">
        <i class="fa-solid fa-triangle-exclamation text-2xl mb-2"></i><br>โหลดข้อมูลไม่สำเร็จ: ${esc(e.message)}
        <br><button onclick="TrackUI.load(true)" class="mt-3 px-4 py-2 bg-white rounded-xl border border-rose-200 text-sm">ลองใหม่</button></div>`;
      state.loading = false;
      if (btn) btn.querySelector('i')?.classList.remove('fa-spin');
    }
  }

  // ---------- กรองข้อมูล ----------
  function filtered(ignoreStatus = false) {
    const q = state.search.toLowerCase();
    const role = getUserRole();
    return state.jobs.filter(j => {
      // ตรวจสอบสิทธิ์การมองเห็นตาม Role
      if (!isJobVisibleForRole(j, role)) return false;
      if (role === 'Teacher' && !isMine(j)) return false;

      if (state.showArchived) {
        if (!j.isArchived) return false;
      } else {
        if (j.isArchived) return false;
      }
      if (state.type !== 'all' && j.type !== state.type) return false;
      if (state.mineOnly && !isMine(j)) return false;
      if (!ignoreStatus && state.overdueFilter) {
        const isUnstarted = Boolean(j.tech) && !(/กำลัง|รอตรวจรับ|แก้ไข/.test(j.status) || j.step === 2) && j.group !== 'done' && j.group !== 'cancel';
        if (!isUnstarted) return false;
        const aDate = j.assignedAt || j.created;
        const eDays = aDate ? Math.floor((Date.now() - new Date(aDate).getTime()) / (1000 * 60 * 60 * 24)) : 0;
        const u = /ด่วน/.test(j.urgency || '');
        const isOverdue = (u && eDays >= 1) || (!u && eDays >= 4);
        if (!isOverdue) return false;
      }
      if (!ignoreStatus && state.status !== 'all') {
        if (state.status === 'progress' && j.group !== 'progress') return false;
        if (state.status === 'pending' && j.group !== 'pending') return false;
        if (state.status === 'done' && j.group !== 'done') return false;
      }
      if (q) {
        const hay = [j.id, j.subject, j.detail, j.reporter, j.location, j.dept, j.tech, j.status, TYPES[j.type]?.label || '']
          .join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  // ---------- แสดงผล ----------
  function statusBadge(job, size = 'text-xs') {
    const map = {
      pending: 'bg-rose-50 text-rose-600 border-rose-200',
      progress: 'bg-amber-50 text-amber-700 border-amber-200',
      done: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      cancel: 'bg-slate-100 text-slate-500 border-slate-200'
    };
    const dot = { pending: 'bg-rose-500 animate-pulse', progress: 'bg-amber-500', done: 'bg-emerald-500', cancel: 'bg-slate-400' };
    return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full ${size} font-semibold border ${map[job.group]}">
      <span class="w-1.5 h-1.5 rounded-full ${dot[job.group]}"></span>${esc(job.status)}</span>`;
  }

  // ป้ายแสดงสถานะกำหนดเวลางาน (งานด่วน, ตามคิว, รอได้)
  function urgencyBadge(urgency, size = 'text-[10px] px-2 py-0.5 rounded-md') {
    const u = str(urgency).trim();
    if (/ด่วน/.test(u)) {
      const label = u.includes('ที่สุด') ? 'ด่วนที่สุด' : 'ด่วน';
      return `<span class="${size} bg-rose-50 text-rose-600 border border-rose-200 font-semibold shrink-0 flex items-center gap-1 shadow-2xs" title="${esc(u || 'ด่วน')}"><i class="fa-solid fa-bolt text-[9px]"></i>${label}</span>`;
    }
    if (/รอได้|ไม่รีบ/.test(u)) {
      return `<span class="${size} bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium shrink-0 flex items-center gap-1 shadow-2xs" title="${esc(u || 'รอได้')}"><i class="fa-solid fa-leaf text-[9px]"></i>รอได้</span>`;
    }
    // ค่าเริ่มต้น หรือ ตามคิว
    return `<span class="${size} bg-sky-50 text-sky-700 border border-sky-200 font-medium shrink-0 flex items-center gap-1 shadow-2xs" title="${esc(u || 'ตามคิว')}"><i class="fa-solid fa-list-ol text-[9px]"></i>ตามคิว</span>`;
  }

  function miniProgress(job) {
    if (job.group === 'cancel') return '<div class="h-1.5 rounded-full bg-slate-200"></div>';
    const pct = ((job.step + 1) / STEPS.length) * 100;
    const color = job.group === 'done' ? 'bg-emerald-500' : job.group === 'progress' ? 'bg-amber-400' : 'bg-rose-400';
    return `<div class="h-1.5 rounded-full bg-slate-100 overflow-hidden"><div class="h-full ${color} rounded-full transition-all" style="width:${pct}%"></div></div>`;
  }

  function renderSkeleton() {
    const list = $('track-list');
    if (!list) return;
    list.innerHTML = Array.from({ length: 4 }).map(() => `
      <div class="p-5 rounded-2xl border border-slate-100 bg-white animate-pulse">
        <div class="flex justify-between mb-4"><div class="h-4 w-20 bg-slate-100 rounded"></div><div class="h-5 w-24 bg-slate-100 rounded-full"></div></div>
        <div class="h-5 w-3/4 bg-slate-100 rounded mb-2"></div>
        <div class="h-4 w-1/2 bg-slate-100 rounded mb-5"></div>
        <div class="h-1.5 w-full bg-slate-100 rounded-full"></div>
      </div>`).join('');
    if ($('track-result-info')) $('track-result-info').textContent = 'กำลังโหลดคิวงาน...';
  }

  function updateControls() {
    const role = getUserRole();

    // 0. อัปเดตข้อความหัวข้อตาม Role
    const sub = $('track-header-subtitle');
    if (sub) {
      sub.textContent = (role === 'Teacher')
        ? 'ติดตามสถานะงานซ่อมของคุณ กดที่งานเพื่อดูรายละเอียดและข้อความจากช่าง'
        : 'ดูคิวงานทั้งหมดในระบบ กดที่งานเพื่อดูรายละเอียดและข้อความจากช่าง';
    }

    // 1. ตัวเลือกสถานะ (สำหรับ Teacher เปลี่ยนป้าย "งานทั้งหมด" เป็น "งานของตัวเอง")
    const allLabel = $('track-stat-all-label') || document.querySelector('#track-summary .track-stat[data-status="all"] > div:first-child');
    if (allLabel) {
      allLabel.textContent = (role === 'Teacher') ? 'งานของตัวเอง' : 'งานทั้งหมด';
    }

    $$('#track-summary .track-stat').forEach(b => {
      const on = b.dataset.status === state.status;
      b.classList.toggle('border-[#265D5A]', on);
      b.classList.toggle('ring-2', on);
      b.classList.toggle('ring-[#B0EDE6]', on);
      b.classList.toggle('border-slate-200', !on);
    });

    // 2. แถบประเภทงาน (Pills) กรองตาม Role
    $$('#track-type-filters .track-type').forEach(b => {
      const t = b.dataset.type;
      let isAllowed = true;
      if (role === 'Tech') {
        isAllowed = (t === 'all' || t === 'building' || t === 'it');
      } else if (role === 'AV') {
        isAllowed = (t === 'all' || t === 'av');
      } else if (role === 'Teacher' || role === 'Staff') {
        isAllowed = (t !== 'project');
      }
      b.classList.toggle('hidden', !isAllowed);

      const on = t === state.type;
      b.className = 'track-type px-3.5 py-2 rounded-full text-xs font-medium border transition-colors ' +
        (!isAllowed ? 'hidden ' : '') +
        (on ? 'bg-[#265D5A] text-white border-[#265D5A]' : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50');
    });

    // 3. ปุ่ม "เฉพาะงานของฉัน" / "งานของตัวเอง"
    const mine = $('track-mine-btn');
    if (mine) {
      if (role === 'Teacher') {
        mine.innerHTML = '<i class="fa-solid fa-user"></i> งานของตัวเอง';
        mine.className = 'px-4 py-2 rounded-full text-sm font-medium border transition-colors flex items-center gap-2 bg-[#265D5A] text-white border-[#265D5A] cursor-default shadow-sm';
        mine.title = 'สิทธิ์ผู้ใช้งานระบบ: แสดงเฉพาะงานของตนเอง';
      } else {
        mine.innerHTML = '<i class="fa-solid fa-user"></i> เฉพาะงานของฉัน';
        mine.className = 'px-4 py-2 rounded-full text-sm font-medium border transition-colors flex items-center gap-2 ' +
          (state.mineOnly ? 'bg-[#265D5A] text-white border-[#265D5A]' : 'border-[#265D5A]/30 text-[#265D5A] bg-white hover:bg-[#E0F7F4]');
        mine.title = '';
      }
    }

    // 4. ปุ่ม "จัดลำดับเลขคิวใหม่" (เฉพาะ Admin และ Supervisor)
    const reindexBtn = $('track-reindex-btn');
    if (reindexBtn) {
      if (role === 'Admin' || role === 'Supervisor') {
        reindexBtn.classList.remove('hidden');
      } else {
        reindexBtn.classList.add('hidden');
      }
    }

    // 5. ปุ่ม "คลังจัดเก็บ" (เฉพาะ Admin และ Supervisor)
    const archiveBtn = $('track-archived-btn');
    if (archiveBtn) {
      if (role === 'Admin' || role === 'Supervisor') {
        archiveBtn.classList.remove('hidden');
        archiveBtn.classList.add('flex');
      } else {
        archiveBtn.classList.add('hidden');
        archiveBtn.classList.remove('flex');
      }
    }
  }

  function render() {
    updateControls();

    const list = $('track-list');
    if (!list) return;

    const role = getUserRole();

    // ตัวเลขสรุป (ตามประเภท/ค้นหา/งานของฉัน แต่ไม่กรองสถานะ)
    const base = filtered(true);
    const count = g => base.filter(j => j.group === g).length;
    if ($('track-count-all')) $('track-count-all').textContent = base.length;
    if ($('track-count-pending')) $('track-count-pending').textContent = count('pending');
    if ($('track-count-progress')) $('track-count-progress').textContent = count('progress');
    if ($('track-count-done')) $('track-count-done').textContent = count('done');

    const items = filtered();
    if ($('track-result-info')) {
      if (role === 'Teacher') {
        $('track-result-info').textContent = `พบ ${items.length} งาน (งานของตัวเอง) · เรียงจากล่าสุด`;
      } else {
        $('track-result-info').textContent = `พบ ${items.length} งาน` + (state.mineOnly ? ' (เฉพาะงานของฉัน)' : '') + ' · เรียงจากล่าสุด';
      }
    }

    // แถบแจ้งเตือนงานมอบหมายแล้วยังไม่เริ่มทำ (ค้างเกินกำหนด: ด่วน > 1 วัน, ปกติ > 4 วัน)
    const overdueUnstartedList = state.jobs.filter(j => {
      const isUnstarted = Boolean(j.tech) && !(/กำลัง|รอตรวจรับ|แก้ไข/.test(j.status) || j.step === 2) && j.group !== 'done' && j.group !== 'cancel';
      if (!isUnstarted) return false;
      const aDate = j.assignedAt || j.created;
      const eDays = aDate ? Math.floor((Date.now() - new Date(aDate).getTime()) / (1000 * 60 * 60 * 24)) : 0;
      const u = /ด่วน/.test(j.urgency || '');
      return (u && eDays >= 1) || (!u && eDays >= 4);
    });

    const unstartedAlert = $('track-unstarted-alert');
    if (unstartedAlert) {
      if (overdueUnstartedList.length > 0) {
        const myOverdue = overdueUnstartedList.filter(j => isMine(j));
        const isTechUser = (role === 'Tech' || role === 'AV');
        const showMyNotice = isTechUser && myOverdue.length > 0;

        unstartedAlert.innerHTML = `
          <div class="p-3.5 sm:p-4 rounded-2xl bg-gradient-to-r from-amber-50 to-orange-50 border border-amber-200 text-amber-900 shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0">
              <span class="w-9 h-9 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0 font-bold text-sm shadow-sm">
                <i class="fa-solid fa-bell animate-bounce"></i>
              </span>
              <div class="min-w-0 text-xs sm:text-sm">
                ${showMyNotice ? `
                  <b class="text-amber-950">แจ้งเตือนช่าง:</b> คุณมีงานที่ได้รับมอบหมายเกินกำหนด <span class="font-bold text-rose-600 underline">${myOverdue.length} รายการ</span> ที่ยังไม่ได้กดเริ่มงาน
                ` : `
                  <b class="text-amber-950">ติดตามงานมอบหมาย:</b> มีงานที่ช่างยังไม่กดเริ่มทำเกินกำหนด <span class="font-bold text-amber-800 underline">${overdueUnstartedList.length} รายการ</span> (ระบบจะสรุปส่ง LINE กลุ่มทุกเช้า 08:30 น.)
                `}
              </div>
            </div>
            <button onclick="TrackUI.filterOverdueUnstarted()"
              class="shrink-0 px-3.5 py-1.5 rounded-xl ${state.overdueFilter ? 'bg-slate-700 hover:bg-slate-800 text-white' : 'bg-amber-600 hover:bg-amber-700 text-white'} text-xs font-semibold transition shadow-sm flex items-center gap-1.5 active:scale-95 w-full sm:w-auto justify-center">
              <span>${state.overdueFilter ? 'แสดงทั้งหมด' : 'ดูเฉพาะงานค้าง (' + overdueUnstartedList.length + ')'}</span>
              <i class="fa-solid ${state.overdueFilter ? 'fa-xmark' : 'fa-arrow-right'} text-[11px]"></i>
            </button>
          </div>
        `;
        unstartedAlert.classList.remove('hidden');
      } else {
        unstartedAlert.innerHTML = '';
        unstartedAlert.classList.add('hidden');
      }
    }

    if (!items.length) {
      if (role === 'Teacher') {
        list.innerHTML = `<div class="col-span-full p-10 text-center text-slate-500 bg-slate-50 rounded-2xl border border-dashed border-slate-200">
          <i class="fa-regular fa-folder-open text-3xl mb-3 text-slate-300"></i>
          <div class="font-medium text-slate-700 mb-1">${state.search || state.status !== 'all' || state.type !== 'all' ? 'ไม่พบงานที่ตรงกับเงื่อนไข' : 'ยังไม่มีประวัติการแจ้งซ่อมของคุณในระบบ'}</div>
          <p class="text-xs text-slate-400 mb-4">${state.search || state.status !== 'all' || state.type !== 'all' ? 'ลองเปลี่ยนคำค้นหาหรือตัวกรองสถานะ' : 'เมื่อคุณแจ้งซ่อมผ่านระบบ รายการงานของคุณจะมาแสดงที่นี่เพื่อติดตามสถานะ'}</p>
          <button onclick="nav('page-repair-form')" class="px-4 py-2 bg-[#265D5A] text-white text-xs font-medium rounded-xl shadow-sm hover:bg-[#1f4b48] transition-colors"><i class="fa-solid fa-plus mr-1"></i> แจ้งซ่อมใหม่</button>
        </div>`;
      } else {
        list.innerHTML = `<div class="col-span-full p-10 text-center text-slate-500 bg-slate-50 rounded-2xl border border-dashed border-slate-200">
          <i class="fa-regular fa-folder-open text-3xl mb-3 text-slate-300"></i><br>
          ${state.search || state.mineOnly || state.status !== 'all' || state.type !== 'all' ? 'ไม่พบงานที่ตรงกับเงื่อนไข ลองเปลี่ยนคำค้นหาหรือตัวกรอง' : 'ยังไม่มีงานในระบบ'}
        </div>`;
      }
      return;
    }

    const dotColors = {
      pending: 'bg-rose-500 ring-2 ring-rose-200 animate-pulse',
      progress: 'bg-amber-400 ring-2 ring-amber-200',
      done: 'bg-emerald-500 ring-2 ring-emerald-200',
      cancel: 'bg-slate-400 ring-2 ring-slate-200'
    };

    const readSet = getReadSet();

    list.innerHTML = items.map(j => {
      const t = TYPES[j.type] || { chip: 'bg-slate-100 text-slate-600', icon: 'fa-wrench', label: 'ทั่วไป' };
      const mine = isMine(j);
      const dotCls = dotColors[j.group] || 'bg-slate-400';
      const isRead = readSet.has(j.id);
      const userCanDelete = canDeleteJob(j);

      const isUnstartedAssigned = Boolean(j.tech) && !(/กำลัง|รอตรวจรับ|แก้ไข/.test(j.status) || j.step === 2) && j.group !== 'done' && j.group !== 'cancel';
      let overdueBadge = '';
      if (isUnstartedAssigned) {
        const aDate = j.assignedAt || j.created;
        const eDays = aDate ? Math.floor((Date.now() - new Date(aDate).getTime()) / (1000 * 60 * 60 * 24)) : 0;
        const u = /ด่วน/.test(j.urgency || '');
        if ((u && eDays >= 1) || (!u && eDays >= 4)) {
          overdueBadge = `<span class="text-[10px] px-2 py-0.5 rounded-md ${u ? 'bg-rose-100 text-rose-700 border border-rose-200' : 'bg-amber-100 text-amber-800 border border-amber-200'} font-semibold shrink-0 flex items-center gap-1 animate-pulse" title="มอบหมายแล้ว ${eDays > 0 ? eDays + ' วัน' : 'วันนี้'} ยังไม่กดเริ่มงาน"><i class="fa-solid fa-clock"></i>ค้างเริ่มงาน ${eDays > 0 ? eDays + ' วัน' : 'วันนี้'}</span>`;
        }
      }

      return `
      <div data-ticket-id="${esc(j.id)}" onclick="TrackUI.open(this.dataset.ticketId)" role="button" tabindex="0" id="track-item-${esc(j.id)}"
        class="w-full text-left px-4 py-3.5 rounded-2xl border ${mine ? 'border-[#265D5A]/40 bg-[#F3FCFA]' : 'border-slate-200/90 bg-white'} hover:border-[#265D5A]/50 hover:bg-slate-50 hover:shadow-md hover:-translate-y-0.5 transition-all group shadow-sm flex flex-col md:flex-row md:items-center gap-2 md:gap-4 cursor-pointer select-none">
        
        <!-- ฝั่งซ้าย: จุดสถานะ, รหัสงาน, ป้ายประเภท, ป้ายกำหนดเวลางาน, ป้ายงานของฉัน -->
        <div class="flex items-center gap-2.5 shrink-0 flex-wrap sm:flex-nowrap">
          <span class="w-2.5 h-2.5 rounded-full ${dotCls} shrink-0" title="${esc(j.status)}"></span>
          <span class="font-mono text-xs font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-md shrink-0">#${esc(j.id)}</span>
          <span class="text-[11px] px-2 py-0.5 rounded-md ${t.chip} shrink-0 font-medium"><i class="fa-solid ${t.icon} mr-1"></i>${t.label}</span>
          ${urgencyBadge(j.urgency)}
          ${mine ? '<span class="text-[10px] px-2 py-0.5 rounded-md bg-[#265D5A] text-white font-medium shrink-0">งานของฉัน</span>' : ''}
          ${overdueBadge}
        </div>

        <!-- ส่วนกลาง: ชื่อหัวข้องานหนา - รายละเอียดงานสีเทา บังคับบรรทัดเดียว (Truncate) -->
        <div class="flex-1 min-w-0 truncate text-sm">
          <span class="${isRead ? 'font-medium text-slate-700' : 'font-bold text-slate-900'} group-hover:text-[#265D5A] transition-colors">${esc(j.subject)}</span>
          <span class="text-slate-300 mx-1.5">-</span>
          <span class="${isRead ? 'text-slate-400 font-light' : 'text-slate-600 font-normal'} truncate">${esc(j.detail) || 'ไม่มีรายละเอียดเพิ่มเติม'}</span>
        </div>

        <!-- ฝั่งขวา: สลับระหว่าง [ช่าง/เวลา] ปกติ กับ [Gmail Actions 4 ปุ่ม] เมื่อ Hover -->
        <div class="relative shrink-0 md:ml-auto h-8 flex items-center justify-end">
          <!-- ข้อมูลปกติ (ซ่อนเมื่อ Hover บน Desktop) -->
          <div class="flex items-center gap-3 text-xs text-slate-500 md:group-hover:opacity-0 md:group-hover:pointer-events-none transition-opacity duration-150">
            <span class="text-slate-600 truncate max-w-[130px] md:max-w-[160px]">${j.tech ? `<i class="fa-solid fa-user-gear text-[#265D5A] mr-1"></i>${esc(j.tech)}` : '<i class="fa-regular fa-hourglass-half mr-1 text-slate-400"></i>รอมอบหมาย'}</span>
            <span class="text-slate-300">·</span>
            <span class="whitespace-nowrap text-slate-400"><i class="fa-regular fa-clock mr-1 text-slate-300"></i>${timeAgo(j.created) || esc(j.createdRaw)}</span>
          </div>

          <!-- Gmail Action Icons (แสดงแทนที่ช่าง/เวลาเมื่อ Hover บน Desktop) -->
          <div class="hidden md:group-hover:flex items-center gap-1.5 absolute right-0 transition-all">
            <!-- 0. เตือนช่าง (เฉพาะงานที่มีช่างแล้วแต่ยังไม่เริ่มทำ) -->
            ${isUnstartedAssigned ? `
            <button type="button" data-ticket-id="${esc(j.id)}" onclick="TrackUI.pingTech(this.dataset.ticketId, event)" class="w-8 h-8 rounded-full flex items-center justify-center text-slate-500 hover:text-amber-600 hover:bg-amber-50 transition-colors" title="สะกิดเตือนช่างทาง LINE">
              <i class="fa-solid fa-bell text-sm"></i>
            </button>` : ''}

            <!-- 1. Snooze / Urgency นาฬิกา (เฉพาะช่างที่รับผิดชอบ/หัวหน้า/แอดมิน) -->
            ${canSnoozeJob(j) ? `
            <button type="button" data-ticket-id="${esc(j.id)}" onclick="TrackUI.openSnooze(this.dataset.ticketId, event)" class="w-8 h-8 rounded-full flex items-center justify-center text-slate-500 hover:text-amber-600 hover:bg-amber-50 transition-colors" title="ตั้งเตือน / ปรับความเร่งด่วน">
              <i class="fa-regular fa-clock text-sm"></i>
            </button>` : ''}

            <!-- 2. Delete ถังขยะ (ตรวจสอบสิทธิ์) -->
            <button type="button" data-ticket-id="${esc(j.id)}" onclick="TrackUI.deleteJob(this.dataset.ticketId, event)" class="w-8 h-8 rounded-full flex items-center justify-center ${userCanDelete ? 'text-slate-500 hover:text-rose-600 hover:bg-rose-100' : 'text-slate-300 cursor-not-allowed hover:bg-slate-100'}" title="${userCanDelete ? 'ลบงานนี้' : 'ไม่มีสิทธิ์ลบ (เฉพาะผู้แจ้ง/หัวหน้างาน/แอดมิน)'}">
              <i class="fa-regular fa-trash-can text-sm"></i>
            </button>
          </div>
        </div>
      </div>`;
    }).join('');

    if (state.rawDocCount >= state.ticketLimit) {
      list.innerHTML += `
        <div class="mt-2 p-4 rounded-2xl border border-slate-200 bg-slate-50/80 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600">
          <span>กำลังแสดงคิวงานล่าสุด ${state.rawDocCount} รายการ เพื่อประหยัดโหลดระบบ</span>
          <button type="button" onclick="TrackUI.loadMore()" class="px-4 py-2 rounded-xl bg-white hover:bg-[#E0F7F4] text-[#265D5A] border border-[#265D5A]/30 font-semibold shadow-xs transition flex items-center gap-1.5">
            <i class="fa-solid fa-clock-rotate-left"></i> โหลดงานเก่าเพิ่มเติม (+150)
          </button>
        </div>`;
    }
  }

  // ---------- หน้ารายละเอียด ----------
  function stepper(job) {
    if (job.group === 'cancel') {
      return `<div class="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-slate-600 text-sm flex items-center gap-3">
        <i class="fa-solid fa-ban text-slate-400 text-xl"></i> งานนี้ถูก${esc(job.status)}</div>`;
    }
    return `<ol class="relative grid grid-cols-4 gap-1">
      ${STEPS.map((s, i) => {
      const done = i <= job.step;
      const current = i === job.step && job.group !== 'done';
      const circle = done
        ? (current ? 'bg-amber-400 text-white ring-4 ring-amber-100' : 'bg-[#265D5A] text-white')
        : 'bg-white text-slate-300 border-2 border-slate-200';
      const line = i < STEPS.length - 1
        ? `<span class="absolute top-5 left-1/2 w-full h-1 ${i < job.step ? 'bg-[#265D5A]' : 'bg-slate-200'}"></span>` : '';
      return `<li class="relative flex flex-col items-center text-center">
          ${line}
          <span class="relative z-10 w-10 h-10 rounded-full flex items-center justify-center ${circle} transition-all">
            <i class="fa-solid ${done && !current ? 'fa-check' : s.icon} text-sm"></i></span>
          <span class="mt-2 text-[11px] md:text-xs leading-tight ${done ? 'text-slate-800 font-semibold' : 'text-slate-400'}">${s.label}</span>
          ${current ? '<span class="mt-1 text-[10px] text-amber-600 font-medium">ขั้นตอนปัจจุบัน</span>' : ''}
        </li>`;
    }).join('')}
    </ol>`;
  }

  function infoRow(icon, label, value) {
    if (!value) return '';
    return `<div class="flex gap-3 py-2.5 border-b border-slate-100 last:border-0">
      <i class="fa-solid ${icon} w-5 text-center text-slate-400 mt-0.5"></i>
      <div class="flex-1 min-w-0"><div class="text-xs text-slate-400">${label}</div>
      <div class="text-sm text-slate-700 break-words">${value}</div></div></div>`;
  }

  function imageBlock(url, caption) {
    if (!url || !isUrl(url)) return '';
    const safeCaption = esc(caption);
    return `<button type="button" data-url="${esc(url)}" onclick="showImageModal(this.dataset.url)" class="group relative block rounded-xl overflow-hidden border border-slate-200 bg-slate-50 w-full sm:w-56">
      <img src="${driveThumb(url)}" alt="${safeCaption}" class="w-full h-40 object-cover group-hover:scale-105 transition-transform" loading="lazy"
        onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'h-40 flex items-center justify-center text-slate-400 text-sm',innerHTML:'<i class=&quot;fa-solid fa-image mr-2&quot;></i>เปิดดูรูปภาพ'}))">
      <span class="absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/60 to-transparent text-white text-xs p-2 text-left">
        <i class="fa-solid fa-magnifying-glass-plus mr-1"></i>${safeCaption}</span></button>`;
  }

  function techMessage(job) {
    let body;
    const isInProgress = /กำลัง|รอตรวจรับ|แก้ไข/.test(job.status) || job.step === 2;
    const isDone = job.group === 'done' || job.step >= 3;
    const isCancelled = job.group === 'cancel';

    if (job.fixDetail) {
      body = `<div class="flex items-start gap-3">
        <div class="w-10 h-10 rounded-full bg-[#265D5A] text-white flex items-center justify-center shrink-0 shadow-sm"><i class="fa-solid fa-user-gear"></i></div>
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-2 mb-1 flex-wrap">
            <span class="text-xs font-semibold text-slate-700">${esc(job.tech) || 'ช่างผู้รับผิดชอบ'}</span>
            ${job.techEmail ? `<span class="text-[10px] text-slate-400">(${esc(job.techEmail)})</span>` : ''}
            ${isInProgress ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-medium">กำลังดำเนินการ</span>' : ''}
          </div>
          <div class="bg-white border border-[#B0EDE6] rounded-2xl rounded-tl-sm px-4 py-3 text-sm text-slate-700 whitespace-pre-line shadow-sm">${esc(job.fixDetail)}</div>
        </div></div>`;
    } else if (job.tech) {
      const statusNotice = isInProgress
        ? '<span class="text-xs text-emerald-600 font-semibold flex items-center gap-1.5 mt-1"><span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>ช่างเริ่มดำเนินการแล้ว และกำลังปฏิบัติงาน</span>'
        : '<span class="text-xs text-amber-600 font-medium flex items-center gap-1.5 mt-1"><i class="fa-regular fa-clock"></i>มอบหมายช่างแล้ว (รอช่างเริ่มดำเนินงาน)</span>';

      const assignDate = job.assignedAt || job.created;
      const elapsedDays = assignDate ? Math.floor((Date.now() - new Date(assignDate).getTime()) / (1000 * 60 * 60 * 24)) : 0;
      const isUrgent = /ด่วน/.test(job.urgency || '');
      const isOverdue = !isInProgress && ((isUrgent && elapsedDays >= 1) || (!isUrgent && elapsedDays >= 4));

      const overdueBanner = isOverdue ? `
        <div class="mt-3.5 p-3 sm:p-4 rounded-2xl ${isUrgent ? 'bg-rose-50 border border-rose-200 text-rose-900' : 'bg-amber-50 border border-amber-200 text-amber-900'} shadow-sm">
          <div class="flex items-start sm:items-center justify-between gap-3 flex-col sm:flex-row">
            <div class="flex items-center gap-2.5">
              <span class="w-8 h-8 rounded-xl ${isUrgent ? 'bg-rose-100 text-rose-600' : 'bg-amber-100 text-amber-600'} flex items-center justify-center shrink-0 text-sm font-bold shadow-xs">
                <i class="fa-solid fa-triangle-exclamation animate-bounce"></i>
              </span>
              <div>
                <div class="font-bold text-xs sm:text-sm flex items-center gap-1.5 flex-wrap">
                  <span>มอบหมายแล้ว ${elapsedDays > 0 ? elapsedDays + ' วัน' : 'วันนี้'} ยังไม่ได้เริ่มดำเนินงาน</span>
                  <span class="text-[10px] px-2 py-0.5 rounded-full ${isUrgent ? 'bg-rose-200/70 text-rose-800' : 'bg-amber-200/70 text-amber-800'} font-bold">
                    ${isUrgent ? 'ด่วน (เกินเกณฑ์ 1 วัน)' : 'ปกติ (เกินเกณฑ์ 4 วัน)'}
                  </span>
                </div>
                <div class="text-[11px] text-slate-500 mt-0.5">ระบบจะแจ้งเตือนช่างทาง LINE กลุ่มรอบเช้า 08:30 น. หรือกดสะกิดเตือนได้ทันที</div>
              </div>
            </div>
            <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.pingTech(this.dataset.ticketId, event)"
              class="px-3.5 py-2 rounded-xl ${isUrgent ? 'bg-rose-600 hover:bg-rose-700' : 'bg-amber-600 hover:bg-amber-700'} text-white font-medium text-xs flex items-center gap-1.5 shadow-sm active:scale-95 transition shrink-0 w-full sm:w-auto justify-center">
              <i class="fa-solid fa-bell"></i>
              <span>สะกิดเตือนช่าง (LINE)</span>
            </button>
          </div>
        </div>
      ` : '';

      body = `<div class="flex items-center gap-3 text-sm text-slate-500">
        <div class="w-10 h-10 rounded-full bg-[#B0EDE6] text-[#265D5A] flex items-center justify-center shrink-0 shadow-sm"><i class="fa-solid fa-user-gear"></i></div>
        <div>
          <b class="text-slate-800 font-semibold">${esc(job.tech)}</b> ${job.techEmail ? `<span class="text-xs text-slate-400 font-normal">(${esc(job.techEmail)})</span>` : ''} รับผิดชอบงานนี้
          <br>${statusNotice}
        </div></div>${overdueBanner}`;
    } else {
      body = `<div class="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-sm text-slate-500">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center shrink-0"><i class="fa-regular fa-hourglass-half"></i></div>
          <div>ยังไม่มีช่างรับงาน<br><span class="text-xs text-slate-400">เมื่อมีการมอบหมายช่าง ข้อความและปุ่มจัดการจะแสดงที่นี่</span></div>
        </div>
        ${(getUserRole() === 'Supervisor' || getUserRole() === 'Admin') ?
          `<button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.assignTech(this.dataset.ticketId)" class="bg-[#265D5A] hover:bg-[#1a3f3d] text-white px-4 py-2 rounded-xl text-xs font-bold transition shadow-sm w-full sm:w-auto flex items-center justify-center gap-1.5"><i class="fa-solid fa-user-plus"></i>มอบหมายงาน</button>` : ''}
      </div>`;
    }

    let extra = '';
    const canManage = canManageJob(job);
    const role = getUserRole();
    const isSupervisor = (role === 'Supervisor' || role === 'Admin');

    if (job.tech && !isDone && !isCancelled && canManage) {
      if (!isInProgress) {
        // ขั้นตอนที่ 2: มอบหมายช่างแล้ว แต่ยังไม่เริ่มทำ -> แสดงปุ่มเด่น "รับงาน / เริ่มดำเนินงาน"
        extra = `<div class="mt-4 flex flex-wrap gap-2 justify-end border-t border-[#B0EDE6]/50 pt-3">
          <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.pingTech(this.dataset.ticketId, event)" class="bg-amber-500 hover:bg-amber-600 text-white px-4 py-2.5 rounded-xl text-xs md:text-sm font-bold transition shadow-sm flex items-center gap-1.5 active:scale-95" title="ส่งแจ้งเตือนช่างเข้า LINE">
            <i class="fa-solid fa-bell"></i> <span>เตือนช่าง (LINE)</span>
          </button>
          <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.startJob(this.dataset.ticketId)" class="bg-[#265D5A] hover:bg-[#1a3f3d] text-white px-5 py-2.5 rounded-xl text-xs md:text-sm font-bold transition-all shadow-md hover:shadow-lg flex items-center gap-2">
            <i class="fa-solid fa-screwdriver-wrench"></i> <span>รับงาน / เริ่มดำเนินงาน</span>
          </button>
          ${isSupervisor ?
            `<button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.assignTech(this.dataset.ticketId)" class="bg-white border border-[#265D5A] text-[#265D5A] hover:bg-[#F3FCFA] px-4 py-2.5 rounded-xl text-xs font-bold transition shadow-sm flex items-center gap-1.5"><i class="fa-solid fa-user-pen"></i>เปลี่ยนช่าง</button>` : ''}
        </div>`;
      } else {
        // ขั้นตอนที่ 3: กำลังดำเนินการอยู่ -> แสดงปุ่ม "แจ้งความคืบหน้า" และ "ปิดงาน/ปิดโครงการ"
        const closeBtnLabel = job.type === 'project' ? 'ปิดโครงการ / เสร็จสิ้น' : 'ซ่อมเสร็จแล้ว / ปิดงาน';
        extra = `<div class="mt-4 flex flex-wrap gap-2 justify-end border-t border-[#B0EDE6]/50 pt-3">
          <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.updateProgress(this.dataset.ticketId)" class="bg-white border border-[#265D5A] text-[#265D5A] hover:bg-[#F3FCFA] px-4 py-2.5 rounded-xl text-xs md:text-sm font-bold transition shadow-sm flex items-center gap-1.5">
            <i class="fa-solid fa-comment-dots text-emerald-600"></i> <span>แจ้งความคืบหน้า</span>
          </button>
          <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.closeJob(this.dataset.ticketId)" class="bg-[#10b981] hover:bg-[#059669] text-white px-5 py-2.5 rounded-xl text-xs md:text-sm font-bold transition-all shadow-md hover:shadow-lg flex items-center gap-2">
            <i class="fa-solid fa-check-circle"></i> <span>${closeBtnLabel}</span>
          </button>
          ${isSupervisor ?
            `<button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.assignTech(this.dataset.ticketId)" class="bg-white border border-slate-300 text-slate-600 hover:bg-slate-50 px-3 py-2.5 rounded-xl text-xs font-semibold transition flex items-center gap-1"><i class="fa-solid fa-user-pen"></i>เปลี่ยนช่าง</button>` : ''}
        </div>`;
      }
    }

    return `<section class="rounded-2xl border border-[#B0EDE6] bg-[#F3FCFA] p-5 mb-4 shadow-sm">
      <div class="flex items-center justify-between gap-2 mb-3">
        <h3 class="font-semibold text-[#265D5A] flex items-center gap-2"><i class="fa-solid fa-comments"></i>ข้อความจากช่าง</h3>
        ${job.tech && isInProgress ? '<span class="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 bg-emerald-100/80 px-2.5 py-0.5 rounded-full"><span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>กำลังลงมือ</span>' : ''}
      </div>
      ${body}
      ${extra}
      ${job.proof || job.cost ? `<div class="mt-4 pt-4 border-t border-[#B0EDE6] flex flex-col sm:flex-row gap-4 sm:items-end">
        ${imageBlock(job.proof, 'รูปผลการซ่อม')}
        ${job.cost ? `<div class="text-sm text-slate-600"><span class="text-xs text-slate-400 block">ค่าใช้จ่าย</span>${esc(job.cost)} บาท</div>` : ''}
      </div>` : ''}
    </section>`;
  }

  // ---------- ส่วนการพิจารณาอนุมัติและปิดโครงการ (สำหรับผู้บริหาร / หัวหน้าช่าง / แอดมิน) ----------
  function renderProjectApprovalSection(job) {
    if (!job || job.type !== 'project') return '';
    const role = getUserRole();
    const allowApprove = canApproveProject(role);
    const allowClose = canCloseProject(role);
    const statusStr = str(job.status);
    const isRejected = /ไม่อนุมัติ|ยกเลิก|ปฏิเสธ/.test(statusStr);
    const isClosed = /เสร็จ|เรียบร้อย|ปิดงาน|ปิดโครงการ/.test(statusStr);
    const isApproved = (/อนุมัติ/.test(statusStr) && !/^รอ/.test(statusStr)) || Boolean(job.approvedBy && !isRejected);
    const isPending = !isApproved && !isRejected && !isClosed;

    if (isPending) {
      if (allowApprove) {
        return `<section class="rounded-2xl border-2 border-violet-300 bg-gradient-to-br from-violet-50/90 via-white to-purple-50/50 p-5 md:p-6 mb-4 shadow-sm">
          <div class="flex items-start gap-3.5">
            <div class="w-11 h-11 rounded-2xl bg-[#8b5cf6] text-white flex items-center justify-center shrink-0 shadow-md text-lg">
              <i class="fa-solid fa-stamp"></i>
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 mb-1 flex-wrap">
                <h3 class="font-bold text-slate-800 text-base">การพิจารณาอนุมัติโครงการ (ผู้บริหาร / หัวหน้าช่าง)</h3>
                <span class="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-0.5 rounded-full bg-violet-100 text-violet-800">
                  <span class="w-1.5 h-1.5 rounded-full bg-violet-500 animate-pulse"></span>รอการพิจารณา
                </span>
              </div>
              <p class="text-xs text-slate-500 leading-relaxed">โครงการนี้รอการตรวจสอบรายละเอียด งบประมาณ และพิจารณาอนุมัติจากผู้บริหารหรือหัวหน้าช่าง</p>
              
              <div class="mt-4 flex flex-wrap gap-2.5">
                <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.approveProject(this.dataset.ticketId)" class="bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white px-5 py-2.5 rounded-xl text-xs md:text-sm font-bold transition shadow-sm flex items-center gap-2">
                  <i class="fa-solid fa-circle-check text-sm"></i> <span>อนุมัติโครงการ</span>
                </button>
                <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.rejectProject(this.dataset.ticketId)" class="bg-white border border-rose-300 text-rose-600 hover:bg-rose-50 active:scale-[0.98] px-4 py-2.5 rounded-xl text-xs md:text-sm font-semibold transition shadow-sm flex items-center gap-2">
                  <i class="fa-solid fa-circle-xmark text-sm"></i> <span>ไม่อนุมัติ / ส่งกลับแก้ไข</span>
                </button>
              </div>
            </div>
          </div>
        </section>`;
      } else {
        return `<section class="rounded-2xl border border-violet-200 bg-violet-50/60 p-4 mb-4 shadow-sm flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-violet-100 text-violet-600 flex items-center justify-center shrink-0 text-base">
            <i class="fa-solid fa-hourglass-half animate-pulse"></i>
          </div>
          <div class="text-xs text-violet-900 leading-relaxed">
            <b class="block text-sm font-semibold text-violet-950 mb-0.5">รอการพิจารณาอนุมัติโครงการ</b>
            โครงการนี้อยู่ในขั้นตอนการพิจารณาอนุมัติงบประมาณและโครงการ โดยฝ่ายบริหารหรือหัวหน้าช่าง
          </div>
        </section>`;
      }
    }

    if (isApproved || isClosed) {
      const headingText = isClosed
        ? (isApproved ? 'โครงการอนุมัติและปิดโครงการแล้ว' : 'ปิดโครงการเรียบร้อยแล้ว')
        : 'โครงการได้รับการอนุมัติแล้ว';
      const badgeCls = isClosed ? 'bg-emerald-100 text-emerald-800' : 'bg-sky-100 text-sky-800';
      const badgeText = isClosed ? 'Completed' : 'กำลังดำเนินการ · รอปิดโครงการ';
      const showClosureSummaryInCard = isClosed && !job.tech && (job.fixDetail || job.proof || job.cost);

      return `<section class="rounded-2xl border border-emerald-200 bg-gradient-to-br from-emerald-50/70 to-white p-5 mb-4 shadow-sm">
        <div class="flex items-start gap-3">
          <div class="w-10 h-10 rounded-full ${isClosed ? 'bg-emerald-600' : 'bg-[#265D5A]'} text-white flex items-center justify-center shrink-0 shadow-sm text-base">
            <i class="fa-solid ${isClosed ? 'fa-flag-checkered' : 'fa-check'}"></i>
          </div>
          <div class="flex-1 min-w-0">
            <div class="flex items-center justify-between flex-wrap gap-2 mb-1">
              <h4 class="font-bold text-emerald-950 text-sm md:text-base flex items-center gap-2 flex-wrap">
                <span>${headingText}</span>
                <span class="text-[11px] font-semibold px-2.5 py-0.5 rounded-full ${badgeCls}">${badgeText}</span>
              </h4>
              ${job.allocatedBudget ? `<span class="text-xs font-bold bg-emerald-100/80 text-emerald-800 px-3 py-1 rounded-lg border border-emerald-200"><i class="fa-solid fa-coins mr-1"></i>งบที่จัดสรร: ${esc(job.allocatedBudget)} บาท</span>` : ''}
            </div>
            <div class="text-xs text-slate-500 mb-2 space-y-0.5">
              ${job.approvedBy ? `<div>ผู้อนุมัติ: <b class="text-slate-700">${esc(job.approvedBy)}</b>${job.approvedAt ? ` &nbsp;·&nbsp; วันที่อนุมัติ: ${fmtDate(parseDate(job.approvedAt) || job.approvedAt)}` : ''}</div>` : ''}
              ${isClosed && job.closedBy ? `<div>ผู้ปิดโครงการ: <b class="text-slate-700">${esc(job.closedBy)}</b>${job.closedAt ? ` &nbsp;·&nbsp; วันที่ปิด: ${fmtDate(parseDate(job.closedAt) || job.closedAt)}` : ''}</div>` : ''}
            </div>
            ${job.approvalNote ? `<div class="bg-white p-3 rounded-xl border border-emerald-100 text-xs text-slate-700 shadow-2xs"><b>บันทึกความเห็นการอนุมัติ:</b> ${esc(job.approvalNote)}</div>` : ''}
            ${showClosureSummaryInCard ? `<div class="bg-white p-3 rounded-xl border border-emerald-100 text-xs text-slate-700 shadow-2xs mt-2 space-y-2">
              ${job.fixDetail ? `<div><b>สรุปผลปิดโครงการ:</b> <span class="whitespace-pre-line">${esc(job.fixDetail)}</span></div>` : ''}
              ${(job.proof || job.cost) ? `<div class="pt-2 border-t border-slate-100 flex flex-col sm:flex-row gap-3 sm:items-end">
                ${job.proof ? imageBlock(job.proof, 'รูปส่งมอบ / ปิดโครงการ') : ''}
                ${job.cost ? `<div class="text-xs text-slate-600"><span class="text-slate-400 block">งบประมาณที่ใช้จริง</span><b class="text-slate-800 text-sm">${esc(job.cost)}</b> บาท</div>` : ''}
              </div>` : ''}
            </div>` : ''}
            ${(!isClosed && allowClose) ? `<div class="mt-4 pt-3 border-t border-emerald-200/70 flex flex-wrap gap-2">
              <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.closeProject(this.dataset.ticketId)" class="bg-[#10b981] hover:bg-[#059669] active:scale-[0.98] text-white px-5 py-2.5 rounded-xl text-xs md:text-sm font-bold transition shadow-sm flex items-center gap-2">
                <i class="fa-solid fa-flag-checkered text-sm"></i> <span>ปิดโครงการ (เสร็จสิ้น)</span>
              </button>
              ${!job.tech ? `<button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.assignTech(this.dataset.ticketId)" class="bg-white border border-[#265D5A] text-[#265D5A] hover:bg-[#F3FCFA] px-4 py-2.5 rounded-xl text-xs font-bold transition shadow-sm flex items-center gap-1.5">
                <i class="fa-solid fa-user-plus"></i> <span>มอบหมายช่างรับผิดชอบ</span>
              </button>` : ''}
            </div>` : ''}
          </div>
        </div>
      </section>`;
    }

    if (isRejected) {
      return `<section class="rounded-2xl border border-rose-200 bg-gradient-to-br from-rose-50/70 to-white p-5 mb-4 shadow-sm">
        <div class="flex items-start gap-3">
          <div class="w-10 h-10 rounded-full bg-rose-600 text-white flex items-center justify-center shrink-0 shadow-sm text-base">
            <i class="fa-solid fa-xmark"></i>
          </div>
          <div class="flex-1 min-w-0">
            <h4 class="font-bold text-rose-950 text-sm md:text-base mb-1 flex items-center gap-2">
              โครงการไม่ได้รับการอนุมัติ / ตีกลับ
              <span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">Rejected</span>
            </h4>
            <div class="text-xs text-slate-500 mb-2">
              ${job.rejectedBy ? `พิจารณาโดย: <b class="text-slate-700">${esc(job.rejectedBy)}</b>` : ''}
            </div>
            ${job.approvalNote ? `<div class="bg-white p-3 rounded-xl border border-rose-100 text-xs text-rose-800 shadow-2xs"><b>เหตุผล:</b> ${esc(job.approvalNote)}</div>` : ''}
          </div>
        </div>
      </section>`;
    }

    return '';
  }

  let currentDocUnsubscribe = null;

  async function open(rawId, isBackgroundRefresh = false) {
    const id = String(rawId || '').replace(/^#/, '').trim();
    if (!id) return;
    state.currentJobId = id;

    // โหลดรายการหลักไว้ในเบื้องหลังหากยังไม่เคยโหลด เพื่อให้ปุ่มกลับหน้ารายการพร้อมใช้งานทันที
    if (!state.loaded && !state.loading) {
      load(false);
    }

    // มาร์กว่าอ่านแล้วอัตโนมัติเมื่อเปิดดูรายละเอียด
    try {
      const readSet = getReadSet();
      if (!readSet.has(id)) {
        readSet.add(id);
        saveReadSet(readSet);
      }
    } catch (e) { }

    let job = state.jobs.find(j => j.id === id || j.docId === id);
    if (job) {
      renderDetailBody(job);
    }

    // ดึงข้อมูลล่าสุดจาก Firestore ทุกครั้ง เพื่อป้องกันข้อมูลแคชเก่าค้าง
    if (window.firestoreDb) {
      try {
        let docSnap = await window.firestoreDb.collection('tickets').doc(id).get();
        if (!docSnap.exists && typeof window.firestoreDb.collection('tickets').where === 'function') {
          const openRoleKey = normalizeRoleKey(getUserRole());
          const isOpenStaff = ['admin', 'supervisor', 'staff', 'tech', 'av', 'executive'].includes(openRoleKey);
          const myOpenEmail = ((typeof currentEmail === 'string' ? currentEmail : '') || (localStorage.getItem('logged_email') || '')).trim().toLowerCase();
          if (!isOpenStaff) {
            if (myOpenEmail) {
              const qSnap = await window.firestoreDb.collection('tickets').where('reporterEmail', '==', myOpenEmail).get();
              if (qSnap && !qSnap.empty && Array.isArray(qSnap.docs)) {
                const matched = qSnap.docs.find((d) => {
                  const data = typeof d.data === 'function' ? d.data() : d;
                  return d.id === id || (data && (data.ticketId === id || data.id === id));
                });
                if (matched) docSnap = matched;
              }
            }
          } else {
            const qSnap = await window.firestoreDb.collection('tickets').where('ticketId', '==', id).limit(1).get();
            if (qSnap && !qSnap.empty && Array.isArray(qSnap.docs)) docSnap = qSnap.docs[0];
          }
        }
        if (docSnap && docSnap.exists) {
          const freshJob = fromFirebase(docSnap.data(), docSnap.id);
          const existingIdx = state.jobs.findIndex(j => j.id === id || j.docId === docSnap.id);
          if (existingIdx !== -1) {
            state.jobs[existingIdx] = freshJob;
          } else {
            state.jobs.unshift(freshJob);
          }
          job = freshJob;
        }
      } catch (e) {
        console.warn('Fallback get ticket from Firestore:', e);
      }
    }

    if (!job) return alertBox('warning', 'ไม่พบงาน', 'อาจถูกลบหรือย้ายไปแล้ว กรุณารีเฟรชรายการ');
    renderDetailBody(job);

    // หากงานเสร็จสิ้นแล้วและผู้ใช้กดเปิดดูรายละเอียด ให้เอาแจ้งเตือนของงานนี้ออกจากกระดิ่ง
    if (!isBackgroundRefresh && isFinishedForNotif(job) && typeof NotificationHub !== 'undefined' && typeof NotificationHub.markTicketAsViewed === 'function') {
      NotificationHub.markTicketAsViewed(job.id);
    }

    // สมัคร Real-time listener ประจำตัว Ticket นี้ ให้หน้าจอเปลี่ยนสถานะสดทันทีถ้ามีการอัปเดตจากเครื่องอื่น
    if (currentDocUnsubscribe) {
      currentDocUnsubscribe();
      currentDocUnsubscribe = null;
    }
    if (window.firestoreDb) {
      const listenDocId = docIdOf(job, id);
      currentDocUnsubscribe = window.firestoreDb.collection('tickets').doc(listenDocId).onSnapshot((docSnap) => {
        if (docSnap.exists && (state.currentJobId === id || state.currentJobId === docSnap.id)) {
          const liveJob = fromFirebase(docSnap.data(), docSnap.id);
          const existingIdx = state.jobs.findIndex(j => j.id === id || j.docId === docSnap.id);
          if (existingIdx !== -1) {
            state.jobs[existingIdx] = liveJob;
          }
          renderDetailBody(liveJob);
        }
      }, err => console.warn('Ticket doc listen error:', err));
    }
  }

  function renderDetailBody(job) {
    const id = job.id;
    nav('page-track-detail');
    const box = $('track-detail-body');
    if (!box) return;
    const t = TYPES[job.type] || { label: 'งานทั่วไป', prefix: 'T', icon: 'fa-wrench', chip: 'bg-slate-100 text-slate-700' };

    const userCanDelete = canDeleteJob(job);
    const headerActions = $('track-detail-header-actions');
    if (headerActions) {
      headerActions.innerHTML = `
        <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.deleteJob(this.dataset.ticketId, event)"
          class="px-3.5 py-2 rounded-xl text-rose-600 hover:text-white bg-rose-50 hover:bg-rose-600 border border-rose-200 hover:border-rose-600 transition-all font-medium text-xs sm:text-sm flex items-center gap-1.5 shadow-sm active:scale-95"
          title="${userCanDelete ? 'ลบงานนี้' : 'สิทธิ์ลบงาน (เฉพาะผู้แจ้ง/หัวหน้างาน/แอดมิน)'}">
          <i class="fa-regular fa-trash-can text-sm"></i>
          <span class="inline">ลบงาน</span>
        </button>
      `;
    }

    box.innerHTML = `
      <section class="rounded-2xl border border-slate-200 bg-white p-5 md:p-6 mb-4 shadow-sm">
        <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="font-mono text-sm font-bold text-slate-600 bg-slate-100 px-2.5 py-1 rounded-lg">#${esc(job.id)}</span>
            <span class="text-xs px-2.5 py-1 rounded-lg ${t.chip}"><i class="fa-solid ${t.icon} mr-1"></i>${t.label}</span>
            ${urgencyBadge(job.urgency, 'text-xs px-2.5 py-1 rounded-lg')}
          </div>
          ${statusBadge(job, 'text-sm')}
        </div>
        <h2 class="text-xl md:text-2xl font-semibold text-slate-800 mb-1">${esc(job.subject)}</h2>
        <p class="text-xs text-slate-400 mb-6"><i class="fa-regular fa-clock mr-1"></i>แจ้งเมื่อ ${job.created ? fmtDate(job.created) : esc(job.createdRaw)}${job.created ? ` (${timeAgo(job.created)})` : ''}</p>
        <h3 class="text-sm font-semibold text-slate-700 mb-4">ความคืบหน้า</h3>
        ${stepper(job)}
      </section>

      ${job.type === 'project' ? renderProjectApprovalSection(job) : ''}
      ${(job.type !== 'project' || job.tech) ? techMessage(job) : ''}

      <section class="rounded-2xl border border-slate-200 bg-white p-5 md:p-6 shadow-sm">
        <h3 class="font-semibold text-slate-800 mb-3 flex items-center gap-2"><i class="fa-solid fa-clipboard-list text-[#265D5A]"></i>รายละเอียดที่ผู้ใช้แจ้ง</h3>
        <div class="bg-slate-50 rounded-xl border border-slate-100 p-4 text-sm text-slate-700 whitespace-pre-line mb-3">${esc(job.detail) || '<span class="text-slate-400">ไม่มีรายละเอียดเพิ่มเติม</span>'}</div>
        ${infoRow('fa-user', 'ผู้แจ้ง', esc(job.reporter))}
        ${infoRow('fa-building', 'หน่วยงาน / ฝ่าย', esc(job.dept))}
        ${infoRow('fa-location-dot', 'สถานที่', esc(job.location))}
        ${infoRow('fa-calendar-day', job.type === 'project' ? 'วันที่ต้องการ' : 'วันที่พบปัญหา', job.incident ? fmtDate(job.incident) : '')}
        ${infoRow('fa-phone', 'ช่องทางติดต่อ', esc(job.contact))}
        <div id="track-detail-user-image-wrap" class="mt-4 ${job.image ? '' : 'hidden'}">
          ${job.image ? imageBlock(job.image, 'รูปที่ผู้แจ้งแนบมา') : ''}
        </div>
      </section>

      ${(job.group === 'done' && !job.isArchived) ? (() => {
        const detailRole = getUserRole();
        const canRate = isReporter(job) || detailRole === 'Admin' || detailRole === 'Supervisor';
        if (job.rating > 0) {
          const stars = Array.from({ length: 5 }, (_, idx) =>
            `<i class="${idx < job.rating ? 'fa-solid text-amber-400' : 'fa-regular text-slate-300'} fa-star"></i>`).join('');
          return `
            <section class="rounded-2xl border border-amber-200 bg-amber-50/60 p-4 md:p-5 mt-4 shadow-sm">
              <div class="flex flex-wrap items-center justify-between gap-2 mb-1">
                <h3 class="font-semibold text-amber-900 text-sm flex items-center gap-2"><i class="fa-solid fa-star text-amber-500"></i> คะแนนความพึงพอใจการให้บริการ</h3>
                <div class="flex items-center gap-1.5 text-sm">${stars} <span class="font-bold text-amber-800 ml-1">${job.rating}/5</span></div>
              </div>
              ${job.ratingComment ? `<p class="text-xs text-slate-700 bg-white/80 p-3 rounded-xl border border-amber-100 mt-2">${esc(job.ratingComment)}</p>` : ''}
            </section>`;
        }
        if (canRate) {
          const sType = job.type === 'building' ? 'repair' : (job.type === 'it' ? 'it_repair' : job.type);
          return `
            <section class="rounded-2xl border border-amber-200 bg-gradient-to-r from-amber-50 to-orange-50/70 p-4 md:p-5 mt-4 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 class="font-semibold text-amber-900 text-sm flex items-center gap-2"><i class="fa-regular fa-star text-amber-500"></i> ประเมินความพึงพอใจงานนี้</h3>
                <p class="text-xs text-amber-800/80 mt-0.5">ช่วยให้คะแนนเพื่อนำไปปรับปรุงคุณภาพงานบริการของเรา (1–5 ดาว)</p>
              </div>
              <button type="button" data-type="${esc(sType)}" data-row="${Number(job.originalIndex || 0) + 2}" data-tid="${esc(job.id)}" data-docid="${esc(docIdOf(job, job.id))}"
                onclick="if(typeof openSurveyModal==='function') openSurveyModal(this.dataset.type, this.dataset.row, this.dataset.tid, this.dataset.docid)"
                class="shrink-0 bg-amber-500 hover:bg-amber-600 text-white px-4 py-2.5 rounded-xl text-xs font-bold shadow-sm flex items-center gap-1.5 transition active:scale-95">
                <i class="fa-solid fa-star"></i> ให้คะแนน 5 ดาว
              </button>
            </section>`;
        }
        return '';
      })() : ''}

      <!-- แถบปุ่มจัดการงานด้านล่าง (สำหรับทั้งคอมและมือถือ) -->
      <div class="mt-4 pt-1 flex items-center justify-between gap-3 flex-wrap">
        <button type="button" onclick="TrackUI.backToList()"
          class="px-4 py-2.5 rounded-xl bg-white hover:bg-slate-50 text-slate-600 border border-slate-200 text-xs sm:text-sm font-medium transition flex items-center gap-2 shadow-sm">
          <i class="fa-solid fa-arrow-left"></i>
          <span>กลับหน้ารายการ</span>
        </button>

        <button type="button" data-ticket-id="${esc(job.id)}" onclick="TrackUI.deleteJob(this.dataset.ticketId, event)"
          class="px-4 py-2.5 rounded-xl text-rose-600 hover:text-white bg-rose-50 hover:bg-rose-600 border border-rose-200 hover:border-rose-600 text-xs sm:text-sm font-medium transition flex items-center gap-2 shadow-sm active:scale-95"
          title="${userCanDelete ? 'ลบงานนี้' : 'สิทธิ์ลบงาน (เฉพาะผู้แจ้ง/หัวหน้างาน/แอดมิน)'}">
          <i class="fa-regular fa-trash-can"></i>
          <span>ลบงาน #${esc(job.id)}</span>
        </button>
      </div>`;

    // --- Chat Section Setup ---
    // ห้องแชทผูกกับ chatId ของงาน (ไม่ซ้ำ แม้รหัสงานจะถูกนำกลับมาใช้) / งานเก่าที่ยังไม่มี chatId ใช้รหัสงานเดิมก่อน แล้วย้ายให้อัตโนมัติ
    const chatClosed = isClosedJob(job);
    const chatRoomId = chatRoomOf(job, id);
    const chatSection = $('track-chat-section');
    if (chatSection) chatSection.classList.remove('hidden');

    // งานที่ปิดแล้ว = อ่านประวัติแชทได้อย่างเดียว (ซ่อนช่องพิมพ์)
    const chatInputWrap = $('track-chat-input-wrap');
    const chatClosedNote = $('track-chat-closed-note');
    if (chatInputWrap) chatInputWrap.classList.toggle('hidden', chatClosed);
    if (chatClosedNote) chatClosedNote.classList.toggle('hidden', !chatClosed);

    const isSameRoom = (currentChatRoomId === chatRoomId);
    currentChatTicketId = id;
    currentChatRoomId = chatRoomId;

    const chatTitle = $('track-chat-title');
    if (chatTitle) {
      chatTitle.innerHTML = `แชทสนทนางาน <span class="text-[#265D5A]">#${esc(id)}</span>`;
    }
    const chatSub = $('track-chat-subtitle');
    if (chatSub) {
      chatSub.innerText = `${job.subject || 'ข้อความแบบ Real-time'}${chatClosed ? ' · ปิดงานแล้ว (อ่านอย่างเดียว)' : ''}`;
    }

    // สลับห้องแชทใหม่เท่านั้นจึงจะเคลียร์กล่องข้อความและเชื่อมต่อ Listener ใหม่
    if (!isSameRoom) {
      if (currentChatUnsubscribe) {
        currentChatUnsubscribe();
        currentChatUnsubscribe = null;
      }

      const chatBox = $('track-chat-messages');
      if (chatBox) {
        chatBox.innerHTML = `
          <div class="flex flex-col items-center justify-center h-full text-slate-400 text-xs py-10">
            <i class="fa-solid fa-circle-notch fa-spin text-2xl text-[#265D5A] mb-2"></i>
            <span>กำลังโหลดแชทของงาน #${esc(id)}...</span>
          </div>
        `;
      }

      // ⏱️ Safety Fallback: ป้องกันหมุนค้างเกิน 1.2 วินาที
      clearTimeout(window._chatLoadingTimer);
      window._chatLoadingTimer = setTimeout(() => {
        const box = $('track-chat-messages');
        if (box && box.innerHTML.includes('กำลังโหลดแชทของงาน')) {
          renderChatMessages([]);
        }
      }, 1200);

      // ซิงก์เอกสาร metadata ของห้องแชท (chats/{roomId}) เพื่อให้ firestore.rules ตรวจสอบเจ้าของห้องได้แม่นยำ
      const expectedChatRoomId = chatRoomId;
      if (typeof window !== 'undefined') window.__v6PendingChatRoomId = expectedChatRoomId;
      const startChatListener = () => {
        if (typeof window !== 'undefined' && window.__v6PendingChatRoomId !== expectedChatRoomId) return;
        if (typeof FirebaseChat !== 'undefined' && FirebaseChat.listen) {
          if (typeof currentChatUnsubscribe === 'function') {
            try { currentChatUnsubscribe(); } catch (_) {}
          }
          currentChatUnsubscribe = FirebaseChat.listen(chatRoomId, renderChatMessages);
        } else {
          renderChatMessages([]);
        }
      };

      const chatOwnerEmail = ((job && job.reporterEmail) || (localStorage.getItem('logged_email') || '')).trim().toLowerCase();
      if (window.firestoreDb && chatRoomId && chatOwnerEmail && typeof window.firestoreDb.collection === 'function') {
        (async () => {
          try {
            const roomRef = window.firestoreDb.collection('chats').doc(chatRoomId);
            const roomSnap = await roomRef.get().catch(() => null);
            if (!roomSnap || !roomSnap.exists) {
              await roomRef.set({
                ticketId: docIdOf(job, id),
                reporterEmail: chatOwnerEmail
              });
            }
          } catch (_) {}
          startChatListener();
        })();
      } else {
        startChatListener();
      }
    }

    // งานเก่าที่ยังไม่มี chatId -> ย้ายแชทเข้าห้องใหม่แบบไม่ซ้ำ (ครั้งเดียว ทำเบื้องหลัง)
    if (!job.chatId) migrateLegacyChat(job);

    // ⚡ ระบบค้นหาและคืนค่ารูปภาพอัตโนมัติ (Self-Healing Image Sync)
    // หากรูปภาพใน Firebase ขาดหายไป ให้ค้นหาจาก Google Sheets แล้วดึงมาแสดงและอัปเดตลง Firebase ทันที
    if (job && (!job.image || job.image === '-' || !job.image.trim()) && !job._healAttempted) {
      job._healAttempted = true;
      (async () => {
        try {
          let foundImg = '';
          if (job.type === 'it' || job.type === 'av' || job.type === 'project') {
            const adv = window.advTasksData || await ResourceHubCore.api.get('get_adv_tasks');
            if (adv) {
              window.advTasksData = adv;
              const list = (job.type === 'it' ? adv.it : (job.type === 'av' ? adv.av : adv.project)) || [];
              const match = list.find(r =>
                (r[1] && job.subject && r[1].trim() === job.subject.trim()) &&
                ((r[2] && job.detail && r[2].trim() === job.detail.trim()) || (r[3] && job.reporter && r[3].trim() === job.reporter.trim()))
              );
              if (match && match[5] && match[5].startsWith('http')) {
                foundImg = match[5].trim();
              }
            }
          } else if (job.type === 'building') {
            const repairs = await ResourceHubCore.api.get('get_tasks');
            if (Array.isArray(repairs)) {
              const match = repairs.find(r =>
                (r[1] && job.subject && r[1].trim() === job.subject.trim()) &&
                ((r[2] && job.detail && r[2].trim() === job.detail.trim()) || (r[3] && job.reporter && r[3].trim() === job.reporter.trim()))
              );
              if (match && match[5] && match[5].startsWith('http')) {
                foundImg = match[5].trim();
              }
            }
          }

          if (foundImg) {
            job.image = foundImg;
            const wrap = $('track-detail-user-image-wrap');
            if (wrap && state.currentJobId === id) {
              wrap.innerHTML = imageBlock(foundImg, 'รูปที่ผู้แจ้งแนบมา');
              wrap.classList.remove('hidden');
            }
            if (window.firestoreDb) {
              window.firestoreDb.collection('tickets').doc(job.docId || job.id).update({
                fileUrl: foundImg,
                driveFileId: driveIdOf(foundImg)
              }).catch(e => console.warn('Auto image heal update error:', e));
            }
          }
        } catch (e) {
          console.warn('Auto image fetch error:', e);
        }
      })();
    }
  }

  // ---------- ฟังก์ชันปิดงาน / ปิดโครงการ (สำหรับช่าง / หัวหน้าช่าง / แอดมิน) ----------
  async function closeJob(jobId) {
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    const role = getUserRole();
    const roleKey = normalizeRoleKey(role);
    const isSupervisor = (roleKey === 'supervisor' || roleKey === 'admin');
    const isProject = (job.type === 'project');
    const isBuilding = (job.type === 'building');

    if (roleKey === 'executive') {
      Swal.fire('ไม่มีสิทธิ์', 'ผู้บริหารเน้นพิจารณาอนุมัติโครงการเท่านั้น ไม่สามารถปิดงานหรือปิดโครงการได้', 'warning');
      return;
    }
    if (isProject && !canCloseProject(role)) {
      Swal.fire('ไม่มีสิทธิ์', 'เฉพาะหัวหน้าช่าง (Supervisor) หรือผู้ดูแลระบบเท่านั้นที่สามารถปิดโครงการได้', 'warning');
      return;
    }

    const myActorName = ((typeof currentTeacher === 'string' && currentTeacher) || (localStorage.getItem('logged_teacher') || '')).trim();
    const myActorEmail = ((typeof currentEmail === 'string' && currentEmail) || (localStorage.getItem('logged_email') || '')).trim();
    const defaultCloser = job.tech || myActorName || (isSupervisor ? 'หัวหน้าช่าง' : '');

    const presetHtml = isProject
      ? `<option value="">-- เลือกรูปแบบสรุปปิดโครงการด่วน (หรือพิมพ์ระบุเองด้านล่าง) --</option>
         <option value="ดำเนินโครงการเรียบร้อยตามวัตถุประสงค์ทุกประการ">✅ ดำเนินโครงการเรียบร้อยตามวัตถุประสงค์ทุกประการ</option>
         <option value="จัดซื้อจัดจ้างและตรวจรับพัสดุ/ครุภัณฑ์ครบถ้วนแล้ว">📦 จัดซื้อจัดจ้างและตรวจรับพัสดุ/ครุภัณฑ์ครบถ้วนแล้ว</option>
         <option value="งานปรับปรุง/ก่อสร้างแล้วเสร็จ พร้อมส่งมอบพื้นที่ใช้งาน">🏗️ งานปรับปรุง/ก่อสร้างแล้วเสร็จ พร้อมส่งมอบพื้นที่ใช้งาน</option>
         <option value="custom">✏️ อื่นๆ (พิมพ์สรุปผลการดำเนินโครงการเอง)</option>`
      : `<option value="">-- เลือกรูปแบบการแก้ไขด่วน (หรือพิมพ์ระบุเองด้านล่าง) --</option>
         <option value="ซ่อมแซมและปรับตั้งค่าเรียบร้อย ใช้งานได้ปกติ">🔧 ซ่อมแซมและปรับตั้งค่าเรียบร้อย ใช้งานได้ปกติ</option>
         <option value="เปลี่ยนอะไหล่/อุปกรณ์ชิ้นใหม่เรียบร้อย">🔄 เปลี่ยนอะไหล่/อุปกรณ์ชิ้นใหม่เรียบร้อย</option>
         <option value="ทำความสะอาดและบำรุงรักษาเรียบร้อย">🧹 ทำความสะอาดและบำรุงรักษาเรียบร้อย</option>
         <option value="แก้ไขระบบสายไฟ/ปลั๊ก/การเชื่อมต่อเรียบร้อย">⚡ แก้ไขระบบสายไฟ/ปลั๊ก/การเชื่อมต่อเรียบร้อย</option>
         <option value="ติดตั้งและทดสอบการใช้งานเรียบร้อย">✅ ติดตั้งและทดสอบการใช้งานเรียบร้อย</option>
         <option value="custom">✏️ อื่นๆ (พิมพ์ระบุรายละเอียดเอง)</option>`;

    const x = await Swal.fire({
      title: isProject ? 'ปิดโครงการ / บันทึกผลสำเร็จ' : 'อัปเดต / ปิดงาน',
      html: `<div class="text-left space-y-3 mt-4 text-slate-900">
               <label class="block text-xs font-semibold text-slate-600 mt-1">${isProject ? 'ผู้รับผิดชอบ / ผู้ปิดโครงการ' : 'ชื่อช่างผู้ซ่อม'}</label>
               <input id="techName" class="w-full p-2.5 border rounded-lg bg-slate-50" placeholder="${isProject ? 'ชื่อหัวหน้าช่าง / ผู้รับผิดชอบ' : 'ชื่อช่างผู้ซ่อม'}" value="${esc(defaultCloser)}" readonly>
               <label class="block text-xs font-semibold text-slate-600 mt-2">${isProject ? 'สรุปผลการดำเนินโครงการ / ส่งมอบงาน' : 'รายละเอียดการแก้ไข / สิ่งที่ได้ทำ'} <span class="text-rose-500">*</span></label>
               <select id="fixPresetSelect" onchange="const el=document.getElementById('fixDetail'); if(this.value==='custom'){el.value='';el.focus();}else if(this.value){el.value=this.value;}" class="w-full p-2.5 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-[#265D5A] outline-none font-medium mb-1.5 text-slate-700">
                 ${presetHtml}
               </select>
               <textarea id="fixDetail" rows="2" class="w-full p-2.5 border rounded-lg focus:ring-2 focus:ring-[#265D5A] outline-none text-sm" placeholder="พิมพ์ระบุรายละเอียดเพิ่มเติม...">${esc(job.fixDetail || '')}</textarea>
               <label class="block text-xs font-semibold text-slate-600 mt-2">
                 ${isProject ? 'รูปภาพส่งมอบงาน / ผลดำเนินโครงการ' : 'รูปภาพผลการซ่อม'} ${isBuilding ? '<span class="text-rose-500 font-bold">* บังคับสำหรับงานอาคาร</span>' : '<span class="text-slate-400 font-normal">(ไม่บังคับ)</span>'}
               </label>
               <input type="file" id="proofFile" accept="image/*" class="w-full p-2 border rounded-lg text-sm bg-slate-50">
               <hr class="my-2 border-slate-200">
               <label class="block text-xs font-semibold text-slate-600">${isProject ? 'งบประมาณที่ใช้จริง (บาท) [ไม่บังคับ]' : 'ค่าใช้จ่ายในการซ่อม (บาท) [ไม่บังคับ]'}</label>
               <input type="number" id="repairCost" min="0" class="w-full p-2.5 border rounded-lg bg-slate-50 focus:ring-2 focus:ring-[#265D5A] outline-none" placeholder="${esc(job.allocatedBudget || '0')}" value="${esc(job.cost || '')}">
               <label class="block text-xs font-semibold text-slate-600 mt-2">เอกสารใบเสร็จ / เบิกจ่าย [ไม่บังคับ]</label>
               <input type="file" id="receiptFile" accept="image/*,application/pdf" class="w-full p-2 border rounded-lg text-sm bg-slate-50">
             </div>`,
      focusConfirm: false,
      showCancelButton: true,
      confirmButtonText: isProject ? 'บันทึกปิดโครงการ' : (isSupervisor ? 'บันทึกปิดงาน' : 'ส่งงาน (เสร็จสิ้น)'),
      confirmButtonColor: '#10b981',
      cancelButtonText: 'ยกเลิก',
      cancelButtonColor: '#64748b',
      preConfirm: () => {
        const techName = document.getElementById('techName').value.trim();
        const fixDetail = document.getElementById('fixDetail').value.trim();
        const file = document.getElementById('proofFile').files[0];
        const cost = document.getElementById('repairCost').value.trim();
        const receipt = document.getElementById('receiptFile').files[0];
        if (!fixDetail) return Swal.showValidationMessage(isProject ? 'กรุณากรอกสรุปผลการดำเนินโครงการ' : 'กรุณากรอกรายละเอียดการแก้ไข');
        if (isBuilding && !file) return Swal.showValidationMessage('สำหรับงานอาคาร กรุณาแนบรูปภาพผลการซ่อม');
        return { techName, fixDetail, file, cost, receipt };
      }
    });

    if (!x.isConfirmed) return;

    const targetDocId = docIdOf(job, jobId);
    const newStatus = 'เสร็จสิ้น';
    const closedByText = (x.value.techName || myActorName || 'หัวหน้าช่าง') + (myActorEmail ? ` (${myActorEmail})` : '');

    Swal.fire({
      title: isProject ? 'กำลังบันทึกปิดโครงการ...' : 'กำลังบันทึกปิดงาน...',
      text: 'กำลังบันทึกข้อมูลลงระบบ',
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });

    if (!window.firestoreDb && typeof initFirebase === 'function') {
      initFirebase();
    }

    // ⚡ 1. บันทึกปิดงานลง Firebase ทันทีและ AWAIT ให้สำเร็จจริง (ไม่แจ้งสำเร็จปลอมหากเขียนพลาด)
    const updatePayload = {
      status: newStatus,
      fixDetail: x.value.fixDetail,
      cost: x.value.cost || '',
      closedBy: closedByText,
      closedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };

    try {
      await writeTicketPatch(targetDocId, updatePayload, 8000);
      console.log('✅ closeJob saved to Firestore doc:', targetDocId);
    } catch (err) {
      console.error('Firestore closeJob error:', err);
      Swal.close();
      return Swal.fire({
        icon: 'error',
        title: isProject ? 'บันทึกปิดโครงการไม่สำเร็จ' : 'บันทึกปิดงานไม่สำเร็จ',
        text: 'ไม่สามารถบันทึกลงฐานข้อมูลได้ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่ครับ (' + (err.message || err) + ')'
      });
    }

    // 2. อัปเดตสถานะในหน้าจอทันที ไม่บล็อกผู้ใช้
    const liveJob = state.jobs.find(j => j.id === jobId || j.docId === targetDocId) || job;
    liveJob.status = newStatus;
    liveJob.step = 3;
    liveJob.group = 'done';
    liveJob.fixDetail = x.value.fixDetail;
    liveJob.closedBy = closedByText;
    liveJob.closedAt = new Date();
    if (x.value.cost) liveJob.cost = x.value.cost;
    await open(jobId);

    // 3. ปิด Loading modal อย่างถูกต้อง แล้วแสดง Alert แจ้งเตือนสำเร็จ
    Swal.close();
    Swal.fire({
      icon: 'success',
      title: isProject ? 'ปิดโครงการเรียบร้อยแล้ว!' : 'บันทึกปิดงานเรียบร้อยแล้ว!',
      text: 'ระบบได้บันทึกสถานะเสร็จสิ้นเรียบร้อยแล้ว',
      timer: 1500,
      showConfirmButton: false
    });

    // 🚀 4. เบื้องหลัง: ยิงแจ้งเตือนปิดงาน + ล้างแจ้งเตือนระหว่างทาง และอัปโหลด/ซิงค์ Google Drive & Sheets
    (async () => {
      try {
        const doneMeta = getJobNotifMeta(job, x.value.techName || '');
        publishCompletionNotifAndCleanOld(jobId, {
          ticketId: jobId,
          taskType: job.type || 'building',
          category: isProject ? 'โครงการ' : (job.category || 'งานซ่อม'),
          title: (isProject ? '✅ ปิดโครงการเรียบร้อยแล้ว #' : '✅ งานซ่อมเสร็จสิ้นแล้ว #') + jobId,
          body: (job.subject || job.title || (isProject ? 'โครงการ' : 'งานซ่อม')) + (isProject ? ' ปิดโครงการเสร็จสิ้น โดย ' : ' ดำเนินการซ่อมเสร็จสิ้น โดย ') + (x.value.techName || 'ช่าง'),
          reporterName: x.value.techName,
          ticketReporterName: doneMeta.ticketReporterName,
          targetRoles: doneMeta.targetRoles,
          targetTechnician: doneMeta.targetTechnician,
          targetTechEmail: doneMeta.targetTechEmail,
          targetUserEmail: doneMeta.targetUserEmail,
          priority: doneMeta.priority
        });

        let file = null;
        if (x.value.file && typeof readFile === 'function') {
          file = await readFile(x.value.file, 1280, 0.75);
        }
        let receiptFile = null;
        if (x.value.receipt && typeof readFile === 'function') {
          receiptFile = await readFile(x.value.receipt, 1280, 0.75);
        }

        const action = job.type === 'building' ? 'update_task_proof' : 'update_adv_task';
        const tabType = job.type === 'project' ? 'project' : (job.type === 'it' ? 'it' : (job.type === 'av' ? 'av-repair' : ''));

        if (typeof ResourceHubCore !== 'undefined' && ResourceHubCore.api && ResourceHubCore.api.post) {
          const res = await ResourceHubCore.api.post({
            action: action,
            tabType: tabType,
            ticketId: jobId,
            rowIndex: job.originalIndex,
            technician: x.value.techName,
            technicianEmail: doneMeta.targetTechEmail,
            reporter: doneMeta.ticketReporterName,
            reporterEmail: doneMeta.targetUserEmail,
            fixDetail: x.value.fixDetail,
            detail: isProject ? `[ปิดโครงการ] ${x.value.fixDetail}` : x.value.fixDetail,
            preserveApprover: isProject,
            file: file,
            cost: x.value.cost,
            receiptFile: receiptFile,
            status: newStatus
          });

          if (res && res.proofUrl && res.proofUrl !== '-' && window.firestoreDb) {
            job.proof = res.proofUrl;
            const recUrl = (res.receiptUrl && res.receiptUrl !== '-') ? res.receiptUrl : '';
            window.firestoreDb.collection('tickets').doc(targetDocId).update({
              proofUrl: res.proofUrl,
              proofDriveFileId: res.proofFileId || driveIdOf(res.proofUrl),
              receiptUrl: recUrl,
              receiptDriveFileId: recUrl ? (res.receiptFileId || driveIdOf(recUrl)) : ''
            }).catch(e => console.warn('Update proofUrl to Firestore error:', e));
          }
        }
      } catch (bgErr) {
        console.warn('Background closeJob sync error:', bgErr);
      }
    })();
  }

  // ---------- มอบหมายช่างซ่อม (Assign Technician) ----------
  async function assignTech(jobId) {
    const role = getUserRole();
    if (role !== 'Admin' && role !== 'Supervisor') {
      Swal.fire('ไม่มีสิทธิ์', 'เฉพาะหัวหน้างานหรือผู้ดูแลระบบเท่านั้นที่สามารถมอบหมายงานหรือเปลี่ยนช่างได้', 'warning');
      return;
    }
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    // ⚡ ใช้ Cache ของ Tech/AV list เพื่อให้โหลดไวใน 0.01 วิ (Memory -> LocalStorage)
    let techList = window.cachedTechList;
    if (!techList || !Array.isArray(techList) || techList.length === 0) {
      try {
        const stored = localStorage.getItem('cached_tech_list');
        if (stored) {
          techList = JSON.parse(stored);
          window.cachedTechList = techList;
        }
      } catch (e) { }
    }

    if (Array.isArray(techList)) {
      techList = techList.filter(t => t && (t.role === 'Tech' || t.role === 'AV'));
      window.cachedTechList = techList;
    }

    if (!techList || techList.length === 0) {
      // 🚀 ดึงจาก Firebase ก่อนเป็นหลัก (เร็ว 0.15 วิ) แทนที่จะรอ Google Apps Script 4+ วินาที
      let fbUsers = [];
      if (window.firestoreDb) {
        try {
          const getSnapPromise = typeof window.withTimeout === 'function'
            ? window.withTimeout(window.firestoreDb.collection('users').get(), 2000)
            : window.firestoreDb.collection('users').get();
          const snap = await getSnapPromise;
          snap.forEach(doc => {
            const data = doc.data();
            data.email = doc.id; // ใช้ Document ID เป็น email
            fbUsers.push(data);
          });
        } catch (e) {
          console.warn('Cannot fetch from Firebase (fallback to GAS):', e.message);
        }
      }

      techList = [];
      fbUsers.forEach(u => {
        const r = (u.role || '').trim();
        if (r === 'Tech' || r === 'AV') {
          techList.push({ name: u.name, email: u.email, role: r, phone: u.phone || '' });
        }
      });

      // ถ้าใน Firebase ยังไม่มี ค่อย Fallback ไปดึงจาก GAS
      if (techList.length === 0) {
        try {
          const gasUsers = await ResourceHubCore.api.get('get_users');
          if (Array.isArray(gasUsers)) {
            gasUsers.forEach(u => {
              const r = (u[2] || '').trim();
              if (r === 'Tech' || r === 'AV') {
                techList.push({ name: u[1] || '', email: u[0] || '', role: r, phone: '' });
              }
            });
          }
        } catch (e) {
          console.warn('Cannot fetch from GAS', e);
        }
      }

      if (techList.length > 0) {
        window.cachedTechList = techList;
        try { localStorage.setItem('cached_tech_list', JSON.stringify(techList)); } catch (e) { }
      }
    }

    // ดึงข้อมูลช่างภายนอก (Master Data Mechanics จาก Firestore / MasterData)
    let masterMechanics = [];
    if (window.MasterData && typeof window.MasterData.getState === 'function') {
      const mdState = window.MasterData.getState();
      if (Array.isArray(mdState.mechanics) && mdState.mechanics.length > 0) {
        masterMechanics = mdState.mechanics;
      }
    }
    if ((!masterMechanics || masterMechanics.length === 0) && window.firestoreDb) {
      try {
        const mecDoc = await window.firestoreDb.collection('master_data').doc('mechanics').get();
        if (mecDoc.exists) {
          const d = mecDoc.data();
          masterMechanics = Array.isArray(d?.items) ? d.items : [];
        }
      } catch (e) {
        console.warn('Cannot fetch master mechanics', e);
      }
    }

    if (techList.length === 0 && masterMechanics.length === 0) {
      Swal.fire('Info', 'ไม่พบรายชื่อช่าง (Tech) หรือเจ้าหน้าที่โสตฯ (AV) ในระบบ', 'info');
      return;
    }

    function formatRoleName(role) {
      if (!role) return 'ช่างเทคนิค';
      const r = String(role).trim();
      if (r === 'Tech') return 'ช่างเทคนิค';
      if (r === 'AV') return 'เจ้าหน้าที่โสตฯ';
      if (r === 'Admin') return 'ผู้ดูแลระบบ';
      if (r === 'Supervisor') return 'หัวหน้างาน';
      return r;
    }

    function getTechWorkload(techName) {
      if (!techName) return { active: 0, completed: 0, total: 0 };
      const target = techName.trim().toLowerCase();
      let active = 0, completed = 0, total = 0;
      (state.jobs || []).forEach(j => {
        const jt = (j.tech || j.technician || '').trim().toLowerCase();
        if (jt && (jt === target || jt.includes(target) || target.includes(jt))) {
          total++;
          const st = (j.status || '').trim();
          if (st === 'เสร็จสิ้น' || st === 'ปิดงาน' || st === 'ยกเลิก') {
            completed++;
          } else {
            active++;
          }
        }
      });
      return { active, completed, total };
    }

    const urgencyArr = ['งานด่วน (ภายใน 24 ชม.)', 'ตามคิว (ทั่วไป)', 'รอได้ (ไม่รีบ)'];
    let urgencyHtml = '<option value="">ตามคิว (ทั่วไป)</option>';
    urgencyArr.forEach(u => {
      const selected = (job.urgency === u || (u.includes('ด่วน') && /ด่วน/.test(job.urgency || '')) || (u.includes('รอได้') && /รอได้|ไม่รีบ/.test(job.urgency || ''))) ? 'selected' : '';
      urgencyHtml += `<option value="${u}" ${selected}>${u}</option>`;
    });

    let techOptionsHtml = '<option value="" data-email="" data-phone="" data-skills="" data-role="" data-active="0" data-completed="0" data-total="0">-- ยังไม่มอบหมายช่าง --</option>';

    if (techList.length > 0) {
      techOptionsHtml += `<optgroup label="👤 เจ้าหน้าที่ / ช่างประจำระบบ">`;
      techList.forEach(t => {
        if (!t || t.role === 'Admin' || (t.role !== 'Tech' && t.role !== 'AV')) return;
        const selected = (job.tech === t.name) ? 'selected' : '';
        const roleLabel = formatRoleName(t.role);
        const stats = getTechWorkload(t.name);
        const emailPart = t.email ? ` (${t.email} - ${roleLabel})` : ` (${roleLabel})`;
        const label = `${t.name}${emailPart} [ค้าง: ${stats.active} | รวม: ${stats.total}]`;
        techOptionsHtml += `<option value="${esc(t.name)}" data-email="${esc(t.email)}" data-role="${esc(roleLabel)}" data-phone="${esc(t.phone || '')}" data-skills="" data-active="${stats.active}" data-completed="${stats.completed}" data-total="${stats.total}" ${selected}>${esc(label)}</option>`;
      });
      techOptionsHtml += `</optgroup>`;
    }

    if (masterMechanics.length > 0) {
      techOptionsHtml += `<optgroup label="🔨 ช่างภายนอก / ผู้รับเหมา (Master Data)">`;
      masterMechanics.forEach(m => {
        const selected = (job.tech === m.name) ? 'selected' : '';
        const stats = getTechWorkload(m.name);
        const phonePart = m.phone ? ` (${m.phone}` : ' (';
        const skillPart = m.skills ? ` - ${m.skills})` : ')';
        const label = `${m.name}${phonePart}${skillPart} [ค้าง: ${stats.active} | รวม: ${stats.total}]`;
        techOptionsHtml += `<option value="${esc(m.name)}" data-email="" data-role="ช่างภายนอก / ผู้รับเหมา" data-phone="${esc(m.phone || '')}" data-skills="${esc(m.skills || '')}" data-active="${stats.active}" data-completed="${stats.completed}" data-total="${stats.total}" ${selected}>${esc(label)}</option>`;
      });
      techOptionsHtml += `</optgroup>`;
    }

    const formHtml = `
      <div class="text-left space-y-3.5 text-slate-800 mt-3 border-t pt-3">
        <div>
          <label class="block text-xs font-semibold mb-1.5 text-slate-700">ช่างที่รับผิดชอบ (ชื่อ, อีเมล/เบอร์โทร, ตำแหน่ง)</label>
          <select id="assignTechName" class="w-full p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-[#265D5A] outline-none text-xs bg-slate-50 font-medium">
            ${techOptionsHtml}
          </select>
        </div>
        
        <!-- ข้อมูลช่าง / สถิติงาน (Live Card จากรูป 2 & ข้อมูลสถิติ) -->
        <div id="techDetailCard" class="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs space-y-2 transition-all"></div>

        <div>
          <label class="block text-xs font-semibold mb-1.5 text-slate-700">ระดับความเร่งด่วน</label>
          <select id="assignUrgency" class="w-full p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-[#265D5A] outline-none text-xs bg-slate-50 font-medium">
            ${urgencyHtml}
          </select>
        </div>
      </div>
    `;

    const { value: formValues } = await Swal.fire({
      title: 'มอบหมายช่างซ่อม',
      html: formHtml,
      showCancelButton: true,
      confirmButtonText: '<i class="fa-solid fa-check mr-1"></i> ตกลง',
      confirmButtonColor: '#265D5A',
      cancelButtonText: 'ยกเลิก',
      cancelButtonColor: '#64748b',
      didOpen: () => {
        const select = document.getElementById('assignTechName');
        const card = document.getElementById('techDetailCard');
        if (!select || !card) return;

        function renderCard() {
          const opt = select.options[select.selectedIndex];
          if (!opt || !select.value) {
            card.innerHTML = `
              <div class="text-slate-400 text-center py-2 flex items-center justify-center gap-1.5 text-xs">
                <i class="fa-solid fa-circle-info text-slate-400"></i> เลือกช่างเพื่อดูข้อมูลเบอร์โทร ทักษะ และสถิติภาระงาน
              </div>`;
            return;
          }
          const role = opt.dataset.role || 'ช่าง';
          const email = opt.dataset.email || '';
          const phone = opt.dataset.phone || '';
          const skills = opt.dataset.skills || '';
          const active = opt.dataset.active || '0';
          const completed = opt.dataset.completed || '0';
          const total = opt.dataset.total || '0';

          card.innerHTML = `
            <div class="flex items-center justify-between pb-1.5 border-b border-slate-200">
              <span class="font-bold text-slate-800 text-xs flex items-center gap-1.5">
                <i class="fa-solid fa-user-gear text-[#265D5A]"></i> ${esc(select.value)}
              </span>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#265D5A]/10 text-[#265D5A] border border-[#265D5A]/20">
                ${esc(role)}
              </span>
            </div>
            <div class="grid grid-cols-2 gap-2 pt-1 text-slate-600 text-xs">
              ${email ? `<div><span class="text-slate-400">อีเมล:</span> <span class="font-medium text-slate-700">${esc(email)}</span></div>` : ''}
              <div><span class="text-slate-400">เบอร์โทร:</span> ${phone ? `<a href="tel:${esc(phone)}" class="text-blue-600 font-bold hover:underline">${esc(phone)} <i class="fa-solid fa-phone text-[10px] ml-0.5"></i></a>` : '<span class="text-slate-400">ไม่ระบุ</span>'}</div>
              ${skills ? `<div class="col-span-2"><span class="text-slate-400">ทักษะ/ความชำนาญ:</span> <span class="font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">${esc(skills)}</span></div>` : ''}
            </div>
            <div class="mt-2 pt-2 border-t border-slate-200 flex items-center justify-between text-[11px]">
              <div class="flex items-center gap-1 text-amber-700 font-medium">
                <i class="fa-solid fa-clock-rotate-left"></i> งานค้าง: <span class="font-bold text-amber-800 text-xs">${active}</span> งาน
              </div>
              <div class="flex items-center gap-1 text-emerald-700 font-medium">
                <i class="fa-solid fa-circle-check"></i> สำเร็จ: <span class="font-bold text-emerald-800 text-xs">${completed}</span> งาน
              </div>
              <div class="flex items-center gap-1 text-slate-700 font-medium">
                <i class="fa-solid fa-list-check"></i> รวม: <span class="font-bold text-slate-900 text-xs">${total}</span> งาน
              </div>
            </div>
          `;
        }
        select.addEventListener('change', renderCard);
        renderCard();
      },
      preConfirm: () => {
        const select = document.getElementById('assignTechName');
        const opt = select.options[select.selectedIndex];
        const techName = select.value;
        const techEmail = opt?.dataset?.email || '';
        const techPhone = opt?.dataset?.phone || '';
        const techSkills = opt?.dataset?.skills || '';
        const techRole = opt?.dataset?.role || '';
        const urgency = document.getElementById('assignUrgency').value;
        return { techName, techEmail, techPhone, techSkills, techRole, urgency };
      }
    });

    if (formValues) {
      const { techName, techEmail, techPhone, techSkills, techRole, urgency } = formValues;
      const targetDocId = docIdOf(job, jobId);
      const prevState = {
        tech: job.tech,
        status: job.status,
        assignedAt: job.assignedAt,
        step: job.step,
        group: job.group,
        urgency: job.urgency
      };

      let updateData = {
        techName: techName,
        techEmail: techEmail,
        techPhone: techPhone,
        techSkills: techSkills,
        techRole: techRole,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      if (techName && (!job.status || job.status === 'รอดำเนินการ' || job.status === 'รอมอบหมาย')) {
        updateData.status = 'มอบหมายช่างแล้ว';
        updateData.assignedAt = firebase.firestore.FieldValue.serverTimestamp();
      }
      if (urgency) updateData.urgency = urgency;

      try {
        await writeTicketPatch(targetDocId, updateData, 8000);
      } catch (err) {
        console.error('Firestore assignTech error:', err);
        Object.assign(job, prevState);
        return Swal.fire({
          icon: 'error',
          title: 'มอบหมายช่างไม่สำเร็จ',
          text: 'ไม่สามารถบันทึกลงฐานข้อมูลได้: ' + (err.message || err)
        });
      }

      // อัปเดตหน้าจอหลังจากบันทึก Firebase สำเร็จจริง
      job.tech = techName;
      if (updateData.status) {
        job.status = updateData.status;
        job.assignedAt = new Date();
        job.step = 1;
        job.group = 'progress';
      }
      if (urgency) job.urgency = urgency;
      open(jobId, true);

      const successMsg = techEmail ? `มอบหมายงานและส่งอีเมลแจ้ง ${esc(techName)} (${esc(techEmail)}) เรียบร้อยแล้ว` : (techName ? `มอบหมาย ${esc(techName)} เรียบร้อยแล้ว` : 'ยกเลิกการมอบหมายช่างสำเร็จ');
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: successMsg,
        showConfirmButton: false,
        timer: 2500,
        timerProgressBar: true
      });

      // 🚀 Background Sync: แจ้งเตือน + ซิงค์ Sheets + ส่งอีเมลช่าง
      const sheetMap = { 'building': 'Tasks', 'it': 'IT_Repairs', 'av': 'AV_Repairs', 'project': 'Facility_Projects' };
      const sheetName = sheetMap[job.type] || 'Tasks';

      if (techName && typeof NotificationHub !== 'undefined' && typeof NotificationHub.publish === 'function') {
        const assignMeta = getJobNotifMeta(job, techName, techEmail || '');
        NotificationHub.publish({
          ticketId: jobId,
          taskType: job.type || 'building',
          category: job.category || 'งานซ่อม',
          title: '👷 มอบหมายช่างรับผิดชอบงาน #' + jobId,
          body: (job.subject || job.title || 'งานซ่อม') + ' — มอบหมายให้: ' + techName,
          targetRoles: assignMeta.targetRoles,
          targetTechnician: techName,
          targetTechEmail: assignMeta.targetTechEmail,
          reporterName: job.reporter || job.reporterName || '',
          ticketReporterName: assignMeta.ticketReporterName,
          targetUserEmail: assignMeta.targetUserEmail,
          priority: assignMeta.priority,
          location: job.location || ''
        }).catch(() => { });
      }

      ResourceHubCore.api.post({
        action: 'edit_assignment',
        sheetName: sheetName,
        ticketId: jobId,
        rowIndex: job.originalIndex,
        technician: techName,
        technicianEmail: techEmail,
        technicianPhone: techPhone,
        reporter: job.reporter || job.reporterName || '',
        reporterEmail: job.reporterEmail || '',
        urgency: urgency
      }).catch(err => console.warn('Sync assignTech to Sheets error:', err));
    }
  }

  // ---------- ฟังก์ชันอนุมัติโครงการ (สำหรับผู้บริหาร / หัวหน้าช่าง / แอดมิน) ----------
  async function approveProject(jobId) {
    const role = getUserRole();
    if (!canApproveProject(role)) {
      Swal.fire('ไม่มีสิทธิ์', 'เฉพาะผู้บริหาร หัวหน้าช่าง (Supervisor) หรือผู้ดูแลระบบเท่านั้นที่สามารถอนุมัติโครงการได้', 'warning');
      return;
    }
    const allowClose = canCloseProject(role);
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    const closeCheckboxHtml = allowClose ? `
      <label class="flex items-start gap-2.5 p-3 rounded-xl bg-emerald-50/80 border border-emerald-200 cursor-pointer select-none">
        <input type="checkbox" id="apprCloseNow" class="mt-0.5 w-4 h-4 accent-emerald-600 rounded">
        <span class="text-xs text-emerald-950 leading-snug">
          <b class="block font-bold">อนุมัติและปิดโครงการทันที</b>
          <span class="text-[11px] text-emerald-700 font-normal">เลือกตัวเลือกนี้หากโครงการดำเนินการหรือจัดซื้อเสร็จสมบูรณ์แล้ว (ข้ามไปสถานะเสร็จสิ้น)</span>
        </span>
      </label>` : '';

    const { value: formValues } = await Swal.fire({
      title: 'อนุมัติโครงการ',
      html: `
        <div class="text-left space-y-3 mt-3 text-slate-800 text-xs md:text-sm">
          <div class="p-3 bg-violet-50 rounded-xl border border-violet-100">
            <span class="text-xs text-violet-700 font-semibold block mb-0.5">โครงการที่เสนอ:</span>
            <span class="font-bold text-slate-800 text-sm md:text-base">${esc(job.subject)}</span>
            <div class="text-[11px] text-slate-500 mt-1">ผู้เสนอ: ${esc(job.reporter)} (${esc(job.dept || '-')})</div>
          </div>
          <div>
            <label class="block font-semibold mb-1 text-slate-700">บันทึกความเห็นการอนุมัติ <span class="text-rose-500">*</span></label>
            <textarea id="apprNote" rows="3" class="w-full p-2.5 border border-slate-300 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none text-xs" placeholder="เช่น อนุมัติตามที่เสนอ ให้ฝ่ายอาคารเริ่มดำเนินงาน/จัดซื้อ..."></textarea>
          </div>
          <div>
            <label class="block font-semibold mb-1 text-slate-700">งบประมาณที่จัดสรร (บาท) <span class="text-slate-400 font-normal">[ถ้ามี]</span></label>
            <input type="number" id="apprBudget" class="w-full p-2.5 border border-slate-300 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none text-xs" placeholder="เช่น 50000" min="0">
          </div>
          ${closeCheckboxHtml}
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: '<i class="fa-solid fa-check mr-1"></i> ยืนยันอนุมัติโครงการ',
      cancelButtonText: 'ยกเลิก',
      confirmButtonColor: '#059669',
      cancelButtonColor: '#64748b',
      focusConfirm: false,
      preConfirm: () => {
        const note = (document.getElementById('apprNote')?.value || '').trim();
        const budget = (document.getElementById('apprBudget')?.value || '').trim();
        const closeNow = allowClose && Boolean(document.getElementById('apprCloseNow')?.checked);
        if (!note) {
          Swal.showValidationMessage('กรุณากรอกบันทึกความเห็นการอนุมัติ');
          return false;
        }
        return { note, budget, closeNow };
      }
    });

    if (!formValues) return;

    Swal.fire({ title: formValues.closeNow ? 'กำลังอนุมัติและปิดโครงการ...' : 'กำลังบันทึกการอนุมัติโครงการ...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    const roleKey = normalizeRoleKey(role);
    const defaultRoleTitle = roleKey === 'supervisor' ? 'หัวหน้าช่าง' : (roleKey === 'admin' ? 'ผู้ดูแลระบบ' : 'ผู้บริหาร');
    const approverName = ((typeof currentTeacher === 'string' && currentTeacher) || (localStorage.getItem('logged_teacher') || defaultRoleTitle)).trim();
    const approverEmail = ((typeof currentEmail === 'string' && currentEmail) || (localStorage.getItem('logged_email') || '')).trim();
    const approverDisplay = approverName + (approverEmail ? ` (${approverEmail})` : '');

    const newStatus = formValues.closeNow ? 'เสร็จสิ้น' : 'อนุมัติแล้ว';
    const targetDocId = docIdOf(job, jobId);
    const updatePayload = {
      status: newStatus,
      approvedBy: approverDisplay,
      approvalNote: formValues.note,
      allocatedBudget: formValues.budget || '',
      approvedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (formValues.closeNow) {
      updatePayload.closedBy = approverDisplay;
      updatePayload.closedAt = firebase.firestore.FieldValue.serverTimestamp();
      updatePayload.fixDetail = `[อนุมัติและปิดโครงการ] ${formValues.note}`;
      if (formValues.budget) updatePayload.cost = formValues.budget;
    }

    try {
      await writeTicketPatch(targetDocId, updatePayload, 8000);
    } catch (err) {
      console.error('Firestore approve project error:', err);
      Swal.close();
      return Swal.fire({
        icon: 'error',
        title: 'บันทึกผลอนุมัติไม่สำเร็จ',
        text: err && err.message ? err.message : 'ไม่สามารถติดต่อฐานข้อมูลได้ กรุณาลองใหม่อีกครั้ง',
        confirmButtonColor: '#265D5A'
      });
    }

    const liveProj = state.jobs.find(j => j.id === jobId || j.docId === targetDocId) || job;
    liveProj.docId = targetDocId;
    liveProj.status = newStatus;
    liveProj.approvedBy = approverDisplay;
    liveProj.approvalNote = formValues.note;
    liveProj.allocatedBudget = formValues.budget || '';
    liveProj.approvedAt = new Date();
    if (formValues.closeNow) {
      liveProj.step = 3;
      liveProj.group = 'done';
      liveProj.closedBy = approverDisplay;
      liveProj.closedAt = new Date();
      liveProj.fixDetail = updatePayload.fixDetail;
      if (formValues.budget) liveProj.cost = formValues.budget;
    } else {
      liveProj.step = 2;
      liveProj.group = 'progress';
    }
    await open(jobId);

    Swal.close();
    Swal.fire({
      icon: 'success',
      title: formValues.closeNow ? 'อนุมัติและปิดโครงการเรียบร้อยแล้ว!' : 'อนุมัติโครงการเรียบร้อยแล้ว!',
      timer: 1500,
      showConfirmButton: false
    });

    const approveMeta = getJobNotifMeta(job, approverName);
    publishCompletionNotifAndCleanOld(jobId, {
      ticketId: jobId,
      taskType: 'project',
      category: 'โครงการ',
      title: (formValues.closeNow ? '✅ อนุมัติและปิดโครงการแล้ว #' : '✅ โครงการได้รับการอนุมัติแล้ว #') + jobId,
      body: (job.subject || 'โครงการ') + (formValues.closeNow ? ' — อนุมัติและปิดโครงการโดย ' : ' — อนุมัติโดย ') + approverName,
      reporterName: job.reporter || job.reporterName || '',
      ticketReporterName: approveMeta.ticketReporterName,
      targetRoles: approveMeta.targetRoles,
      targetUserEmail: approveMeta.targetUserEmail,
      priority: approveMeta.priority
    });

    ResourceHubCore.api.post({
      action: 'update_adv_task',
      tabType: 'project',
      ticketId: jobId,
      rowIndex: job.originalIndex,
      status: newStatus,
      technician: approverName,
      reporter: approveMeta.ticketReporterName,
      reporterEmail: approveMeta.targetUserEmail,
      fixDetail: `${formValues.closeNow ? '[อนุมัติและปิดโครงการ]' : '[อนุมัติแล้ว]'} ${formValues.note}${formValues.budget ? ` (งบประมาณ: ${formValues.budget} บาท)` : ''}`,
      cost: formValues.budget || '',
      detail: `${formValues.closeNow ? '[อนุมัติและปิดโครงการ]' : '[อนุมัติแล้ว]'} ${formValues.note}${formValues.budget ? ` (งบประมาณ: ${formValues.budget} บาท)` : ''}`
    }).catch(sheetErr => console.warn('Sync approve to Sheet backup warning:', sheetErr));
  }

  // ---------- ฟังก์ชันไม่อนุมัติ / ส่งกลับแก้ไขโครงการ (สำหรับผู้บริหาร / หัวหน้าช่าง / แอดมิน) ----------
  async function rejectProject(jobId) {
    const role = getUserRole();
    if (!canApproveProject(role)) {
      Swal.fire('ไม่มีสิทธิ์', 'เฉพาะผู้บริหาร หัวหน้าช่าง (Supervisor) หรือผู้ดูแลระบบเท่านั้น', 'warning');
      return;
    }
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    const { value: formValues } = await Swal.fire({
      title: 'ไม่อนุมัติ / ส่งกลับแก้ไข',
      html: `
        <div class="text-left space-y-3 mt-3 text-slate-800 text-xs md:text-sm">
          <div class="p-3 bg-rose-50 rounded-xl border border-rose-100">
            <span class="text-xs text-rose-700 font-semibold block mb-0.5">โครงการ:</span>
            <span class="font-bold text-slate-800 text-sm md:text-base">${esc(job.subject)}</span>
          </div>
          <div>
            <label class="block font-semibold mb-1 text-rose-700">เหตุผลที่ไม่อนุมัติ หรือข้อเสนอแนะให้แก้ไข <span class="text-rose-500">*</span></label>
            <textarea id="rejNote" rows="3" class="w-full p-2.5 border border-rose-300 rounded-xl focus:ring-2 focus:ring-rose-500 outline-none text-xs" placeholder="ระบุเหตุผล เช่น เกินงบประมาณที่กำหนด, ขอให้ปรับแก้ขอบเขตงานและเสนอใหม่..."></textarea>
          </div>
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: '<i class="fa-solid fa-ban mr-1"></i> ยืนยันไม่อนุมัติ',
      cancelButtonText: 'ยกเลิก',
      confirmButtonColor: '#e11d48',
      cancelButtonColor: '#64748b',
      focusConfirm: false,
      preConfirm: () => {
        const note = (document.getElementById('rejNote')?.value || '').trim();
        if (!note) {
          Swal.showValidationMessage('กรุณาระบุเหตุผล');
          return false;
        }
        return { note };
      }
    });

    if (!formValues) return;

    const rejRoleKey = normalizeRoleKey(role);
    const rejDefaultTitle = rejRoleKey === 'supervisor' ? 'หัวหน้าช่าง' : (rejRoleKey === 'admin' ? 'ผู้ดูแลระบบ' : 'ผู้บริหาร');
    const rejectorName = ((typeof currentTeacher === 'string' && currentTeacher) || (localStorage.getItem('logged_teacher') || rejDefaultTitle)).trim();

    const targetDocId = docIdOf(job, jobId);
    const updatePayload = {
      status: 'ไม่อนุมัติ',
      approvalNote: formValues.note,
      rejectedBy: rejectorName,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };

    Swal.fire({
      title: 'กำลังบันทึกผลการพิจารณา...',
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });

    try {
      await writeTicketPatch(targetDocId, updatePayload, 8000);
    } catch (err) {
      console.error('Firestore reject project error:', err);
      Swal.close();
      return Swal.fire({
        icon: 'error',
        title: 'บันทึกผลพิจารณาไม่สำเร็จ',
        text: err && err.message ? err.message : 'ไม่สามารถติดต่อฐานข้อมูลได้ กรุณาลองใหม่อีกครั้ง',
        confirmButtonColor: '#265D5A'
      });
    }

    const liveRej = state.jobs.find(j => j.id === jobId || j.docId === targetDocId) || job;
    liveRej.docId = targetDocId;
    liveRej.status = 'ไม่อนุมัติ';
    liveRej.approvalNote = formValues.note;
    liveRej.rejectedBy = rejectorName;
    liveRej.step = 3;
    liveRej.group = 'done';
    await open(jobId);

    Swal.close();
    Swal.fire({
      toast: true,
      position: 'top-end',
      icon: 'info',
      title: 'บันทึกสถานะเรียบร้อย (ไม่อนุมัติ)',
      showConfirmButton: false,
      timer: 2000,
      timerProgressBar: true
    });

    const rejectMeta = getJobNotifMeta(job, rejectorName);
    publishCompletionNotifAndCleanOld(jobId, {
      ticketId: jobId,
      taskType: 'project',
      category: 'โครงการ',
      title: '⚠️ แจ้งผลการพิจารณาโครงการ #' + jobId,
      body: (job.subject || 'โครงการ') + ' — ' + formValues.note,
      reporterName: job.reporter || job.reporterName || '',
      ticketReporterName: rejectMeta.ticketReporterName,
      targetRoles: rejectMeta.targetRoles,
      targetUserEmail: rejectMeta.targetUserEmail,
      priority: rejectMeta.priority
    });

    ResourceHubCore.api.post({
      action: 'update_adv_task',
      tabType: 'project',
      ticketId: jobId,
      rowIndex: job.originalIndex,
      status: 'ไม่อนุมัติ',
      technician: rejectorName,
      reporter: rejectMeta.ticketReporterName,
      reporterEmail: rejectMeta.targetUserEmail,
      fixDetail: `[ไม่อนุมัติ] ${formValues.note}`,
      detail: `[ไม่อนุมัติ] ${formValues.note}`
    }).catch(sheetErr => console.warn('Sync reject to Sheet backup warning:', sheetErr));
  }

  // ---------- สะกิดเตือนช่างรับผิดชอบงานทาง LINE (Manual Ping) ----------
  async function pingTech(jobId, event) {
    if (event) event.stopPropagation();
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    if (!job.tech) {
      return Swal.fire('ไม่พบช่าง', 'งานนี้ยังไม่ได้มอบหมายช่างผู้รับผิดชอบ', 'info');
    }

    // Cooldown check (5 นาทีป้องกันการกดส่งซ้ำถี่เกินไป)
    if (job.lastPingedAt) {
      const pingMs = (job.lastPingedAt instanceof Date) ? job.lastPingedAt.getTime() : new Date(job.lastPingedAt).getTime();
      const diffMin = Math.floor((Date.now() - pingMs) / (1000 * 60));
      if (diffMin < 5) {
        return Swal.fire({
          icon: 'info',
          title: 'เพิ่งส่งแจ้งเตือนไปเมื่อสักครู่',
          text: `กรุณารออีก ${5 - diffMin} นาที เพื่อป้องกันการส่งข้อความซ้ำซ้อนเข้า LINE`
        });
      }
    }

    const assignDate = job.assignedAt || job.created;
    const elapsedDays = assignDate ? Math.floor((Date.now() - new Date(assignDate).getTime()) / (1000 * 60 * 60 * 24)) : 0;
    const isUrgent = /ด่วน/.test(job.urgency || '');

    const myName = (typeof currentTeacher === 'string' && currentTeacher) || localStorage.getItem('logged_teacher') || 'ผู้ดูแลระบบ';

    const confirm = await Swal.fire({
      title: 'สะกิดเตือนช่าง?',
      html: `ต้องการส่งข้อความเตือน <b>${esc(job.tech)}</b> ทาง LINE กลุ่มหลัก เพื่อให้เริ่มดำเนินงาน <b>#${job.id}</b> หรือไม่?`,
      icon: 'question',
      showCancelButton: true,
      confirmButtonColor: '#f59e0b',
      cancelButtonColor: '#64748b',
      confirmButtonText: '<i class="fa-solid fa-bell mr-1"></i> ส่งเตือนเข้า LINE',
      cancelButtonText: 'ยกเลิก'
    });

    if (!confirm.isConfirmed) return;

    // Toast แจ้งทันทีแบบ Optimistic
    Swal.fire({
      toast: true,
      position: 'top-end',
      icon: 'success',
      title: `ส่งข้อความเตือนช่าง ${esc(job.tech)} ทาง LINE เรียบร้อยแล้ว`,
      showConfirmButton: false,
      timer: 2500
    });

    // อัปเดต Firestore lastPingedAt
    const now = new Date();
    job.lastPingedAt = now;
    if (window.firestoreDb) {
      window.firestoreDb.collection('tickets').doc(job.docId || job.id).update({
        lastPingedAt: firebase.firestore.FieldValue.serverTimestamp()
      }).catch(e => console.warn('Update lastPingedAt error:', e));
    }

    const pingMeta = getJobNotifMeta(job);
    if (typeof NotificationHub !== 'undefined' && typeof NotificationHub.publish === 'function') {
      NotificationHub.publish({
        ticketId: job.id,
        taskType: job.type || 'building',
        category: job.category || 'งานซ่อม',
        title: `🔔 สะกิดเตือนงานค้าง #${job.id}`,
        body: `${job.subject || 'งานซ่อม'} — กรุณาคุณ ${job.tech} เข้าตรวจสอบและเริ่มดำเนินงาน`,
        targetRoles: pingMeta.targetRoles,
        targetTechnician: job.tech,
        targetTechEmail: pingMeta.targetTechEmail,
        reporterName: myName,
        ticketReporterName: pingMeta.ticketReporterName,
        targetUserEmail: pingMeta.targetUserEmail,
        priority: isUrgent ? 'urgent' : pingMeta.priority,
        location: job.location || ''
      }).catch(() => { });
    }

    // ยิง API หลังบ้าน Google Apps Script ให้ส่ง Flex Message เข้า LINE
    if (typeof ResourceHubCore !== 'undefined' && ResourceHubCore.api && ResourceHubCore.api.post) {
      ResourceHubCore.api.post({
        action: 'ping_technician',
        ticketId: job.id,
        subject: job.subject,
        technician: job.tech,
        technicianEmail: pingMeta.targetTechEmail,
        reporter: pingMeta.ticketReporterName,
        reporterEmail: pingMeta.targetUserEmail,
        urgency: job.urgency || 'ปกติ',
        pingedBy: myName,
        elapsedDays: elapsedDays,
        taskType: job.type || 'building'
      }).catch(err => console.warn('Ping technician API error:', err));
    }
  }

  function filterOverdueUnstarted() {
    state.overdueFilter = !state.overdueFilter;
    render();
  }

  // ---------- ช่างกดรับงานและเริ่มดำเนินงาน (Start Job) ----------
  async function startJob(jobId) {
    let job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    const { value: note, isConfirmed } = await Swal.fire({
      title: '🛠️ ยืนยันรับงานและเริ่มดำเนินงาน?',
      html: `
        <div class="text-left text-sm text-slate-600 mb-3 space-y-1">
          <p>ยืนยันการรับงานและเริ่มลงมือปฏิบัติงานสำหรับรายการนี้</p>
          <p class="text-xs text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-lg p-2.5">
            <i class="fa-solid fa-circle-info mr-1"></i>สถานะจะเปลี่ยนเป็น <b>"กำลังดำเนินการ"</b> ทันที เพื่อแจ้งให้ผู้แจ้งและระบบทราบ
          </p>
        </div>
        <textarea id="startJobNote" rows="2" class="w-full p-2.5 border border-slate-300 rounded-xl text-sm focus:ring-2 focus:ring-[#265D5A] outline-none" placeholder="ข้อความสั้นๆ ถึงผู้แจ้ง (ไม่บังคับ เช่น กำลังเข้าไปดูหน้างานครับ)"></textarea>
      `,
      showCancelButton: true,
      confirmButtonText: '<i class="fa-solid fa-play mr-1"></i> เริ่มดำเนินงาน',
      confirmButtonColor: '#265D5A',
      cancelButtonText: 'ยกเลิก',
      cancelButtonColor: '#64748b',
      preConfirm: () => {
        const el = document.getElementById('startJobNote');
        return el ? el.value.trim() : '';
      }
    });

    if (!isConfirmed) return;

    const myNameStr = typeof currentTeacher === 'string' ? currentTeacher.trim() : (localStorage.getItem('logged_teacher') || '').trim();
    const techName = job.tech || myNameStr || 'ช่างผู้รับผิดชอบ';
    const targetDocId = docIdOf(job, jobId);

    Swal.fire({
      title: 'กำลังเริ่มดำเนินงาน...',
      text: 'กำลังบันทึกข้อมูลลงระบบ',
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });

    // ⚡ 1. บันทึกสถานะลง Firestore ทันทีและ AWAIT ให้เสร็จสมบูรณ์
    // การันตีว่าข้อมูลถูกเซฟลงคลาวด์จริง รีเฟรชหน้าเว็บแล้วจะไม่เด้งกลับไปที่เดิม
    const updatePayload = {
      status: 'กำลังดำเนินการ',
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (note) updatePayload.fixDetail = note;

    try {
      await writeTicketPatch(targetDocId, updatePayload, 8000);
      console.log('✅ startJob saved to Firestore doc:', targetDocId);
    } catch (err) {
      console.error('Firestore startJob error:', err);
      Swal.close();
      return Swal.fire({
        icon: 'error',
        title: 'เริ่มดำเนินงานไม่สำเร็จ',
        text: err && err.message ? err.message : 'ไม่สามารถติดต่อฐานข้อมูลได้ กรุณาลองใหม่อีกครั้ง',
        confirmButtonColor: '#265D5A'
      });
    }

    // 2. อัปเดต State ในหน่วยความจำและรีเฟรชหน้าจอหลัง Firestore ยืนยันแล้ว
    job.docId = targetDocId;
    job.status = 'กำลังดำเนินการ';
    job.step = 2;
    job.group = 'progress';
    if (note) job.fixDetail = note;
    open(jobId);

    // ปิด Loading modal อย่างถูกต้อง แล้วแสดง Alert แจ้งเตือนสั้นๆ
    Swal.close();
    Swal.fire({
      icon: 'success',
      title: 'เริ่มดำเนินงานแล้ว!',
      timer: 1500,
      showConfirmButton: false
    });

    // 🚀 3. ทำงานในเบื้องหลัง: ส่งแชทแจ้งเตือน และซิงค์ Google Sheets
    (async () => {
      try {
        const startMeta = getJobNotifMeta(job, techName);
        // ส่งข้อความแจ้งเตือนเข้าห้องแชทของงานนั้น
        if (typeof FirebaseChat !== 'undefined' && FirebaseChat.send) {
          const chatMsg = note ? `🔧 ช่าง ${techName} เริ่มดำเนินการแล้ว: ${note}` : `🔧 ช่าง ${techName} เริ่มดำเนินงานแล้ว`;
          FirebaseChat.send(chatRoomOf(job, jobId), techName, 'tech', chatMsg, '', jobId, startMeta)
            .catch(chatErr => console.warn('Auto chat notification error:', chatErr));
        }

        // ยิง Real-time In-App Notification แจ้งเตือนผู้แจ้งและผู้เกี่ยวข้องว่าช่างเริ่มดำเนินงานแล้ว
        if (typeof NotificationHub !== 'undefined' && typeof NotificationHub.publish === 'function') {
          NotificationHub.publish({
            ticketId: jobId,
            taskType: job.type || 'building',
            category: job.category || 'งานซ่อม',
            title: '🔧 ช่างรับงานแล้ว #' + jobId,
            body: techName + ' กำลังดำเนินการซ่อม: ' + (job.subject || job.title || 'งานซ่อม'),
            reporterName: techName,
            ticketReporterName: startMeta.ticketReporterName,
            targetRoles: startMeta.targetRoles,
            targetTechnician: techName,
            targetTechEmail: startMeta.targetTechEmail,
            targetUserEmail: startMeta.targetUserEmail,
            priority: startMeta.priority
          });
        }

        // ซิงค์ Google Sheets ในเบื้องหลัง
        const sheetMap = { 'building': 'Tasks', 'it': 'IT_Repairs', 'av': 'AV_Repairs', 'project': 'Facility_Projects' };
        const sheetName = sheetMap[job.type] || 'Tasks';
        if (typeof ResourceHubCore !== 'undefined' && ResourceHubCore.api && ResourceHubCore.api.post) {
          await ResourceHubCore.api.post({
            action: 'update_task_status',
            sheetName: sheetName,
            ticketId: jobId,
            rowIndex: job.originalIndex,
            status: 'กำลังดำเนินการ',
            technician: techName,
            technicianEmail: startMeta.targetTechEmail,
            reporter: startMeta.ticketReporterName,
            reporterEmail: startMeta.targetUserEmail,
            fixDetail: note || ''
          });
        }
      } catch (err) {
        console.warn('Background startJob sync error:', err);
      }
    })();
  }

  // ---------- ช่างแจ้งความคืบหน้าระหว่างซ่อม (Update Progress) ----------
  async function updateProgress(jobId) {
    let job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    const { value: note, isConfirmed } = await Swal.fire({
      title: '💬 แจ้งความคืบหน้างาน',
      html: `
        <div class="text-left text-sm text-slate-600 mb-3 space-y-1">
          <p>บันทึกหรือทิ้งโน้ตอัปเดตความคืบหน้าให้ผู้แจ้งและทีมงานทราบ</p>
          <p class="text-xs text-slate-400">เช่น กำลังรออะไหล่ หรือ ดำเนินการแก้ไขระบบไฟเรียบร้อย กำลังทดสอบ</p>
        </div>
        <textarea id="progressNote" rows="3" class="w-full p-2.5 border border-slate-300 rounded-xl text-sm focus:ring-2 focus:ring-[#265D5A] outline-none" placeholder="ระบุความคืบหน้า...">${job.fixDetail || ''}</textarea>
      `,
      showCancelButton: true,
      confirmButtonText: '<i class="fa-solid fa-paper-plane mr-1"></i> บันทึกความคืบหน้า',
      confirmButtonColor: '#265D5A',
      cancelButtonText: 'ยกเลิก',
      cancelButtonColor: '#64748b',
      preConfirm: () => {
        const el = document.getElementById('progressNote');
        const val = el ? el.value.trim() : '';
        if (!val) {
          Swal.showValidationMessage('กรุณากรอกข้อความความคืบหน้า');
          return false;
        }
        return val;
      }
    });

    if (!isConfirmed || !note) return;

    const myNameStr = typeof currentTeacher === 'string' ? currentTeacher.trim() : (localStorage.getItem('logged_teacher') || '').trim();
    const techName = job.tech || myNameStr || 'ช่างผู้รับผิดชอบ';
    const targetDocId = docIdOf(job, jobId);

    Swal.fire({
      title: 'กำลังบันทึกความคืบหน้า...',
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });

    try {
      await writeTicketPatch(targetDocId, {
        fixDetail: note,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, 8000);
    } catch (err) {
      console.error('Firestore updateProgress error:', err);
      Swal.close();
      return Swal.fire({
        icon: 'error',
        title: 'บันทึกความคืบหน้าไม่สำเร็จ',
        text: err && err.message ? err.message : 'ไม่สามารถติดต่อฐานข้อมูลได้ กรุณาลองใหม่อีกครั้ง',
        confirmButtonColor: '#265D5A'
      });
    }

    job.docId = targetDocId;
    job.fixDetail = note;
    open(jobId);

    Swal.close();
    Swal.fire({
      toast: true,
      position: 'top-end',
      icon: 'success',
      title: 'บันทึกความคืบหน้าแล้ว',
      showConfirmButton: false,
      timer: 2000,
      timerProgressBar: true
    });

    // 🚀 Background Sync (Chat + Sheet Backup)
    const tasks = [];
    const progressMeta = getJobNotifMeta(job, techName);
    if (typeof FirebaseChat !== 'undefined' && FirebaseChat.send) {
      tasks.push(
        FirebaseChat.send(chatRoomOf(job, jobId), techName, 'tech', `📢 แจ้งความคืบหน้า: ${note}`, '', jobId, progressMeta)
          .catch(e => console.warn('Chat notify error:', e))
      );
    }

    const sheetMap = { 'building': 'Tasks', 'it': 'IT_Repairs', 'av': 'AV_Repairs', 'project': 'Facility_Projects' };
    const sheetName = sheetMap[job.type] || 'Tasks';
    tasks.push(
      ResourceHubCore.api.post({
        action: 'append_task_details',
        sheetName: sheetName,
        rowIndex: job.originalIndex,
        newDetails: note
      }).catch(err => console.warn('Sync progress note to Sheets error:', err))
    );

    Promise.all(tasks).catch(err => console.error('Background updateProgress sync error:', err));
  }

  function renderChatMessages(messages) {
    clearTimeout(window._chatLoadingTimer);
    const box = $('track-chat-messages');
    if (!box) return;

    // 🛡️ กรองเฉพาะข้อความที่เป็นของงานนี้จริงๆ (ไม่เอาข้อความเก่าที่ค้างมาจากงานเดิมที่เคยถูกลบไปแล้ว)
    const job = state.jobs.find(j => j.id === currentChatTicketId);
    let validMessages = messages || [];
    if (job && job.created && !job.chatId) {
      const jobCreatedMs = job.created.getTime() - (5 * 60 * 1000); // เผื่อความคลาดเคลื่อนเวลา 5 นาที
      validMessages = (messages || []).filter(msg => {
        let msgMs = 0;
        if (msg.timestamp) {
          try {
            if (typeof msg.timestamp.toMillis === 'function') msgMs = msg.timestamp.toMillis();
            else if (typeof msg.timestamp.toDate === 'function') msgMs = msg.timestamp.toDate().getTime();
            else if (msg.timestamp.seconds) msgMs = msg.timestamp.seconds * 1000;
            else if (msg.timestamp instanceof Date) msgMs = msg.timestamp.getTime();
            else { const d = new Date(msg.timestamp); if (!isNaN(d)) msgMs = d.getTime(); }
          } catch (e) { }
        } else if (msg.localTimestamp) {
          msgMs = msg.localTimestamp;
        }
        // ข้อความต้องถูกส่งหลังเวลาสร้างงานเท่านั้น ไม่เอาข้อความตกค้างจากงานเก่า
        return msgMs === 0 || msgMs >= jobCreatedMs;
      });

      // หากพบว่ามีข้อความตกค้างจากงานเดิม ให้ล้างข้อความตกค้างออกจาก Firestore อัตโนมัติ
      const staleMessages = (messages || []).filter(m => !validMessages.includes(m));
      if (staleMessages.length > 0 && window.firestoreDb && currentChatTicketId) {
        (async () => {
          try {
            const b = window.firestoreDb.batch();
            staleMessages.forEach(m => {
              if (m.id) {
                b.delete(window.firestoreDb.collection('chats').doc(currentChatRoomId || currentChatTicketId).collection('messages').doc(m.id));
              }
            });
            await b.commit();
            console.log(`[ChatCleanup] Purged ${staleMessages.length} orphaned messages from #${currentChatTicketId}`);
          } catch (err) {
            console.warn('[ChatCleanup] Error purging stale messages:', err);
          }
        })();
      }
    }

    if (!validMessages || validMessages.length === 0) {
      box.innerHTML = `
        <div class="text-center text-slate-400 text-xs mt-12 py-6 border border-dashed border-slate-200 rounded-2xl mx-4 bg-white/60">
          <i class="fa-regular fa-comments text-2xl text-slate-300 mb-2 block"></i>
          <span class="font-medium text-slate-600">ยังไม่มีข้อความสนทนาในงาน #${currentChatTicketId || ''}</span>
          <p class="text-[11px] text-slate-400 mt-1">เริ่มพิมพ์ข้อความสอบถามช่างหรือผู้แจ้งได้เลยครับ</p>
        </div>
      `;
      return;
    }

    const uRole = getUserRole();
    let myName = ((typeof currentTeacher === 'string' && currentTeacher) ? currentTeacher : (currentTeacher?.name || '')).trim();
    if (!myName) {
      if (uRole === 'Executive') myName = 'ผู้บริหาร';
      else if (uRole === 'Admin') myName = 'Admin';
      else myName = 'Unknown';
    }

    box.innerHTML = validMessages.map(msg => {
      const isMe = msg.senderName === myName;
      let time = 'เมื่อสักครู่';
      if (msg.timestamp) {
        try {
          if (typeof msg.timestamp.toDate === 'function') {
            time = msg.timestamp.toDate().toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) + ' น.';
          } else if (msg.timestamp instanceof Date) {
            time = msg.timestamp.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) + ' น.';
          } else {
            const d = new Date(msg.timestamp);
            if (!isNaN(d)) time = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) + ' น.';
          }
        } catch (e) {
          time = 'เมื่อสักครู่';
        }
      } else if (msg.localTimestamp) {
        time = new Date(msg.localTimestamp).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) + ' น.';
      }

      const roleColor = (msg.role === 'admin' || msg.role === 'tech') ? 'text-[#265D5A]' : (msg.role === 'executive' ? 'text-violet-700 font-bold' : 'text-slate-500');

      let attachmentHtml = '';
      if (msg.attachmentUrl && isUrl(msg.attachmentUrl)) {
        attachmentHtml = `<div class="mt-2"><img src="${driveThumb(msg.attachmentUrl)}" data-url="${esc(msg.attachmentUrl)}" onclick="showImageModal(this.dataset.url)" class="rounded-lg max-w-full h-auto max-h-40 object-cover cursor-pointer hover:opacity-90 border"></div>`;
      }

      if (isMe) {
        return `
        <div class="flex flex-col items-end w-full">
          <div class="text-[10px] text-slate-400 mb-1 mr-1">ฉัน · ${time}</div>
          <div class="bg-blue-600 text-white rounded-2xl rounded-tr-sm px-4 py-2.5 max-w-[85%] shadow-sm">
            <div class="text-sm whitespace-pre-wrap">${esc(msg.message)}</div>
            ${attachmentHtml}
          </div>
        </div>`;
      } else {
        return `
        <div class="flex flex-col items-start w-full">
          <div class="text-[10px] ${roleColor} font-medium mb-1 ml-1">${esc(msg.senderName)} · ${time}</div>
          <div class="bg-white border border-slate-200 text-slate-700 rounded-2xl rounded-tl-sm px-4 py-2.5 max-w-[85%] shadow-sm">
            <div class="text-sm whitespace-pre-wrap">${esc(msg.message)}</div>
            ${attachmentHtml}
          </div>
        </div>`;
      }
    }).join('');

    // Auto scroll to bottom
    setTimeout(() => { box.scrollTop = box.scrollHeight; }, 100);
  }

  // งานที่ถือว่า "ปิดแล้ว" -> เสร็จสิ้น/ปิดงาน (done) และ ยกเลิก/ไม่อนุมัติ (cancel) = อ่านแชทได้อย่างเดียว
  function isClosedJob(job) {
    return !!job && (job.group === 'done' || job.group === 'cancel');
  }

  // รหัสห้องแชทของงาน: ใช้ chatId (ไม่ซ้ำ) ถ้ามี ไม่งั้น fallback เป็นรหัสงานเดิม (งานเก่า)
  function chatRoomOf(job, fallbackId) {
    return (job && job.chatId) || (job && job.docId) || fallbackId || '';
  }

  // เวลา (ms) ของข้อความแชท
  function chatMsgMs(msg) {
    if (!msg) return 0;
    try {
      const ts = msg.timestamp;
      if (ts) {
        if (typeof ts.toMillis === 'function') return ts.toMillis();
        if (typeof ts.toDate === 'function') return ts.toDate().getTime();
        if (ts.seconds) return ts.seconds * 1000;
        if (ts instanceof Date) return ts.getTime();
        const d = new Date(ts);
        if (!isNaN(d)) return d.getTime();
      }
    } catch (e) { }
    return msg.localTimestamp || 0;
  }

  // ลบข้อความแชททั้งหมดของห้อง (chats/{roomId}/messages)
  async function purgeChat(roomId) {
    if (!roomId || !window.firestoreDb) return 0;
    const snap = await window.firestoreDb.collection('chats').doc(roomId).collection('messages').get();
    if (snap.empty) return 0;
    const docs = snap.docs;
    for (let i = 0; i < docs.length; i += 450) {
      const b = window.firestoreDb.batch();
      docs.slice(i, i + 450).forEach(d => b.delete(d.ref));
      await b.commit();
    }
    return docs.length;
  }

  // ย้ายแชทของงานเก่า (ห้องแชทตามรหัสงาน) ไปห้องใหม่ที่มี chatId ไม่ซ้ำ
  // chatId กำหนดแบบตายตัว = {รหัสงาน}_{เวลาสร้างงาน} จึงปลอดภัยแม้หลายเครื่องเปิดพร้อมกัน (เขียนทับ doc เดิม)
  // ข้อความที่ส่งก่อนเวลาสร้างงาน (ตกค้างจากงานเก่าที่รหัสซ้ำ) จะไม่ถูกย้ายและถูกลบทิ้ง
  const migratingChats = new Set();
  async function migrateLegacyChat(job) {
    if (!job || job.chatId || !window.firestoreDb) return;
    const legacyId = job.docId || job.id;
    if (!legacyId || !job.created || isNaN(job.created) || migratingChats.has(legacyId)) return;
    migratingChats.add(legacyId);
    try {
      const db = window.firestoreDb;
      const createdMs = job.created.getTime();
      const newChatId = `${legacyId}_${createdMs}`;
      const floorMs = createdMs - 5 * 60 * 1000;

      const oldSnap = await db.collection('chats').doc(legacyId).collection('messages').get();
      const valid = oldSnap.docs.filter(d => { const ms = chatMsgMs(d.data()); return ms === 0 || ms >= floorMs; });

      const newRef = db.collection('chats').doc(newChatId).collection('messages');
      for (let i = 0; i < valid.length; i += 450) {
        const b = db.batch();
        valid.slice(i, i + 450).forEach(d => b.set(newRef.doc(d.id), d.data()));
        await b.commit();
      }

      // ผูก chatId เข้ากับงาน (ถ้าสำเร็จ snapshot จะรีเฟรชแล้วสลับไปฟังห้องใหม่เอง)
      await db.collection('tickets').doc(legacyId).update({ chatId: newChatId });

      // ล้างห้องเก่า
      for (let i = 0; i < oldSnap.docs.length; i += 450) {
        const b = db.batch();
        oldSnap.docs.slice(i, i + 450).forEach(d => b.delete(d.ref));
        await b.commit();
      }
      console.log(`[ChatMigrate] #${legacyId} -> ${newChatId} (moved ${valid.length}, dropped ${oldSnap.size - valid.length})`);
    } catch (err) {
      console.warn('[ChatMigrate] error:', err);
    }
  }

  // ฟังก์ชันล้างประวัติแชท (สำหรับ Admin / Tech ล้างข้อความกรณีทดสอบระบบ)  // ฟังก์ชันล้างประวัติแชท (สำหรับ Admin / Tech ล้างข้อความกรณีทดสอบระบบ)
  async function clearChatHistory(ticketId) {
    const targetId = ticketId || currentChatRoomId || currentChatTicketId;
    if (!targetId) return;
    const role = getUserRole();
    if (role !== 'Admin' && role !== 'Supervisor' && role !== 'Tech' && role !== 'AV') {
      return Swal.fire('ไม่มีสิทธิ์', 'เฉพาะช่างหรือผู้ดูแลระบบเท่านั้นที่สามารถล้างแชทได้', 'warning');
    }
    const confirm = await Swal.fire({
      title: 'ล้างประวัติการสนทนา?',
      text: `ต้องการลบข้อความแชททั้งหมดในงาน #${currentChatTicketId || targetId} หรือไม่?`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'ล้างข้อความ',
      confirmButtonColor: '#e11d48',
      cancelButtonText: 'ยกเลิก'
    });
    if (!confirm.isConfirmed) return;

    try {
      if (window.firestoreDb) {
        const snap = await window.firestoreDb.collection('chats').doc(targetId).collection('messages').get();
        if (!snap.empty) {
          const b = window.firestoreDb.batch();
          snap.forEach(doc => b.delete(doc.ref));
          await b.commit();
        }
      }
      renderChatMessages([]);
      Swal.fire({ toast: true, position: 'top-end', icon: 'success', title: 'ล้างข้อความแชทเรียบร้อยแล้ว', timer: 2000, showConfirmButton: false });
    } catch (err) {
      Swal.fire('ข้อผิดพลาด', err.message, 'error');
    }
  }

  async function submitChat(e) {
    e.preventDefault();
    if (!currentChatTicketId || !FirebaseChat) return;

    // งานที่ปิดแล้วเป็นแบบอ่านอย่างเดียว
    const chatJob = state.jobs.find(j => j.id === currentChatTicketId);
    if (isClosedJob(chatJob)) {
      return alertBox('info', 'งานนี้ปิดแล้ว', 'ดูประวัติแชทย้อนหลังได้อย่างเดียวครับ');
    }

    const input = $('track-chat-input');
    const msg = input.value.trim();
    if (!msg && !currentChatImageFile) return;

    const uRole = getUserRole();
    let senderName = ((typeof currentTeacher === 'string' && currentTeacher) ? currentTeacher : (currentTeacher?.name || '')).trim();
    if (!senderName) {
      if (uRole === 'Executive') senderName = 'ผู้บริหาร';
      else if (uRole === 'Admin') senderName = 'Admin';
      else senderName = 'ผู้ใช้งาน';
    }
    const role = uRole === 'Admin' ? 'admin' : (uRole === 'Executive' ? 'executive' : (uRole === 'Tech' || uRole === 'AV' ? 'tech' : 'user'));
    const targetTicketId = currentChatTicketId;
    const targetRoomId = currentChatRoomId || currentChatTicketId;

    const chatMeta = getJobNotifMeta(chatJob);

    // ⚡ ข้อความธรรมดา (ไม่มีรูป): ล้าง input ทันทีแบบ Instant ส่งในเบื้องหลัง ไม่มีแลค
    if (!currentChatImageFile) {
      input.value = '';
      input.focus();
      try {
        await FirebaseChat.send(targetRoomId, senderName, role, msg, '', targetTicketId, chatMeta);
      } catch (err) {
        console.error('Send chat error:', err);
        input.value = msg;
        alertBox('error', 'ส่งข้อความไม่สำเร็จ', err.message);
      }
      return;
    }

    // มีรูปแนบ: แสดงไอคอนกำลังอัปโหลดรูป
    const btn = $('track-chat-submit');
    const originalContent = btn.innerHTML;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    btn.disabled = true;
    input.disabled = true;

    try {
      let attachmentUrl = '';
      const fileFn = typeof readFile === 'function' ? readFile : (window.readFile || null);
      if (!fileFn) throw new Error('ไม่พบฟังก์ชันสำหรับอ่านไฟล์ (readFile)');
      const fileData = await fileFn(currentChatImageFile);
      if (fileData) {
        const res = await ResourceHubCore.api.post({ action: 'upload_chat_image', file: fileData, ticketId: targetTicketId });
        if (res && res.fileUrl) attachmentUrl = res.fileUrl;
      }

      await FirebaseChat.send(targetRoomId, senderName, role, msg, attachmentUrl, targetTicketId, chatMeta);
      input.value = '';
      clearChatImage();

    } catch (err) {
      console.error(err);
      alertBox('error', 'ส่งข้อความไม่สำเร็จ', err.message);
    } finally {
      btn.innerHTML = originalContent;
      btn.disabled = false;
      input.disabled = false;
      input.focus();
    }
  }

  function previewChatImage(input) {
    const file = input.files[0];
    if (!file) return clearChatImage();

    currentChatImageFile = file;
    const reader = new FileReader();
    reader.onload = e => {
      $('track-chat-preview-img').src = e.target.result;
      $('track-chat-preview').classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  }

  function clearChatImage() {
    currentChatImageFile = null;
    if ($('track-chat-image')) $('track-chat-image').value = '';
    if ($('track-chat-preview')) $('track-chat-preview').classList.add('hidden');
    if ($('track-chat-preview-img')) $('track-chat-preview-img').src = '';
  }




  // ---------- ย้ายข้อมูลจาก Sheet (ยกเลิกการดึงจาก Google Sheets แล้ว ระบบทำงานบน Firebase 100%) ----------
  async function migrateFromSheets(silent = false) {
    if (!silent) {
      Swal.fire({
        icon: 'info',
        title: 'ระบบใช้ Firebase 100%',
        text: 'ปัจจุบันระบบเชื่อมต่อและจัดเก็บข้อมูลบน Firebase Firestore โดยตรง ไม่จำเป็นต้องดึงจาก Sheet อีกต่อไป',
        confirmButtonColor: '#265D5A'
      });
    }
  }

  // ---------- จัดลำดับเลขคิวใหม่ / รีเซ็ตตัวนับคิว (Re-index & Reset Queue) ----------
  async function reindexTickets(manual = false) {
    const role = getUserRole();
    if (manual) {
      if (role !== 'Admin' && role !== 'Supervisor') {
        Swal.fire({
          icon: 'warning',
          title: 'ไม่มีสิทธิ์จัดลำดับเลขคิว',
          text: 'เฉพาะระดับผู้ดูแลระบบ (Admin) หรือหัวหน้างาน (Supervisor) เท่านั้น'
        });
        return;
      }

      const actionChoice = await Swal.fire({
        title: 'จัดการคิวงานและตัวนับระบบ',
        html: `
          <div class="text-left text-xs md:text-sm text-slate-600 space-y-3">
            <p>เลือกคำสั่งจัดการลำดับเลขคิวที่ต้องการ:</p>
            <div class="space-y-2">
              <label class="flex items-start gap-2.5 p-3 rounded-xl border border-emerald-200 bg-emerald-50/50 cursor-pointer hover:bg-emerald-50">
                <input type="radio" name="reindex_action" value="reindex" checked class="mt-1 text-emerald-600">
                <div>
                  <div class="font-bold text-slate-800">1. จัดลำดับเลขคิวใหม่ตามงานจริง (01 - 300)</div>
                  <div class="text-xs text-slate-500 mt-0.5">เรียงลำดับงานตามวันที่สร้างจริง (งานเก่าสุด = 01) และตั้งตัวนับระบบให้รันต่อจากงานล่าสุด</div>
                </div>
              </label>
              <label class="flex items-start gap-2.5 p-3 rounded-xl border border-amber-200 bg-amber-50/50 cursor-pointer hover:bg-amber-50">
                <input type="radio" name="reindex_action" value="reset_counter" class="mt-1 text-amber-600">
                <div>
                  <div class="font-bold text-slate-800">2. รีเซ็ตตัวนับคิวระบบเป็น 01 (ล้างรอบคิว)</div>
                  <div class="text-xs text-slate-500 mt-0.5">คงงานเดิมไว้ แต่รีเซ็ตตัวนับเพื่อให้งานที่ส่งเข้ามาใหม่เริ่มนับจาก 01 อีกครั้ง</div>
                </div>
              </label>
            </div>
            <p class="text-slate-400 text-xs mt-2">* หมายเหตุ: ระบบปกติเมื่อส่งงานเข้ามาและมีการลบงาน เลขคิวจะไม่ดันหรือเลื่อน จะรันต่อเนื่องอัตโนมัติ</p>
          </div>
        `,
        icon: 'question',
        showCancelButton: true,
        confirmButtonColor: '#265D5A',
        cancelButtonColor: '#64748b',
        confirmButtonText: 'ดำเนินการ',
        cancelButtonText: 'ยกเลิก',
        preConfirm: () => {
          const selected = document.querySelector('input[name="reindex_action"]:checked');
          return selected ? selected.value : 'reindex';
        }
      });

      if (!actionChoice.isConfirmed) return;

      // กรณีเลือกรีเซ็ตเฉพาะตัวนับคิว
      if (actionChoice.value === 'reset_counter') {
        try {
          if (window.firestoreDb) {
            await window.firestoreDb.collection('system_counters').doc('tickets').set({
              building: 0,
              it: 0,
              av: 0,
              project: 0
            });
          }
          Swal.fire({
            icon: 'success',
            title: 'รีเซ็ตตัวนับคิวเรียบร้อย',
            text: 'ตัวนับคิวทุกประเภทถูกรีเซ็ตเป็น 01 แล้ว งานใหม่ที่ส่งเข้ามาถัดไปจะเริ่มนับที่ 01',
            confirmButtonColor: '#265D5A'
          });
          return;
        } catch (err) {
          Swal.fire('เกิดข้อผิดพลาด', 'ไม่สามารถรีเซ็ตตัวนับได้: ' + err.message, 'error');
          return;
        }
      }
    }

    if (!window.firestoreDb) {
      if (manual) Swal.fire('เกิดข้อผิดพลาด', 'ยังไม่ได้เชื่อมต่อฐานข้อมูล Firebase', 'error');
      return;
    }

    state.reindexing = true;
    if (manual) {
      Swal.fire({
        title: 'กำลังจัดลำดับเลขคิวใหม่...',
        html: 'กำลังตรวจสอบและจัดเรียงข้อมูลตามวันที่สร้าง...',
        allowOutsideClick: false,
        didOpen: () => Swal.showLoading()
      });
    }

    try {
      const snap = await window.firestoreDb.collection('tickets').get();
      if (snap.empty) {
        state.reindexing = false;
        if (manual) Swal.fire('สำเร็จ', 'ไม่พบรายการงานในระบบ', 'info');
        return;
      }

      // Helper แปลง Timestamp/Date เป็น ms
      const getTsMs = (val) => {
        if (!val) return 0;
        if (typeof val.toMillis === 'function') return val.toMillis();
        if (val.seconds) return val.seconds * 1000 + (val.nanoseconds || 0) / 1e6;
        if (val instanceof Date) return val.getTime();
        const d = new Date(val);
        return isNaN(d) ? 0 : d.getTime();
      };

      const fmtSeq = (n) => (n < 100 ? String(n).padStart(2, '0') : String(n));

      // แยกตามประเภทงาน
      const groups = {
        building: [],
        it: [],
        av: [],
        project: []
      };

      snap.forEach(doc => {
        const d = doc.data() || {};
        let cat = (d.type || '').toLowerCase();
        const tid = d.ticketId || doc.id || '';
        if (cat === 'it' || tid.startsWith('IT-')) cat = 'it';
        else if (cat === 'av' || tid.startsWith('AV-')) cat = 'av';
        else if (cat === 'project' || tid.startsWith('PRJ-')) cat = 'project';
        else cat = 'building';

        groups[cat].push({
          oldId: doc.id,
          data: d,
          ts: getTsMs(d.createdAt)
        });
      });

      const prefixes = { building: 'BLD', it: 'IT', av: 'AV', project: 'PRJ' };
      const tasks = [];
      const finalCounters = {};

      Object.keys(groups).forEach(cat => {
        const list = groups[cat];
        // เรียงจากงานที่สร้างเก่าที่สุด -> ใหม่ที่สุด
        list.sort((a, b) => a.ts - b.ts);

        list.forEach((item, idx) => {
          const seq = idx + 1;
          const targetId = `${prefixes[cat]}-${fmtSeq(seq)}`;
          tasks.push({
            oldId: item.oldId,
            targetId: targetId,
            cat: cat,
            data: {
              ...item.data,
              ticketId: targetId,
              type: cat,
              updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            }
          });
        });

        // กำหนดค่า counter ล่าสุดของหมวดนี้ ให้เท่ากับจำนวนงานที่รันล่าสุด
        finalCounters[cat] = list.length;
      });

      // กรองเฉพาะรายการที่ต้องเปลี่ยน ID
      const changes = tasks.filter(t => t.oldId !== t.targetId);

      if (changes.length > 0) {
        if (manual) {
          Swal.update({
            html: `พบรายการที่ต้องเปลี่ยนรหัส ${changes.length} รายการ<br>กำลังโอนย้ายข้อมูลและประวัติแชท...`
          });
        }

        for (const ch of changes) {
          // 1. คัดลอกข้อความแชท (chats/{oldId}/messages -> chats/{targetId}/messages)
          try {
            const oldChatRef = window.firestoreDb.collection('chats').doc(ch.oldId).collection('messages');
            const chatSnap = (ch.data && ch.data.chatId) ? { empty: true } : await oldChatRef.get(); // งานที่มี chatId ไม่ต้องย้ายแชท
            if (!chatSnap.empty) {
              const chatBatch = window.firestoreDb.batch();
              const newChatRef = window.firestoreDb.collection('chats').doc(ch.targetId).collection('messages');
              chatSnap.forEach(msgDoc => {
                chatBatch.set(newChatRef.doc(msgDoc.id), msgDoc.data());
                chatBatch.delete(msgDoc.ref);
              });
              await chatBatch.commit();
            }
          } catch (chatErr) {
            console.warn(`Chat migration warn (${ch.oldId} -> ${ch.targetId}):`, chatErr);
          }

          // 2. บันทึก Ticket ด้วย ID ใหม่
          await window.firestoreDb.collection('tickets').doc(ch.targetId).set(ch.data);

          // 3. ลบ ID เก่า ถ้าไม่ได้เป็น targetId ของงานอื่น
          const willBeTarget = tasks.some(other => other.targetId === ch.oldId);
          if (!willBeTarget) {
            await window.firestoreDb.collection('tickets').doc(ch.oldId).delete();
          }
        }

        // ลบ ID เก่าที่เหลือ
        for (const ch of changes) {
          const isTarget = tasks.some(t => t.targetId === ch.oldId);
          if (!isTarget) {
            try {
              await window.firestoreDb.collection('tickets').doc(ch.oldId).delete();
            } catch (_) { }
          }
        }
      }

      // บันทึกตัวนับล่าสุดลง system_counters/tickets
      await window.firestoreDb.collection('system_counters').doc('tickets').set(finalCounters, { merge: true });

      state.reindexing = false;
      state.loaded = false;
      await load(true);

      if (manual) {
        Swal.fire({
          icon: 'success',
          title: 'จัดลำดับเลขคิวสำเร็จ!',
          html: `
            <div class="text-left text-sm text-slate-700 space-y-1">
              <div>จัดระเบียบคิวงานเรียบร้อยแล้วทั้งหมด <b>${tasks.length}</b> รายการ</div>
              <div class="text-xs text-slate-500 mt-2">ตัวนับคิวงานปัจจุบัน (รันต่อเนื่อง):</div>
              <div class="grid grid-cols-2 gap-2 text-xs bg-slate-50 p-2.5 rounded-xl border mt-1">
                <div>🏢 ซ่อมอาคาร: <b>BLD-${fmtSeq(finalCounters.building || 0)}</b></div>
                <div>💻 ซ่อมไอที: <b>IT-${fmtSeq(finalCounters.it || 0)}</b></div>
                <div>📷 โสตทัศนูปกรณ์: <b>AV-${fmtSeq(finalCounters.av || 0)}</b></div>
                <div>📋 โครงการ: <b>PRJ-${fmtSeq(finalCounters.project || 0)}</b></div>
              </div>
            </div>
          `,
          confirmButtonColor: '#265D5A'
        });
      } else {
        console.log(`[AutoReindex] Successfully re-indexed ${changes.length} tickets to short IDs.`);
      }

    } catch (err) {
      console.error('Reindex error:', err);
      state.reindexing = false;
      if (manual) {
        Swal.fire({ icon: 'error', title: 'จัดลำดับไม่สำเร็จ', text: err.message, confirmButtonColor: '#e11d48' });
      }
    }
  }

  // ตัวกระตุ้น Silent Auto-Sync เบื้องหลัง (ยกเลิกแล้ว - ระบบทำงานบน Firebase 100%)
  function triggerSilentAutoSync() {
    // Disabled: 100% Firebase - no background Sheet sync needed
  }

  // ---------- Actions ----------
  return {
    load,
    open,
    pingTech,
    filterOverdueUnstarted,
    startJob,
    updateProgress,
    deleteJob,
    toggleArchive,
    toggleRead,
    openSnooze,
    toggleArchived,
    assignTech,
    closeJob,
    closeProject: jobId => closeJob(jobId),
    approveProject,
    rejectProject,
    submitChat,
    previewChatImage,
    clearChatImage,
    clearChatHistory,
    migrateFromSheets,
    reindexTickets,
    stopListeners() {
      if (unsubscribeTickets) {
        unsubscribeTickets();
        unsubscribeTickets = null;
      }
      if (currentDocUnsubscribe) {
        currentDocUnsubscribe();
        currentDocUnsubscribe = null;
      }
      if (currentChatUnsubscribe) {
        currentChatUnsubscribe();
        currentChatUnsubscribe = null;
      }
      clearTimeout(state.searchTimer);
      clearTimeout(window._chatLoadingTimer);
      currentChatTicketId = null;
      currentChatRoomId = null;
      state.jobs = [];
      state.loaded = false;
      state.loading = false;
      state.ticketLimit = 150;
      state.rawDocCount = 0;
      state.currentJobId = null;
    },
    loadMore() {
      state.ticketLimit += 150;
      load(true);
    },
    backToList() {
      if (currentDocUnsubscribe) {
        currentDocUnsubscribe();
        currentDocUnsubscribe = null;
      }
      if (currentChatUnsubscribe) {
        currentChatUnsubscribe();
        currentChatUnsubscribe = null;
      }
      currentChatTicketId = null;
      currentChatRoomId = null;
      const chatBox = $('track-chat-messages');
      if (chatBox) chatBox.innerHTML = '';
      const headerActions = $('track-detail-header-actions');
      if (headerActions) headerActions.innerHTML = '';
      state.currentJobId = null;
      nav('page-track');
    },
    _getToneLut: () => _ROW_TONE_LUT.slice(),
    isLoaded: () => state.loaded,
    onSearch(v) {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => { state.search = str(v); render(); }, 150);
    },
    setStatus(s) { state.status = s; state.overdueFilter = false; render(); },
    setType(t) { state.type = t; render(); },
    toggleMine() {
      const role = getUserRole();
      if (role === 'Teacher') {
        state.mineOnly = true;
        render();
        return;
      }
      const myName = (typeof currentTeacher === 'string' && currentTeacher) || localStorage.getItem('logged_teacher');
      if (!myName) {
        return alertBox('info', 'ต้องเข้าสู่ระบบ', 'กรุณาเข้าสู่ระบบเพื่อดูงานของคุณ');
      }
      state.mineOnly = !state.mineOnly;
      render();
    },
    // เปิดหน้ารายการพร้อมตั้งค่าเริ่มต้น (เช่น หลังแจ้งซ่อมเสร็จ หรือกดจัดการงานจากการ์ด)
    show(opts = {}) {
      state.currentJobId = null;
      const role = getUserRole();

      if (role === 'Teacher') {
        state.mineOnly = true;
      } else if (opts.mineOnly !== undefined) {
        state.mineOnly = !!opts.mineOnly;
      } else if (!state.loaded) {
        state.mineOnly = false;
      }

      if (opts.type !== undefined) {
        state.type = opts.type;
      } else {
        state.type = sanitizeTypeForRole(role, state.type);
      }

      if (opts.status !== undefined) state.status = opts.status;
      if (opts.force) state.loaded = false;
      nav('page-track');
      render();
      load(opts.force);
    }
  };
})();

window.TrackUI = TrackUI;

// ปุ่ม/ลิงก์เดิมที่เคยเปิด Modal ติดตามงาน ให้มาที่หน้าติดตามงานใหม่แทน
window.openTrackModal = function () { TrackUI.show(); };
window.openTaskDetailModal = function (id) { TrackUI.open(id); };
window.promptTrackTicket = function () { TrackUI.show({ mineOnly: true }); };
window.loadFbAdminTickets = function () {
  const type = $('fb-admin-filter-type')?.value || 'all';
  const status = $('fb-admin-filter-status')?.value || 'all';
  TrackUI.show({ type: type === 'all' ? 'all' : type, status: status === 'all' ? 'all' : status });
};
