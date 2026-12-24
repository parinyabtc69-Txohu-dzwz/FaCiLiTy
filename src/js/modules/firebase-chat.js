// ============================================================
// Firebase Chat System (Hybrid Mode: Firebase + Google Drive)
// ============================================================

const FirebaseChat = {
  // เริ่มดึงแชทแบบ Real-time
  listen: function(roomId, callback) {
    const db = window.firestoreDb || (typeof firestoreDb !== 'undefined' ? firestoreDb : null);
    if (!db) {
      console.warn("Firestore is not ready yet for chat, returning empty");
      if (typeof callback === 'function') callback([]);
      return () => {};
    }
    
    let hasReceived = false;
    // Safety fallback: ถ้าผ่านไป 1.5 วินาที Firestore ยังไม่ callback ให้ส่ง [] เพื่อหยุด spinner ทันที
    const timer = setTimeout(() => {
      if (!hasReceived && typeof callback === 'function') {
        callback([]);
      }
    }, 1500);

    try {
      // ดึงแชทจาก collection 'chats' -> document (ticketId) -> collection 'messages' (จำกัด 100 ข้อความล่าสุด)
      let chatQuery = db.collection('chats').doc(roomId).collection('messages').orderBy('timestamp', 'asc');
      if (typeof chatQuery.limitToLast === 'function') {
        chatQuery = chatQuery.limitToLast(100);
      }
      return chatQuery
        .onSnapshot((snapshot) => {
          hasReceived = true;
          clearTimeout(timer);
          const messages = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          if (typeof callback === 'function') callback(messages);
        }, (error) => {
          console.error("Chat Listen Error:", error);
          hasReceived = true;
          clearTimeout(timer);
          // เมื่อเกิด Error (เช่น ไม่มี permission หรือ index) ให้ส่ง [] เพื่อหยุด spinner ไม่ให้ค้าง
          if (typeof callback === 'function') callback([]);
        });
    } catch (err) {
      console.error("Chat Listen Init Error:", err);
      clearTimeout(timer);
      if (typeof callback === 'function') callback([]);
      return () => {};
    }
  },

  // ส่งข้อความ
  // roomId = รหัสห้องแชท (chatId) / ticketId = รหัสงานสำหรับแจ้งเตือน LINE (ถ้าไม่ส่งมาใช้ roomId)
  send: async function(roomId, senderName, role, message, attachmentUrl = '', ticketId = roomId, meta = {}) {
    const db = window.firestoreDb || (typeof firestoreDb !== 'undefined' ? firestoreDb : null);
    if (!db) throw new Error("Firebase is not initialized");
    
    const now = (typeof firebase !== 'undefined' && firebase.firestore && firebase.firestore.FieldValue) 
      ? firebase.firestore.FieldValue.serverTimestamp() 
      : new Date();

    const attachmentDriveFileId = attachmentUrl && typeof window !== 'undefined' && typeof window.extractDriveFileId === 'function'
      ? window.extractDriveFileId(attachmentUrl)
      : '';
    const msgData = {
      senderName: senderName,
      role: role,
      message: message,
      attachmentUrl: attachmentUrl,
      attachmentDriveFileId: attachmentDriveFileId,
      timestamp: now,
      localTimestamp: Date.now() // เผื่อไว้เรียงลำดับฝั่ง client
    };

    const routingMeta = (meta && typeof meta === 'object') ? meta : {};
    const targetUserEmail = (routingMeta.targetUserEmail || '').trim().toLowerCase();
    const senderEmail = (
      routingMeta.senderEmail ||
      (typeof currentEmail === 'string' ? currentEmail : '') ||
      (typeof localStorage !== 'undefined' ? localStorage.getItem('logged_email') || '' : '')
    ).trim().toLowerCase();
    const roomOwnerEmail = targetUserEmail || senderEmail;
    try {
      const roomRef = db.collection('chats').doc(roomId);
      const roomSnap = await roomRef.get().catch(() => null);
      if (!roomSnap || !roomSnap.exists) {
        const roomPayload = {
          ticketId: String(ticketId || roomId),
          updatedAt: now
        };
        if (roomOwnerEmail) roomPayload.reporterEmail = roomOwnerEmail;
        await roomRef.set(roomPayload);
      }
    } catch (roomErr) {
      console.warn('Chat room metadata sync note:', roomErr);
    }

    await db.collection('chats').doc(roomId).collection('messages').add(msgData);

    const ticketType = routingMeta.taskType || routingMeta.ticketType || 'building';
    const targetRoles = Array.isArray(routingMeta.targetRoles) && routingMeta.targetRoles.length > 0
      ? routingMeta.targetRoles
      : (typeof NotificationHub !== 'undefined' && typeof NotificationHub.getTargetRolesForTaskType === 'function'
          ? NotificationHub.getTargetRolesForTaskType(ticketType, routingMeta.urgency)
          : ['admin', 'supervisor', 'staff', 'tech']);
    const targetTech = routingMeta.targetTechnician || '';
    const targetTechEmail = routingMeta.targetTechEmail || '';
    const ticketReporterName = routingMeta.ticketReporterName || '';
    const notifReporterEmail = senderEmail || targetUserEmail;

    // ยิงแจ้งเตือน Real-time In-App Notification + Web Push ทันทีให้ผู้เกี่ยวข้องครบทุกคน
    try {
      if (typeof NotificationHub !== 'undefined' && typeof NotificationHub.publish === 'function') {
        NotificationHub.publish({
          ticketId: ticketId,
          taskType: 'chat',
          ticketType: ticketType,
          category: 'แชท',
          title: `💬 ข้อความใหม่ในงาน #${ticketId}`,
          body: `${senderName}: ${message || (attachmentUrl ? '[รูปภาพแนบ]' : 'มีข้อความใหม่')}`,
          reporterName: senderName,
          reporterEmail: notifReporterEmail,
          senderName: senderName,
          ticketReporterName: ticketReporterName,
          targetRoles: targetRoles,
          targetTechnician: targetTech,
          targetTechEmail: targetTechEmail,
          targetUserEmail: targetUserEmail,
          priority: routingMeta.priority || ''
        });
      }
    } catch (notifErr) {
      console.warn('In-App chat notify warning:', notifErr);
    }

    // ส่งแจ้งเตือนข้อความแชทเข้า LINE กลุ่มหลัก (ทำแบบ Background / Cooldown 10 วินาทีป้องกันสแปม)
    try {
      if (!window._chatNotifyThrottle) window._chatNotifyThrottle = {};
      const lastSent = window._chatNotifyThrottle[ticketId] || 0;
      const nowMs = Date.now();
      if (nowMs - lastSent > 10000) {
        window._chatNotifyThrottle[ticketId] = nowMs;
        if (typeof ResourceHubCore !== 'undefined' && ResourceHubCore.api && ResourceHubCore.api.post) {
          ResourceHubCore.api.post({
            action: 'notify_chat',
            ticketId: ticketId,
            senderName: senderName,
            role: role,
            message: message,
            attachmentUrl: attachmentUrl,
            taskType: ticketType,
            taskTitle: routingMeta.taskTitle || '',
            technician: targetTech,
            technicianEmail: targetTechEmail,
            reporter: ticketReporterName,
            reporterEmail: targetUserEmail
          }).catch(err => console.warn('LINE chat notification warning:', err));
        }
      }
    } catch (notifyErr) {
      console.warn('LINE chat notify error:', notifyErr);
    }
  }
};
