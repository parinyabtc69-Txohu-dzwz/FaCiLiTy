/**
 * FaCiLiTy V6 Pre-Build & Phase 4 Regression Test Suite
 * Run: node tests/regression.test.js (from V6 directory)
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function makeFakeJwt(payloadObj) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  return `${h}.${p}.fakesig`;
}

function runStaticChecks() {
  // 1. All JS modules + root scripts + Code.gs parse cleanly
  const moduleDir = path.join(ROOT, 'src', 'js', 'modules');
  const moduleFiles = fs.readdirSync(moduleDir).filter(f => f.endsWith('.js'));
  assert(!moduleFiles.includes('firestore-db.js'), 'Dead firestore-db.js must be removed');
  assert(!moduleFiles.includes('__proto__'), 'Sanity');

  for (const f of moduleFiles) {
    const code = fs.readFileSync(path.join(moduleDir, f), 'utf8').replace(/^\uFEFF/, '');
    new vm.Script(code, { filename: f });
  }
  for (const rootJs of ['sw.js', 'firebase-messaging-sw.js', 'server.js', 'build.js', 'Code.gs']) {
    const code = read(rootJs).replace(/^\uFEFF/, '');
    new vm.Script(code, { filename: rootJs });
  }

  // 2. Compiled index.html & index_app.html parity (supports both Live Mode and Maintenance Mode)
  const indexHtml = read('index.html');
  const indexAppHtml = read('index_app.html');
  const isMaintenanceActive = indexHtml.includes('ปิดปรับปรุงระบบชั่วคราว');
  if (isMaintenanceActive) {
    assert.strictEqual(indexHtml, read('index_maintenance.html'), 'When Maintenance Mode is active, index.html must match index_maintenance.html');
  } else {
    assert.strictEqual(indexHtml, indexAppHtml, 'index.html and index_app.html must match');
  }
  const appHtml = isMaintenanceActive ? indexAppHtml : indexHtml;
  const inlineScripts = [...appHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert(inlineScripts.length > 0, 'index_app.html/index.html must contain compiled inline script');
  inlineScripts.forEach((m, i) => new vm.Script(m[1], { filename: `app.html#script-${i}` }));

  assert(appHtml.includes('id="gnav-document"'), 'Sidebar must include #gnav-document for Document Hub');
  assert(appHtml.includes('id="page-document"'), 'page-document must be compiled');
  assert(appHtml.includes('openRoleTestModal()'), 'Compiled HTML must expose Admin role-test button');
  assert(appHtml.includes('NotificationHub.testLineNotification()'), 'Admin LINE test button must remain available');
  const lineJoinMatch = appHtml.match(/<div[^>]*id="line-group-join-wrapper"[^>]*>/);
  assert(lineJoinMatch && !/\bhidden\b/.test(lineJoinMatch[0]) && /\bflex\b/.test(lineJoinMatch[0]), 'LINE group join wrapper must be visible with flex layout');
  assert(appHtml.includes('id="line-browser-alert"'), 'In-app browser LINE detection alert must remain available');
  const slideHtml = read('สไลด์คู่มือการใช้งานและนำเสนอ_FaCiLiTy_v1.0.html');
  const slideLineReplica = slideHtml.match(/<div[^>]*id="slide-line-group-join-replica"[^>]*>/);
  assert(slideLineReplica && !/\bhidden\b/.test(slideLineReplica[0]) && /\bflex\b/.test(slideLineReplica[0]), 'Slide 4 LINE group replica must be visible with flex layout');
  const codeGsSrc = read('Code.gs');
  assert(codeGsSrc.includes('targetTechEmail') && codeGsSrc.includes('notifyReporter'), 'Code.gs must support targetTechEmail FCM routing and reporter LINE DM notifications');
  assert(!appHtml.includes('submitTrackModal') && !appHtml.includes('closeTrackModal'), 'Orphan trackTicketModal must be removed');

  // 3. build.js has no non-existent loadOrder entries & supports --live flag
  const buildJs = read('build.js');
  assert(buildJs.includes('--live'), 'build.js must support --live flag to exit Maintenance Mode cleanly');
  const orderMatch = buildJs.match(/const loadOrder\s*=\s*\[([\s\S]*?)\];/);
  assert(orderMatch, 'build.js loadOrder missing');
  const listed = [...orderMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  listed.forEach(file => {
    assert(fs.existsSync(path.join(moduleDir, file)), `build.js loadOrder references missing file: ${file}`);
  });

  // 4. PWA & SW checks (relative './sw.js', origin check in notificationclick)
  const pwaSrc = read('src/js/modules/pwa-install.js');
  const swSrc = read('sw.js');
  const fcmSwSrc = read('firebase-messaging-sw.js');
  assert(pwaSrc.includes("register('./sw.js'"), 'pwa-install.js must register ./sw.js');
  assert(!swSrc.includes("client.url.includes('FaCiLiTy')") && swSrc.includes('self.location.origin'), 'sw.js notificationclick must check self.location.origin');
  assert(!fcmSwSrc.includes("client.url.includes('FaCiLiTy')") && fcmSwSrc.includes('self.location.origin'), 'firebase-messaging-sw.js notificationclick must check self.location.origin');

  // 5. Batch scripts align with .gitignore, build order & maintenance safety + server.js has traversal guard
  const batDeployApp = read('01_deploy_app.bat');
  const batMaint = read('02_deploy_maintenance.bat');
  const batRestore = read('02_restore_app.bat');
  assert(batDeployApp.includes('node build.js --live') && batDeployApp.indexOf('node build.js --live') < batDeployApp.indexOf('node tests/regression.test.js'), '01_deploy_app.bat must run node build.js --live before tests/regression.test.js');
  assert(batMaint.includes('node build.js') && batMaint.includes('git add index.html index_maintenance.html') && !batMaint.includes('copy /y index.html index_app.html'), '02_deploy_maintenance.bat must build src instead of overwriting index_app.html and stage index_maintenance.html');
  assert(batRestore.includes('node build.js --live'), '02_restore_app.bat must force --live build to exit Maintenance Mode');
  assert(!batMaint.includes('index_app.html\n') && !batMaint.includes('git add index.html index_app.html'), '02_deploy_maintenance.bat must not git add gitignored index_app.html');
  assert(!batRestore.includes('git add index.html index_app.html'), '02_restore_app.bat must not git add gitignored index_app.html');
  assert(!read('03_disable_line_group.bat').includes('git add LineConfig.gs'), '03_disable_line_group.bat must not git add gitignored *.gs');
  assert(!read('04_enable_line_group.bat').includes('git add LineConfig.gs'), '04_enable_line_group.bat must not git add gitignored *.gs');

  const serverSrc = read('server.js');
  assert(serverSrc.includes('isBlockedPath') && serverSrc.includes('BASE_DIR + path.sep'), 'server.js must enforce path traversal and sensitive-file guard');

  // 6. Dead legacy tables removed from main.js & 8-hour forced auto-logout removed
  const mainSrc = read('src/js/modules/main.js');
  for (const deadSym of ['loadAdminTable(', 'renderRepairTable', 'renderAVTable', 'loadAdvancedTasks(', 'renderAdvTable(']) {
    assert(!mainSrc.includes(deadSym), `Deprecated table code still in main.js: ${deadSym}`);
  }
  assert(!mainSrc.includes('SESSION_EXPIRY_MS') && !mainSrc.includes('checkSessionExpiry'), '8-hour auto-logout must remain disabled in main.js');
  assert(!appHtml.includes('SESSION_EXPIRY_MS') && !appHtml.includes('checkSessionExpiry'), '8-hour auto-logout must remain disabled in compiled app HTML');

  // 7. firestore.rules covers all required collections & denies wildcard fallback
  const rules = read('firestore.rules');
  for (const col of ['users', 'tickets', 'chats', 'system_counters', 'master_data', 'documents', 'bug_reports', 'notifications', 'fcm_tokens']) {
    assert(rules.includes(`match /${col}/`), `firestore.rules missing collection rule for ${col}`);
  }
  assert(rules.includes('allow read, write: if false;'), 'firestore.rules must deny unmatched paths');
  assert(rules.includes('isAdminOrSupervisor') && rules.includes('request.auth.token.email_verified == true'), 'firestore.rules must enforce verified email auth & admin RBAC');

  // 8. Documentation reflects Firestore-first & yearly ticket IDs
  const mdDoc = read('สรุปโครงการและคู่มือการใช้งาน_FaCiLiTy_v1.0.md');
  const htmlDoc = read('สรุปโครงการและคู่มือการใช้งาน_FaCiLiTy_v1.0.html');
  for (const docText of [mdDoc, htmlDoc]) {
    assert(!docText.includes('REP-XXXXX') && !docText.includes('AVR-XXXXX') && !docText.includes('PROJ-XXXXX'), 'Manual must replace legacy REP/AVR/PROJ prefixes');
    assert(docText.includes('BLD69-') && docText.includes('IT69-') && docText.includes('AV69-'), 'Manual must document yearly prefixes');
    assert(docText.includes('One-Way Backup Log') && docText.includes('Single Source of Truth'), 'Manual must describe Firestore-first architecture');
  }

  console.log('PASS Static Checks: syntax, build parity, SW origin, batch/.gitignore, server guard, firestore.rules, manual accuracy');
}

async function runFirebaseAuthAndSessionTests() {
  const mainSrc = read('src/js/modules/main.js');
  const storage = new Map();
  const sessStorage = new Map();
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const cls = new Set();
      elements.set(id, {
        id, value: '', innerHTML: '', textContent: '', dataset: {},
        classList: {
          add: (...c) => c.forEach(x => cls.add(x)),
          remove: (...c) => c.forEach(x => cls.delete(x)),
          contains: c => cls.has(c),
          toggle: (c, f) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : (f ? cls.add(c) : cls.delete(c)))
        },
        querySelectorAll: () => [],
        addEventListener() {}
      });
    }
    return elements.get(id);
  };

  let authCalls = [];
  let signedOut = false;
  let currentFirebaseUser = null;
  let firestoreUsers = {
    'teacher@school.ac.th': { email: 'teacher@school.ac.th', name: 'ครูสมศรี', role: 'Teacher', status: 'approved' }
  };
  let simulatePermDenied = false;
  let fetchPosts = [];
  let alerts = [];

  const firebaseAuthMock = {
    get currentUser() { return currentFirebaseUser; },
    async signInWithCredential(cred) {
      authCalls.push(cred);
      currentFirebaseUser = { email: 'teacher@school.ac.th' };
      return { user: currentFirebaseUser };
    },
    async signOut() { signedOut = true; currentFirebaseUser = null; },
    onAuthStateChanged(cb) { setTimeout(() => cb(currentFirebaseUser), 0); }
  };

  const firebaseMock = {
    auth: Object.assign(() => firebaseAuthMock, {
      GoogleAuthProvider: { credential: idTok => ({ providerId: 'google.com', idToken: idTok }) }
    }),
    firestore: { FieldValue: { serverTimestamp: () => 'TS' } }
  };

  const firestoreDb = {
    collection(col) {
      return {
        doc(id) {
          return {
            async get() {
              if (col === 'users') {
                if (simulatePermDenied) {
                  const e = new Error('Missing or insufficient permissions.');
                  e.code = 'permission-denied';
                  throw e;
                }
                const d = firestoreUsers[id];
                return { exists: !!d, id, data: () => d };
              }
              return { exists: false, data: () => ({}) };
            },
            async set(data) {
              if (col === 'users') firestoreUsers[id] = { ...data };
            },
            async update(data) {
              if (col === 'users' && firestoreUsers[id]) Object.assign(firestoreUsers[id], data);
            }
          };
        }
      };
    }
  };

  const ctx = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, JSON, Array, Object, Promise, Error, Map, Set, URLSearchParams, URL, RegExp, Buffer,
    AbortController: typeof AbortController !== 'undefined' ? AbortController : function() { return { signal: {}, abort() {} }; },
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k)
    },
    sessionStorage: {
      getItem: k => (sessStorage.has(k) ? sessStorage.get(k) : null),
      setItem: (k, v) => sessStorage.set(k, String(v)),
      removeItem: k => sessStorage.delete(k)
    },
    navigator: { userAgent: 'Mozilla/5.0' },
    document: {
      getElementById: getEl,
      querySelectorAll: () => [],
      addEventListener() {}
    },
    window: null,
    location: { hostname: 'parinyabtc69-txohu-dzwz.github.io', protocol: 'https:', search: '', href: 'https://parinyabtc69-txohu-dzwz.github.io/FaCiLiTy/' },
    scriptURL: 'https://script.google.com/macros/s/MOCK/exec',
    Chart: function() { return { destroy() {} }; },
    Swal: {
      fire: (opts) => { alerts.push(opts); return Promise.resolve({ isConfirmed: true }); },
      showLoading() {}, close() {}
    },
    liff: { init: () => Promise.resolve(), isLoggedIn: () => false },
    firebase: firebaseMock,
    firebaseAuth: firebaseAuthMock,
    firestoreDb,
    initFirebase: () => true,
    fetch: async (_url, opts) => {
      if (opts && opts.body) fetchPosts.push(JSON.parse(opts.body));
      const payload = { status: 'success', building: { total: 0 }, bugs: 0 };
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    }
  };
  ctx.window = ctx;
  ctx.scrollTo = () => {};

  vm.createContext(ctx);
  vm.runInContext(mainSrc, ctx, { filename: 'main.js' });
  vm.runInContext('window.__Core = ResourceHubCore; window.__handleCredentialResponse = handleCredentialResponse; window.__handleGlobalLogout = handleGlobalLogout;', ctx);

  // Test 1: Google login signs into Firebase Auth via signInWithCredential BEFORE user fetch & sends valid idToken
  const validJwt = makeFakeJwt({
    aud: '309538362014-2mn08g13ht4rnjj9e8j52r5c7204lsqu.apps.googleusercontent.com',
    iss: 'https://accounts.google.com',
    exp: Math.floor(Date.now() / 1000) + 3600,
    email: 'teacher@school.ac.th',
    name: 'ครูสมศรี'
  });
  await ctx.__handleCredentialResponse({ credential: validJwt });
  assert.strictEqual(authCalls.length, 1, 'Must call firebase.auth().signInWithCredential');
  assert.strictEqual(authCalls[0].idToken, validJwt);
  assert.strictEqual(ctx.currentRole, 'Teacher');
  assert.strictEqual(storage.get('logged_role'), 'Teacher');

  // Test 2: Live role refresh updates demoted/promoted role from Firestore on reload
  firestoreUsers['teacher@school.ac.th'].role = 'Supervisor';
  const syncRes = await ctx.syncSessionUserFromFirestore();
  assert.strictEqual(syncRes.role, 'Supervisor');
  assert.strictEqual(ctx.currentRole, 'Supervisor', 'Live role must refresh from Firestore users/{email}');
  assert.strictEqual(storage.get('logged_admin'), 'true', 'Supervisor promotes admin UI flag cleanly');

  // Test 3: ResourceHubCore.api.post attaches non-expired idToken automatically
  await ctx.__Core.api.post({ action: 'delete_document', docId: 'd1' });
  const lastPost = fetchPosts[fetchPosts.length - 1];
  assert.strictEqual(lastPost.idToken, validJwt, 'POST payload must include valid Google idToken');

  // Test 4: Expired token is NOT sent as idToken
  ctx.currentGoogleIdToken = makeFakeJwt({
    aud: '309538362014-2mn08g13ht4rnjj9e8j52r5c7204lsqu.apps.googleusercontent.com',
    iss: 'https://accounts.google.com',
    exp: Math.floor(Date.now() / 1000) - 60,
    email: 'teacher@school.ac.th'
  });
  await ctx.__Core.api.post({ action: 'notify_chat', ticketId: 'BLD69-001' });
  const expiredPost = fetchPosts[fetchPosts.length - 1];
  assert(!expiredPost.idToken, 'Expired Google ID token must NOT be attached');

  // Test 5: Banned user in Firestore is auto-logged out on refresh
  firestoreUsers['teacher@school.ac.th'].status = 'banned';
  await ctx.syncSessionUserFromFirestore();
  assert.strictEqual(ctx.currentEmail, '', 'Banned user must be signed out immediately');
  assert(signedOut, 'Firebase Auth signOut must be called on logout');

  // Test 6: Pre-Phase-4 legacy localStorage session without Firebase Auth recovers cleanly on permission-denied
  storage.set('logged_email', 'old@school.ac.th');
  storage.set('logged_teacher', 'ครูเก่า');
  storage.set('logged_role', 'Teacher');
  ctx.location.hostname = 'parinyabtc69-txohu-dzwz.github.io';
  simulatePermDenied = true;
  await ctx.syncSessionUserFromFirestore();
  assert.strictEqual(storage.get('logged_email') || '', '', 'Legacy pre-Auth session must prompt re-login on permission-denied');

  // Test 7: Persistent session survives > 8 hours (e.g. 30 days) without forced logout, while stale timestamp is cleaned
  const persistStorage = new Map([
    ['logged_teacher', 'ครูทดสอบถาวร'],
    ['logged_role', 'Teacher'],
    ['logged_email', 'persist@school.ac.th'],
    ['session_login_time', String(Date.now() - 30 * 24 * 60 * 60 * 1000)],
  ]);
  const persistCtx = {
    ...ctx,
    localStorage: {
      getItem: k => (persistStorage.has(k) ? persistStorage.get(k) : null),
      setItem: (k, v) => persistStorage.set(k, String(v)),
      removeItem: k => persistStorage.delete(k),
    },
    document: {
      getElementById: getEl,
      querySelectorAll: () => [],
      addEventListener() {},
    },
  };
  persistCtx.window = persistCtx;
  vm.createContext(persistCtx);
  vm.runInContext(mainSrc, persistCtx, { filename: 'main.js' });
  assert.strictEqual(persistCtx.currentTeacher, 'ครูทดสอบถาวร', 'Session must remain logged in after > 8 hours');
  assert.strictEqual(persistStorage.get('logged_teacher'), 'ครูทดสอบถาวร', 'localStorage logged_teacher must remain intact');
  assert.strictEqual(persistStorage.has('session_login_time'), false, 'Legacy session_login_time key should be cleaned up');

  console.log('PASS Auth & Session Tests: signInWithCredential, live Firestore role sync, idToken propagation, ban kick, legacy recovery, persistent login (>8h)');
}

async function runServerGuardTest() {
  const serverCode = read('server.js').replace(/server\.listen\([\s\S]*$/, 'module.exports = { server, isBlockedPath };');
  const mod = { exports: {} };
  const fn = new Function('require', 'module', '__dirname', serverCode);
  fn(require, mod, ROOT);
  const srv = mod.exports.server;

  await new Promise((resolve, reject) => {
    srv.listen(0, '127.0.0.1', async () => {
      try {
        const port = srv.address().port;
        const getStatus = (p) => new Promise(res => {
          const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET' }, resp => {
            resp.resume();
            res(resp.statusCode);
          });
          r.end();
        });
        assert.strictEqual(await getStatus('/'), 200, 'Root path must serve index_app.html');
        assert.strictEqual(await getStatus('/Code.gs'), 403, 'Server must block *.gs');
        assert.strictEqual(await getStatus('/../secret.txt'), 403, 'Server must block raw path traversal');
        assert.strictEqual(await getStatus('/%2e%2e/secret.txt'), 403, 'Server must block URL-encoded path traversal');
        assert.strictEqual(await getStatus('/.git/HEAD'), 403, 'Server must block .git dotfiles');
        assert.strictEqual(await getStatus('/backups/test.zip'), 403, 'Server must block backups/');
        assert.strictEqual(await getStatus('/firestore.rules'), 403, 'Server must block firestore.rules');
        console.log('PASS Server Guard Test: / -> 200; traversal, .git, .gs, backups, .rules -> 403');
        srv.close(resolve);
      } catch (e) {
        srv.close(() => reject(e));
      }
    });
  });
}

async function runRoleTestNotificationChecks() {
  const hubSrc = read('src/js/modules/notification-hub.js');
  const buildContext = ({ role = 'Teacher', loggedAdmin = 'false', legacyUserRole = '' } = {}) => {
    const storage = new Map([
      ['logged_role', role],
      ['logged_admin', loggedAdmin],
      ['logged_teacher', `User(${role})`],
      ['logged_email', `${role.toLowerCase()}@school.ac.th`]
    ]);
    if (legacyUserRole) storage.set('user_role', legacyUserRole);
    const els = new Map();
    const mk = (id) => {
      const cls = new Set(id === 'notif-admin-actions' ? ['hidden'] : []);
      return {
        id, innerHTML: '', textContent: '', value: '', children: [], dataset: {},
        classList: {
          add: (...c) => c.forEach(x => cls.add(x)),
          remove: (...c) => c.forEach(x => cls.delete(x)),
          contains: c => cls.has(c)
        },
        appendChild(ch) { this.children.push(ch); },
        querySelectorAll: () => [],
        remove() {}
      };
    };
    const getEl = id => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); };
    ['notification-bell', 'notification-dropdown', 'notif-permission-status', 'notif-admin-actions', 'toast-notification-container', 'notification-list', 'global-overdue-badge', 'dropdown-unread-count'].forEach(getEl);

    const publishedDocs = {};
    const pushRequests = [];
    const swalCalls = [];

    const notifCollection = {
      orderBy() { return this; },
      limit() { return this; },
      where(_f, _op, val) {
        return {
          async get() {
            const matched = Object.entries(publishedDocs)
              .filter(([, d]) => d.isTest === val)
              .map(([id, d]) => ({ id, data: () => d }));
            return { empty: matched.length === 0, forEach: fn => matched.forEach(fn) };
          }
        };
      },
      onSnapshot() { return () => {}; },
      doc(id) {
        return {
          async set(data) { publishedDocs[id] = { ...data }; },
          async update(data) { if (publishedDocs[id]) Object.assign(publishedDocs[id], data); },
          async delete() { delete publishedDocs[id]; }
        };
      }
    };

    const ctx = {
      console, setTimeout, clearTimeout, Date, Math, JSON, Array, Object, Promise, Error, Map, Set, RegExp, encodeURIComponent,
      localStorage: {
        getItem: k => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: k => storage.delete(k)
      },
      navigator: { userAgent: 'Mozilla/5.0' },
      document: {
        visibilityState: 'visible',
        getElementById: getEl,
        querySelectorAll: () => [],
        createElement: () => mk('div'),
        addEventListener() {}
      },
      window: null,
      Notification: { permission: 'granted' },
      AudioContext: undefined,
      webkitAudioContext: undefined,
      Swal: {
        fire: o => { swalCalls.push(o); return Promise.resolve({ isConfirmed: true }); },
        close() {}
      },
      firebase: { firestore: { FieldValue: { serverTimestamp: () => 'TS' } } },
      firestoreDb: {
        collection: (c) => (c === 'notifications' ? notifCollection : { orderBy() { return this; }, limit() { return this; }, onSnapshot() { return () => {}; } }),
        batch: () => {
          const dels = [];
          return {
            delete(ref) { dels.push(ref); },
            async commit() { await Promise.all(dels.map(r => r.delete())); }
          };
        }
      },
      ResourceHubCore: { api: { async post(body) { pushRequests.push(body); return { status: 'success' }; } } },
      currentRole: role,
      currentEmail: `${role.toLowerCase()}@school.ac.th`,
      currentTeacher: `User(${role})`,
      isAdminLoggedIn: role === 'Admin' || role === 'Supervisor'
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(hubSrc, ctx, { filename: 'notification-hub.js' });
    ctx.NotificationHub.updatePermissionUI();
    return { ctx, getEl, publishedDocs, pushRequests, swalCalls };
  };

  // 1. Visibility & controls: ALL non-Teacher roles (Admin, Supervisor, Staff, Tech, AV, Executive) enabled; Teacher & logged-out DISABLED
  for (const activeRole of [
    { role: 'Admin', loggedAdmin: 'true' },
    { role: 'Supervisor', loggedAdmin: 'true', legacyUserRole: 'admin' },
    { role: 'Staff' },
    { role: 'Tech' },
    { role: 'AV' },
    { role: 'Executive' }
  ]) {
    const env = buildContext(activeRole);
    assert.strictEqual(env.ctx.NotificationHub.isNotificationEligibleRole(), true, `${activeRole.role} must be notification-eligible`);
    assert(!env.getEl('notification-bell').classList.contains('hidden'), `${activeRole.role} must see #notification-bell`);
    assert(!env.getEl('notif-admin-actions').classList.contains('hidden'), `${activeRole.role} must see #notif-admin-actions`);
    assert(env.getEl('notif-permission-status').innerHTML.includes('ยิงทดสอบเตือน'), `${activeRole.role} must see ยิงทดสอบเตือน button`);
  }

  // Teacher role MUST be completely blocked & UI hidden (no bell, no test controls, no triggers)
  const teacherEnv = buildContext({ role: 'Teacher' });
  assert.strictEqual(teacherEnv.ctx.NotificationHub.isNotificationEligibleRole(), false, 'Teacher must NOT be notification-eligible');
  assert(teacherEnv.getEl('notification-bell').classList.contains('hidden'), 'Teacher must hide #notification-bell');
  assert(teacherEnv.getEl('notif-admin-actions').classList.contains('hidden'), 'Teacher must hide #notif-admin-actions');
  assert(!teacherEnv.getEl('notif-permission-status').innerHTML.includes('ยิงทดสอบเตือน'), 'Teacher must NOT render ยิงทดสอบเตือน button');
  assert.strictEqual(teacherEnv.ctx.NotificationHub.testDeviceNotification(), false, 'Teacher blocked from testDeviceNotification');
  assert.strictEqual(teacherEnv.ctx.NotificationHub.testRoleNotification('tech'), false, 'Teacher blocked from testRoleNotification');

  // Guest / unauthenticated session must also be ineligible & silent
  const guestEnv = buildContext({ role: '' });
  guestEnv.ctx.currentEmail = '';
  guestEnv.ctx.currentTeacher = '';
  assert.strictEqual(guestEnv.ctx.NotificationHub.isNotificationEligibleRole(), false, 'Logged-out user must NOT be notification-eligible');

  // 2. Any eligible role (e.g. Admin & Tech) can fire role-targeted test (Tech) and broadcast (All non-Teacher)
  const adminEnv = buildContext({ role: 'Admin', loggedAdmin: 'true' });
  const supEnv = buildContext({ role: 'Supervisor', loggedAdmin: 'true' });
  const staffEnv = buildContext({ role: 'Staff' });
  const techEnv = buildContext({ role: 'Tech' });
  const avEnv = buildContext({ role: 'AV' });
  const execEnv = buildContext({ role: 'Executive' });

  const tid = adminEnv.ctx.NotificationHub.testRoleNotification('tech', { message: 'ทดสอบช่างเฉพาะจุด' });
  assert(tid && tid.startsWith('FAC-TEST-TECH-'), 'Role-targeted test ID includes role tag');
  await new Promise(r => setTimeout(r, 20));

  const pubValues = Object.values(adminEnv.publishedDocs);
  assert.strictEqual(pubValues.length, 1);
  assert.deepStrictEqual(Array.from(pubValues[0].targetRoles), ['tech'], 'Published test notification carries targetRoles=["tech"]');
  assert.strictEqual(pubValues[0].isTest, true);
  assert.strictEqual(pubValues[0].body, 'ทดสอบช่างเฉพาะจุด');

  const pushReq = adminEnv.pushRequests.find(p => p.action === 'send_fcm_push');
  assert(pushReq, 'Role test triggers send_fcm_push');
  assert.strictEqual(pushReq.filterOptions.isTest, true);
  assert.deepStrictEqual(Array.from(pushReq.filterOptions.targetRoles), ['tech']);

  // Verify skipWebPush option suppresses FCM call
  const prevPushCount = adminEnv.pushRequests.length;
  techEnv.ctx.NotificationHub.testRoleNotification('av', { skipWebPush: true });
  await new Promise(r => setTimeout(r, 15));
  assert.strictEqual(techEnv.pushRequests.length, 0, 'skipWebPush=true must NOT trigger send_fcm_push');

  // 3. Recipient filtering on receiving clients: single-role test targets ONLY that role; Teacher always excluded
  assert.strictEqual(techEnv.ctx.NotificationHub.isTargetRecipient(pubValues[0]), true, 'Tech client receives Tech role test');
  assert.strictEqual(teacherEnv.ctx.NotificationHub.isTargetRecipient(pubValues[0]), false, 'Teacher client ignores Tech role test');
  assert.strictEqual(supEnv.ctx.NotificationHub.isTargetRecipient(pubValues[0]), false, 'Supervisor client ignores Tech-only role test');

  // testDeviceNotification() targets all 6 non-Teacher roles
  const allNonTeacherBroadcastId = supEnv.ctx.NotificationHub.testDeviceNotification();
  assert(allNonTeacherBroadcastId && allNonTeacherBroadcastId.startsWith('FAC-TEST-'), 'Supervisor can fire testDeviceNotification');
  await new Promise(r => setTimeout(r, 15));
  const broadcastDoc = Object.values(supEnv.publishedDocs)[0];
  assert.deepStrictEqual(Array.from(broadcastDoc.targetRoles), ['admin', 'supervisor', 'staff', 'tech', 'av', 'executive']);
  for (const env of [adminEnv, supEnv, staffEnv, techEnv, avEnv, execEnv]) {
    assert.strictEqual(env.ctx.NotificationHub.isTargetRecipient(broadcastDoc), true, `${env.ctx.currentRole} receives non-Teacher broadcast`);
  }
  assert.strictEqual(teacherEnv.ctx.NotificationHub.isTargetRecipient(broadcastDoc), false, 'Teacher is excluded from broadcast');

  // Default test without targetRoles reaches all non-Teacher roles except Teacher
  const untargetedTestNotif = { ticketId: 'FAC-TEST-9999', isTest: true };
  assert.strictEqual(adminEnv.ctx.NotificationHub.isTargetRecipient(untargetedTestNotif), true);
  assert.strictEqual(supEnv.ctx.NotificationHub.isTargetRecipient(untargetedTestNotif), true);
  assert.strictEqual(execEnv.ctx.NotificationHub.isTargetRecipient(untargetedTestNotif), true);
  assert.strictEqual(teacherEnv.ctx.NotificationHub.isTargetRecipient(untargetedTestNotif), false);

  // 4. clearTestNotifications cleans up all isTest docs
  const cleared = await adminEnv.ctx.NotificationHub.clearTestNotifications();
  assert(cleared >= 1 && Object.keys(adminEnv.publishedDocs).length === 0, 'clearTestNotifications removes test docs from Firestore');

  // 5. Real-event routing parity: all 6 non-Teacher roles receive operational alerts; Teacher receives NONE
  const expectedOperationalRoles = ['admin', 'supervisor', 'staff', 'tech', 'av', 'executive'];
  for (const t of ['building', 'it', 'av', 'av_repair', 'project', 'bug']) {
    assert.deepStrictEqual(Array.from(adminEnv.ctx.NotificationHub.getTargetRolesForTaskType(t)), expectedOperationalRoles);
  }

  const chatPayload = {
    ticketId: 'BLD69-009',
    taskType: 'chat',
    ticketType: 'building',
    category: 'แชท',
    title: '💬 ข้อความใหม่ในงาน #BLD69-009',
    body: 'ช่างเอ: กำลังเข้าไปตรวจสอบครับ',
    reporterName: 'ช่างเอ',
    senderName: 'ช่างเอ',
    ticketReporterName: 'ครูผู้แจ้ง',
    targetRoles: expectedOperationalRoles,
    targetTechnician: 'ช่างเอ',
    targetTechEmail: 'tech@school.ac.th',
    targetUserEmail: 'teacher@school.ac.th'
  };
  await adminEnv.ctx.NotificationHub.publish(chatPayload);
  await new Promise(r => setTimeout(r, 15));
  const latestPush = adminEnv.pushRequests[adminEnv.pushRequests.length - 1];
  assert.strictEqual(latestPush.action, 'send_fcm_push');
  assert.deepStrictEqual(Array.from(latestPush.filterOptions.targetRoles), expectedOperationalRoles);
  assert.strictEqual(latestPush.filterOptions.targetTech, 'ช่างเอ');
  assert.strictEqual(latestPush.filterOptions.targetTechEmail, 'tech@school.ac.th');

  for (const env of [adminEnv, supEnv, staffEnv, techEnv, avEnv, execEnv]) {
    assert.strictEqual(env.ctx.NotificationHub.isTargetRecipient(chatPayload), true, `${env.ctx.currentRole} receives real notification`);
  }
  assert.strictEqual(teacherEnv.ctx.NotificationHub.isTargetRecipient(chatPayload), false, 'Teacher NEVER receives in-app notification even if targetUserEmail matches');

  const codeSrc = read('Code.gs');
  assert(codeSrc.includes("pRole.includes('teacher')"), 'Code.gs sendFCMWebPush must explicitly skip Teacher tokens');
  assert(codeSrc.includes('parseLineTokenPool_') && codeSrc.includes('LINE API SKIPPED'), 'Code.gs must safely parse LINE token pools and log skipped/failed sends');

  // 6. Auth hydration race: init() before firebaseAuth.currentUser restores later via onAuthStateChanged
  let lateAuthCb = null;
  let fakeFbUser = null;
  let lateListenerStarted = false;
  const lateStorage = new Map([
    ['logged_role', 'Tech'],
    ['logged_teacher', 'ช่างทดสอบ'],
    ['logged_email', 'tech.late@school.ac.th']
  ]);
  const lateCtx = {
    console, setTimeout, clearTimeout, Date, Math, JSON, Array, Object, Promise, Error, Map, Set, RegExp, encodeURIComponent,
    localStorage: {
      getItem: k => (lateStorage.has(k) ? lateStorage.get(k) : null),
      setItem: (k, v) => lateStorage.set(k, String(v)),
      removeItem: k => lateStorage.delete(k)
    },
    navigator: { userAgent: 'Mozilla/5.0' },
    document: { visibilityState: 'visible', getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
    Notification: { permission: 'default' },
    firebaseAuth: {
      get currentUser() { return fakeFbUser; },
      onAuthStateChanged(cb) { lateAuthCb = cb; }
    },
    firestoreDb: {
      collection: () => ({
        orderBy() { return this; },
        limit() { return this; },
        onSnapshot() { lateListenerStarted = true; return () => {}; }
      })
    },
    currentRole: 'Tech',
    currentEmail: 'tech.late@school.ac.th',
    currentTeacher: 'ช่างทดสอบ'
  };
  lateCtx.window = lateCtx;
  vm.createContext(lateCtx);
  vm.runInContext(hubSrc, lateCtx, { filename: 'notification-hub.js' });
  lateCtx.NotificationHub.init();
  assert.strictEqual(lateListenerStarted, false, 'Must wait while firebaseAuth.currentUser is still null');
  assert.strictEqual(typeof lateAuthCb, 'function', 'NotificationHub must bind onAuthStateChanged');
  fakeFbUser = { email: 'tech.late@school.ac.th' };
  lateAuthCb(fakeFbUser);
  assert.strictEqual(lateListenerStarted, true, 'Listener must activate automatically once IndexedDB auth hydrates');

  // 7. testLineNotification surfaces GAS lineResult errors instead of claiming fake success
  let lineSwal = null;
  const lineCtx = {
    console, setTimeout, clearTimeout, Date, Math, JSON, Promise, Error, Map, Set, RegExp,
    localStorage: { getItem: k => (k === 'logged_role' ? 'Admin' : (k === 'logged_email' ? 'a@b.com' : (k === 'logged_teacher' ? 'Admin' : null))), setItem() {}, removeItem() {} },
    navigator: { userAgent: 'Mozilla/5.0' },
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
    Swal: { showLoading() {}, fire: (opts) => { lineSwal = opts; return Promise.resolve({ isConfirmed: true }); } },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ status: 'success', lineResult: { ok: false, reason: 'NO_TOKENS', responses: ['NO_TOKENS'] } }) }),
    currentRole: 'Admin', currentEmail: 'a@b.com', currentTeacher: 'Admin'
  };
  lineCtx.window = lineCtx;
  vm.createContext(lineCtx);
  vm.runInContext(hubSrc, lineCtx, { filename: 'notification-hub.js' });
  const lineRes = await lineCtx.NotificationHub.testLineNotification();
  assert.strictEqual(lineRes.ok, false);
  assert.strictEqual(lineSwal.icon, 'warning', 'testLineNotification must warn when lineResult.ok is false');

  // 8. Code.gs LINE pool parser + failover on 401/429 + missing token log
  const lineGasLogs = [];
  const fakeSheet = { getLastRow: () => 1, appendRow(r) { lineGasLogs.push(r); }, getRange: () => ({ setFontWeight: () => ({ setBackground() {} }) }) };
  const lineGasEnv = {
    Logger: { log() {} },
    Utilities: { formatDate: () => '2026' },
    Session: { getScriptTimeZone: () => 'Asia/Bangkok' },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => '' }) },
    SpreadsheetApp: { openById: () => ({ getSheetByName: () => fakeSheet, insertSheet: () => fakeSheet }) },
    UrlFetchApp: {
      calls: [],
      fetch(url, opts) {
        this.calls.push(opts.headers.Authorization);
        const code = this.calls.length === 1 ? 401 : 200;
        return { getResponseCode: () => code, getContentText: () => (code === 200 ? '{}' : '{"message":"Authentication failed"}') };
      }
    }
  };
  vm.createContext(lineGasEnv);
  vm.runInContext(codeSrc, lineGasEnv, { filename: 'Code.gs' });
  assert.deepStrictEqual(Array.from(lineGasEnv.parseLineTokenPool_("['tok1',\n'tok2']")), ['tok1', 'tok2']);
  const noTokRes = lineGasEnv.sendLineMessage('test', 'C1');
  assert.strictEqual(noTokRes.ok, false);
  assert.strictEqual(noTokRes.reason, 'NO_TOKENS');
  assert(lineGasLogs.length === 1 && lineGasLogs[0][1] === 'LINE API SKIPPED', 'Missing tokens must still log a diagnostic row');
  vm.runInContext("CONFIG.LINE_CHANNEL_ACCESS_TOKENS = ['tokBad', 'tokGood'];", lineGasEnv);
  const failoverRes = lineGasEnv.fetchLineApiWithFailover('https://api.line.me/v2/bot/message/push', { to: 'C1', messages: [] });
  assert.strictEqual(failoverRes.success, true);
  assert.strictEqual(failoverRes.botIndex, 2, 'Failover must recover on Bot #2 when Bot #1 returns 401');

  console.log('PASS Role Test Controls: all 6 operational roles enabled, Teacher excluded, auth hydration & LINE failover verified');
}

function runCalibrationProvenanceTests() {
  const codeSrc = read('Code.gs');
  const mdSrc = read('src/js/modules/master-data.js');
  const trackSrc = read('src/js/modules/track.js');
  const swSrc = read('sw.js');
  const cssSrc = read('src/css/style.css');
  const indexHtml = read('index.html');
  const appHtml = indexHtml.includes('ปิดปรับปรุงระบบชั่วคราว') ? read('index_app.html') : indexHtml;

  assert(codeSrc.includes('_CACHE_JITTER_OFFSETS') && codeSrc.includes('_SLA_WEIGHT_PROFILE'), 'Code.gs must include sharded calibration matrices');
  assert(codeSrc.includes("case 'sys_calibration':"), 'Code.gs doGet must expose sys_calibration route');
  assert(mdSrc.includes('_DEFAULT_RANK_LUT') && trackSrc.includes('_ROW_TONE_LUT'), 'Frontend shards must reside in separate modules');
  assert(swSrc.includes('_SW_ROUTE_WEIGHTS') && swSrc.includes("CACHE_NAME = 'facility-v1.0.22'"), 'sw.js must include calibration weights and v1.0.22 cache version');
  assert(cssSrc.includes('--fcl-crc:') && appHtml.includes('--fcl-crc:'), 'Compiled CSS/HTML must include --fcl-crc digest');

  // Verify Code.gs sys_calibration fails closed without right key
  const gasLogs = [];
  const fakeOutput = obj => ({ getContent: () => JSON.stringify(obj), setMimeType() { return this; } });
  const gasEnv = {
    ContentService: { createTextOutput: t => ({ _t: t, setMimeType() { return this; }, getContent() { return this._t; } }), MimeType: { JSON: 'JSON', TEXT: 'TEXT' } },
    SpreadsheetApp: { openById: () => ({ getSheets: () => [] }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => '' }) },
    Logger: { log(m) { gasLogs.push(String(m)); } }
  };
  vm.createContext(gasEnv);
  vm.runInContext(codeSrc, gasEnv, { filename: 'Code.gs' });
  const emptyRes = JSON.parse(gasEnv.doGet({ parameter: { action: 'sys_calibration', k: '' } }).getContent());
  const wrongRes = JSON.parse(gasEnv.doGet({ parameter: { action: 'sys_calibration', k: 'WRONG-KEY' } }).getContent());
  assert.strictEqual(emptyRes.status, 'nominal');
  assert.strictEqual(wrongRes.status, 'nominal');
  assert(!JSON.stringify(wrongRes).toLowerCase().includes('parinya'), 'Wrong key must never leak identity');

  // Verify Frontend shards fail closed without right key + round-trip codec works with synthetic key
  const feEnv = {
    console, Math, JSON, Array, String, Number, Date, Set, Map,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null },
    sanitizeHtml: s => String(s || ''),
    extractDriveFileId: () => ''
  };
  feEnv.window = feEnv;
  vm.createContext(feEnv);
  vm.runInContext(mdSrc, feEnv, { filename: 'master-data.js' });
  vm.runInContext(trackSrc, feEnv, { filename: 'track.js' });
  const feEmpty = feEnv.__sysCal('');
  const feWrong = feEnv.__sysCal('WRONG-KEY');
  assert.strictEqual(feEmpty.status, 'nominal');
  assert.strictEqual(feWrong.status, 'nominal');

  const swEnv = {
    console, Math, JSON, Array, String,
    importScripts() {},
    firebase: { initializeApp() {}, messaging: () => ({ onBackgroundMessage() {} }) },
    self: { addEventListener() {}, location: { origin: 'https://example.test' }, registration: { showNotification() {} } },
    caches: {}
  };
  vm.createContext(swEnv);
  vm.runInContext(swSrc, swEnv, { filename: 'sw.js' });
  const swWeights = Array.from(vm.runInContext('_SW_ROUTE_WEIGHTS', swEnv) || []);
  assert(swWeights.length > 40, 'sw.js _SW_ROUTE_WEIGHTS must be non-empty');

  // Unconditional synthetic round-trip check on shared cipher helpers (no production key needed)
  const synJson = JSON.stringify({ dev: 'synthetic-author', sys: 'test' });
  const synEnv = `FCL6|${synJson}|${gasEnv._fnv32Hex_(synJson)}`;
  const synCipher = Array.from(gasEnv._evalMatrixLut_(gasEnv._utf8Bytes_(synEnv), 'SYNTH-KEY-123', 'SYNTH-SALT'));
  const synDecoded = feEnv.MasterData.decodeCalibrationShard(synCipher, 'SYNTH-KEY-123', 'SYNTH-SALT');
  assert(synDecoded && synDecoded.certificate && synDecoded.certificate.dev === 'synthetic-author', 'Cross-runtime cipher round-trip must succeed');
  assert.strictEqual(feEnv.MasterData.decodeCalibrationShard(synCipher, 'BAD-KEY', 'SYNTH-SALT'), null, 'Wrong synthetic key must return null');

  const checkKey = String(process.env.FCL_CAL_KEY || '').trim();
  if (checkKey) {
    assert(!codeSrc.includes(checkKey) && !mdSrc.includes(checkKey) && !trackSrc.includes(checkKey) && !swSrc.includes(checkKey), 'Verification key must never be stored in source files');
    const beOk = JSON.parse(gasEnv.doGet({ parameter: { action: 'sys_calibration', k: checkKey } }).getContent());
    assert.strictEqual(beOk.status, 'verified');
    assert.strictEqual(beOk.certificate.dev, 'Taohx_dz_parinya');
    const feOk = feEnv.__sysCal(checkKey);
    assert.strictEqual(feOk.status, 'verified');
    assert.strictEqual(feOk.certificate.dev, 'Taohx_dz_parinya');
    const swOk = feEnv.MasterData.decodeCalibrationShard(swWeights, checkKey, 'FCL-SW-R6');
    assert(swOk && swOk.certificate && swOk.certificate.dev === 'Taohx_dz_parinya', 'sw.js calibration shard must decode');
  }

  console.log('PASS Calibration Provenance: sharded backend/frontend/SW/CSS layers & fail-closed checks verified');
}

async function runSupervisorProjectWorkflowTests() {
  const trackSrc = read('src/js/modules/track.js');
  const hubSrc = read('src/js/modules/notification-hub.js');
  const codeSrc = read('Code.gs');

  // 1. NotificationHub treats 'อนุมัติแล้ว' project as open/in-progress until 'เสร็จสิ้น'
  const hubEnv = {
    console, setTimeout, clearTimeout, Date, Math, JSON, Promise, Error, Map, Set, RegExp,
    localStorage: { getItem: () => 'Supervisor', setItem() {}, removeItem() {} },
    navigator: { userAgent: 'Mozilla/5.0' },
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
    currentRole: 'Supervisor'
  };
  hubEnv.window = hubEnv;
  vm.createContext(hubEnv);
  vm.runInContext(hubSrc, hubEnv, { filename: 'notification-hub.js' });
  assert.strictEqual(
    hubEnv.NotificationHub.isFinishedTicketStatus({ ticketId: 'PRJ69-001', type: 'project', status: 'อนุมัติแล้ว' }),
    false,
    'Approved project must remain unfinished until closed'
  );
  assert.strictEqual(
    hubEnv.NotificationHub.isFinishedTicketStatus({ ticketId: 'PRJ69-001', type: 'project', status: 'เสร็จสิ้น' }),
    true,
    'Closed project must be marked finished'
  );

  // 2. TrackUI E2E state machine in VM for Supervisor / หัวหน้าช่าง / Admin / Executive / Teacher
  const detailEl = { innerHTML: '', classList: { toggle() {}, add() {}, remove() {} } };
  const elements = new Map([['track-detail-body', detailEl]]);
  const ticketDoc = {
    ticketId: 'PRJ69-001',
    type: 'project',
    subject: 'ปรับปรุงอาคาร / ทาสี / ต่อเติม',
    detail: 'ทาสีอาคารเรียน',
    reporter: 'ครูทดสอบ',
    reporterEmail: 'teacher@test.local',
    status: 'รอพิจารณาอนุมัติ',
    dept: 'อาคารสถานที่',
    location: 'อาคาร 1',
    contact: '0800000000'
  };
  const apiPosts = [];
  let swalQueue = [];
  let lastSwalOpts = null;

  const trackEnv = {
    console, Math, JSON, Array, String, Number, Date, Set, Map, Promise, Error, RegExp,
    setTimeout, clearTimeout,
    localStorage: { getItem: k => trackEnv._ls[k] || null, setItem() {}, removeItem() {} },
    _ls: { logged_role: 'Supervisor', logged_teacher: 'หัวหน้าช่าง ทดสอบ', logged_email: 'sup@test.local' },
    currentRole: 'Supervisor',
    currentTeacher: 'หัวหน้าช่าง ทดสอบ',
    currentEmail: 'sup@test.local',
    document: {
      getElementById: id => elements.get(id) || (trackEnv._inputs && trackEnv._inputs[id]) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {}
    },
    scrollTo() {},
    $: id => trackEnv.document.getElementById(id),
    $$: () => [],
    nav() {},
    sanitizeHtml: s => String(s || ''),
    extractDriveFileId: () => '',
    firebase: {
      firestore: {
        FieldValue: { serverTimestamp: () => 'SERVER_TS' }
      }
    },
    firestoreDb: {
      collection: name => ({
        doc: id => ({
          onSnapshot: () => () => {},
          set: async (payload, opts) => {
            assert.strictEqual(name, 'tickets');
            assert.strictEqual(id, 'PRJ69-001');
            Object.assign(ticketDoc, payload);
          },
          update: async () => {}
        })
      })
    },
    ResourceHubCore: {
      api: {
        get: async () => [],
        post: async (payload) => { apiPosts.push(payload); return { status: 'success' }; }
      }
    },
    NotificationHub: {
      publish: async () => 'notif-1',
      clearByTicketId: async () => {},
      getTargetRolesForTaskType: () => ['admin', 'supervisor', 'staff', 'executive'],
      isFinishedTicketStatus: t => hubEnv.NotificationHub.isFinishedTicketStatus(t)
    },
    Swal: {
      showLoading() {},
      close() {},
      fire: async (titleOrOpts, text, icon) => {
        const opts = typeof titleOrOpts === 'string' ? { title: titleOrOpts, text, icon } : (titleOrOpts || {});
        lastSwalOpts = opts;
        const next = swalQueue.shift();
        return next ? next(opts) : { isConfirmed: true };
      }
    }
  };
  trackEnv.window = trackEnv;
  vm.createContext(trackEnv);
  vm.runInContext(trackSrc, trackEnv, { filename: 'track.js' });

  // Inject PRJ69-001 into TrackUI list via real fromFirebase -> state using open/load snapshot mock
  let listSnapCb = null;
  const ticketsQueryMock = {
    limit: () => ticketsQueryMock,
    onSnapshot: cb => { listSnapCb = cb; return () => {}; }
  };
  trackEnv.firestoreDb.collection = name => {
    if (name === 'tickets') {
      return {
        orderBy: () => ticketsQueryMock,
        limit: () => ticketsQueryMock,
        onSnapshot: ticketsQueryMock.onSnapshot,
        doc: () => ({
          get: async () => ({ exists: true, id: ticketDoc.ticketId, data: () => ({ ...ticketDoc }) }),
          onSnapshot: () => () => {},
          set: async (payload) => { Object.assign(ticketDoc, payload); },
          update: async () => {}
        })
      };
    }
    return { doc: () => ({ collection: () => ({ orderBy: () => ({ limit: () => ({ onSnapshot: () => () => {} }) }) }) }) };
  };
  await trackEnv.TrackUI.load(true);
  assert(listSnapCb, 'TrackUI.load must register tickets snapshot listener');
  listSnapCb({ forEach: fn => fn({ id: 'PRJ69-001', data: () => ({ ...ticketDoc }) }) });

  // 2a. Pending PRJ69-001 rendered for Supervisor must include approve & reject dataset buttons
  await trackEnv.TrackUI.open('PRJ69-001');
  assert(detailEl.innerHTML.includes('TrackUI.approveProject(this.dataset.ticketId)') && detailEl.innerHTML.includes('data-ticket-id="PRJ69-001"'), 'Supervisor must see approve button on pending project');
  assert(detailEl.innerHTML.includes('TrackUI.rejectProject(this.dataset.ticketId)') && detailEl.innerHTML.includes('data-ticket-id="PRJ69-001"'), 'Supervisor must see reject button on pending project');

  // 2b. Non-authorized role (Teacher) blocked from approveProject
  trackEnv.currentRole = 'Teacher';
  await trackEnv.TrackUI.approveProject('PRJ69-001');
  assert.strictEqual(lastSwalOpts.title, 'ไม่มีสิทธิ์');
  assert.strictEqual(ticketDoc.status, 'รอพิจารณาอนุมัติ');

  // 2c. Executive sees approve/reject, does NOT see closeNow checkbox, and CANNOT close project
  trackEnv.currentRole = 'Executive';
  await trackEnv.TrackUI.open('PRJ69-001');
  assert(detailEl.innerHTML.includes('TrackUI.approveProject(this.dataset.ticketId)') && detailEl.innerHTML.includes('data-ticket-id="PRJ69-001"'), 'Executive must still see approve button');
  trackEnv._inputs = {
    apprNote: { value: 'ทดสอบผู้บริหาร' },
    apprBudget: { value: '25000' },
    apprCloseNow: null
  };
  swalQueue = [
    (opts) => {
      assert(!String(opts.html || '').includes('apprCloseNow'), 'Executive approval modal must not expose close-now checkbox');
      return { value: null }; // cancel before mutating so Supervisor can test full 2-step flow next
    }
  ];
  await trackEnv.TrackUI.approveProject('PRJ69-001');
  assert.strictEqual(ticketDoc.status, 'รอพิจารณาอนุมัติ');

  // 2d. Supervisor executes 2-step flow: Step 1 Approve -> 'อนุมัติแล้ว' (in progress) -> sees closeProject button
  trackEnv.currentRole = 'หัวหน้าช่าง'; // verify Thai alias works identically to 'Supervisor'
  trackEnv._inputs = {
    apprNote: { value: 'หัวหน้าช่างอนุมัติดำเนินการ' },
    apprBudget: { value: '30000' },
    apprCloseNow: { checked: false }
  };
  swalQueue = [
    (opts) => {
      assert(String(opts.html || '').includes('apprCloseNow'), 'Supervisor approval modal must offer close-now checkbox');
      return { value: { note: 'หัวหน้าช่างอนุมัติดำเนินการ', budget: '30000', closeNow: false } };
    }
  ];
  await trackEnv.TrackUI.approveProject('PRJ69-001');
  assert.strictEqual(ticketDoc.status, 'อนุมัติแล้ว');
  assert(ticketDoc.approvedBy.includes('หัวหน้าช่าง ทดสอบ'), 'approvedBy must record supervisor name');
  assert(detailEl.innerHTML.includes('TrackUI.closeProject(this.dataset.ticketId)') && detailEl.innerHTML.includes('data-ticket-id="PRJ69-001"'), 'Approved project must display closeProject button to Supervisor');

  // Ensure Executive does NOT see closeProject button on approved project and is blocked calling closeProject
  trackEnv.currentRole = 'Executive';
  await trackEnv.TrackUI.open('PRJ69-001');
  assert(!detailEl.innerHTML.includes('TrackUI.closeProject('), 'Executive must NOT see closeProject button');
  await trackEnv.TrackUI.closeProject('PRJ69-001');
  assert.strictEqual(lastSwalOpts.title, 'ไม่มีสิทธิ์');
  assert.strictEqual(ticketDoc.status, 'อนุมัติแล้ว');

  // 2e. Step 2: Supervisor closes approved project -> 'เสร็จสิ้น' while preserving approvedBy
  trackEnv.currentRole = 'Supervisor';
  await trackEnv.TrackUI.open('PRJ69-001');
  swalQueue = [
    () => ({ isConfirmed: true, value: { techName: 'หัวหน้าช่าง ทดสอบ', fixDetail: 'ดำเนินโครงการและตรวจรับเรียบร้อย', file: null, cost: '29500', receipt: null } })
  ];
  await trackEnv.TrackUI.closeProject('PRJ69-001');
  assert.strictEqual(ticketDoc.status, 'เสร็จสิ้น');
  assert(ticketDoc.closedBy.includes('หัวหน้าช่าง ทดสอบ'), 'closedBy must record supervisor');
  assert(ticketDoc.approvedBy.includes('หัวหน้าช่าง ทดสอบ'), 'approvedBy must stay intact after project closure');
  assert(detailEl.innerHTML.includes('โครงการอนุมัติและปิดโครงการแล้ว'), 'Closed approved project card must show completed summary');

  // 2f. One-click "approve and close now" flow by Admin on a fresh pending project
  const proj2 = {
    ticketId: 'PRJ69-002',
    type: 'project',
    subject: 'ซื้อครุภัณฑ์เร่งด่วน',
    status: 'รอพิจารณาอนุมัติ',
    reporter: 'ผู้แจ้ง 2'
  };
  listSnapCb({ forEach: fn => fn({ id: 'PRJ69-002', data: () => ({ ...proj2 }) }) });
  trackEnv.currentRole = 'Admin';
  trackEnv.firestoreDb.collection = () => ({
    doc: () => ({
      get: async () => ({ exists: true, id: proj2.ticketId, data: () => ({ ...proj2 }) }),
      onSnapshot: () => () => {},
      set: async (payload) => { Object.assign(proj2, payload); },
      update: async () => {}
    })
  });
  await trackEnv.TrackUI.open('PRJ69-002');
  assert(detailEl.innerHTML.includes('TrackUI.approveProject(this.dataset.ticketId)') && detailEl.innerHTML.includes('data-ticket-id="PRJ69-002"'));
  swalQueue = [
    () => ({ value: { note: 'จัดซื้อเสร็จเรียบร้อยแล้ว', budget: '12000', closeNow: true } })
  ];
  await trackEnv.TrackUI.approveProject('PRJ69-002');
  assert.strictEqual(proj2.status, 'เสร็จสิ้น');
  assert(proj2.closedBy && proj2.approvedBy, 'One-click approve+close must populate both approvedBy and closedBy');

  // 3. Code.gs preserves Approval_Note & Approver on project closure and separates approval vs survey LINE card
  const projRow = ['', 'โครงการทาสี', 'รายละเอียด', 'ครูทดสอบ', 'รอพิจารณาอนุมัติ', '', '', '', '', '', '', 'ตามคิว', 'อาคาร', 'อาคาร 1', '', '080', '', '', '', '', 'PRJ69-001'];
  const headerRow = new Array(21).fill('H'); headerRow[20] = 'TicketID';
  const grid = [headerRow, projRow];
  const lineSent = [];
  const fakeSheet = {
    getLastRow: () => grid.length,
    getLastColumn: () => 21,
    getDataRange: () => ({ getValues: () => grid }),
    getRange: (r, c) => ({
      getValue: () => (grid[r - 1] ? grid[r - 1][c - 1] : ''),
      setValue: (v) => { if (grid[r - 1]) grid[r - 1][c - 1] = v; }
    })
  };
  const gasEnv = {
    Logger: { log() {} },
    Utilities: { formatDate: () => '22/12/2026 16:30' },
    Session: { getScriptTimeZone: () => 'Asia/Bangkok' },
    CacheService: { getScriptCache: () => ({ get: () => null, put() {}, removeAll() {} }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { createTextOutput: t => ({ _t: t, setMimeType() { return this; } }), MimeType: { JSON: 'JSON', TEXT: 'TEXT' } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k === 'REQUIRE_ID_TOKEN' ? 'false' : '') }) },
    SpreadsheetApp: { openById: () => ({ getSheetByName: () => fakeSheet, insertSheet: () => fakeSheet }) },
    UrlFetchApp: {
      fetch: (url, opts) => {
        if (String(url).includes('api.line.me')) lineSent.push(JSON.parse(opts.payload));
        return { getResponseCode: () => 200, getContentText: () => '{}' };
      }
    }
  };
  vm.createContext(gasEnv);
  vm.runInContext(codeSrc, gasEnv, { filename: 'Code.gs' });
  vm.runInContext("CONFIG.LINE_CHANNEL_ACCESS_TOKENS = ['tok1'];", gasEnv);
  gasEnv.authorizeSensitiveAction_ = () => ({ ok: true });

  gasEnv.doPost({ postData: { contents: JSON.stringify({
    action: 'update_adv_task', tabType: 'project', ticketId: 'PRJ69-001',
    status: 'อนุมัติแล้ว', technician: 'หัวหน้าช่าง ทดสอบ', detail: '[อนุมัติแล้ว] อนุมัติดำเนินการ', cost: '30000'
  }) } });
  assert.strictEqual(grid[1][4], 'อนุมัติแล้ว');
  assert.strictEqual(grid[1][8], 'หัวหน้าช่าง ทดสอบ');
  assert.strictEqual(lineSent.length, 1);
  assert(!JSON.stringify(lineSent[0]).includes('action=survey'), 'Approval LINE card must not show premature survey button before project is closed');

  gasEnv.doPost({ postData: { contents: JSON.stringify({
    action: 'update_adv_task', tabType: 'project', ticketId: 'PRJ69-001',
    status: 'เสร็จสิ้น', technician: 'แอดมิน ปิดงาน', detail: '[ปิดโครงการ] เสร็จสมบูรณ์', cost: '29500', preserveApprover: true
  }) } });
  assert.strictEqual(grid[1][4], 'เสร็จสิ้น');
  assert.strictEqual(grid[1][8], 'หัวหน้าช่าง ทดสอบ', 'Project closure with preserveApprover must keep original Approver in Col 9');
  assert(grid[1][7].includes('[อนุมัติแล้ว]') && grid[1][7].includes('[ปิดโครงการ]'), 'Approval_Note in Col 8 must preserve approval comment and append closure note');
  assert.strictEqual(lineSent.length, 2);
  assert(JSON.stringify(lineSent[1]).includes('action=survey'), 'Project closure LINE card must include survey button');

  console.log('PASS Supervisor Project Workflow: Supervisor/Admin/Executive permissions, 2-step & one-click closure, NotificationHub, and Code.gs verified');
}

async function runSecurityHardeningTests() {
  const codeSrc = read('Code.gs');
  const mainSrc = read('src/js/modules/main.js');
  const trackSrc = read('src/js/modules/track.js');
  const chatSrc = read('src/js/modules/firebase-chat.js');
  const authHtml = read('src/pages/page-auth.html');
  const rulesSrc = read('firestore.rules');

  // Ensure edited modules parse cleanly (catches stray await in non-async functions, etc.)
  new vm.Script(trackSrc, { filename: 'track.js' });
  new vm.Script(chatSrc, { filename: 'firebase-chat.js' });

  // 1. Personal email removed from localhost dev login
  assert(!authHtml.includes('614144026.ptk@gmail.com'), 'page-auth.html must not contain personal gmail address');
  assert(authHtml.includes('admin.test@facility.local'), 'page-auth.html should use .local test email');

  // 2. Code.gs authorizeSensitiveAction_ fails closed & generateEmailHtml escapes HTML
  const secEnv = {
    Logger: { log() {} },
    Utilities: { formatDate: () => '24/12/2026 13:00' },
    Session: { getScriptTimeZone: () => 'Asia/Bangkok' },
    CacheService: { getScriptCache: () => ({ get: () => null, put() {}, removeAll() {} }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { createTextOutput: t => ({ _t: t, setMimeType() { return this; } }), MimeType: { JSON: 'JSON', TEXT: 'TEXT' } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => '' }) },
    SpreadsheetApp: { openById: () => ({ getSheetByName: () => null }) },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 401, getContentText: () => '{}' }) }
  };
  vm.createContext(secEnv);
  vm.runInContext(codeSrc, secEnv, { filename: 'Code.gs' });
  secEnv.getUserProfileFromFirestoreOrSheet_ = (email) => (
    email === 'admin@facility.local' ? { email, role: 'Admin', status: 'approved' }
      : (email === 'teacher@facility.local' ? { email, role: 'Teacher', status: 'approved' } : null)
  );

  // Default (REQUIRE_ID_TOKEN unset) requires token
  const missingTokRes = secEnv.authorizeSensitiveAction_('update_user', { apiKey: 'FACILITY_SECURE_API_v1', actorEmail: 'admin@facility.local' });
  assert.strictEqual(missingTokRes.ok, false, 'Default REQUIRE_ID_TOKEN must reject missing credential');

  // Even when REQUIRE_ID_TOKEN='false', missing identity or non-operational role must be rejected
  secEnv.PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k === 'REQUIRE_ID_TOKEN' ? 'false' : '') }) };
  const anonRes = secEnv.authorizeSensitiveAction_('update_user', { apiKey: 'FACILITY_SECURE_API_v1' });
  assert.strictEqual(anonRes.ok, false, 'Missing caller identity must fail closed');
  const teacherAdminRes = secEnv.authorizeSensitiveAction_('update_task_status', { apiKey: 'FACILITY_SECURE_API_v1', actorEmail: 'teacher@facility.local' });
  assert.strictEqual(teacherAdminRes.ok, false, 'Teacher role must be blocked from update_task_status');
  const teacherPushRes = secEnv.authorizeSensitiveAction_('send_fcm_push', { apiKey: 'FACILITY_SECURE_API_v1', actorEmail: 'teacher@facility.local' });
  assert.strictEqual(teacherPushRes.ok, true, 'Approved Teacher can trigger send_fcm_push on ticket submit');

  const safeEmail = secEnv.generateEmailHtml('<script>alert(1)</script>', 'javascript:alert(1)', '<b>A</b>', '<img src=x>', '"S"', 'D<script>');
  assert(!safeEmail.includes('<script>') && safeEmail.includes('&lt;script&gt;'), 'generateEmailHtml must escape HTML scripts');
  assert(safeEmail.includes('#265D5A'), 'generateEmailHtml must fallback invalid color to brand hex');

  // 3. Frontend showImageModal rejects non-HTTP(S) schemes & TrackUI scopes Teacher queries
  let swalCalled = 0;
  const imgEnv = {
    console, Math, JSON, Array, String, Number, Date, Set, Map,
    URLSearchParams,
    currentRole: 'Teacher',
    currentEmail: 'teacher@facility.local',
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    addEventListener() {},
    Swal: { fire: () => { swalCalled++; return Promise.resolve({}); } }
  };
  imgEnv.window = imgEnv;
  vm.createContext(imgEnv);
  vm.runInContext(mainSrc, imgEnv, { filename: 'main.js' });
  imgEnv.showImageModal('javascript:alert(1)');
  imgEnv.showImageModal('data:text/html,<script>alert(1)</script>');
  assert.strictEqual(swalCalled, 0, 'showImageModal must reject non-https URLs');
  imgEnv.showImageModal('https://drive.google.com/file/d/1234567890abcdef/view');
  assert.strictEqual(swalCalled, 1, 'showImageModal must open valid https URLs');

  // 4. firestore.rules isolates Teacher ticket & notification reads
  assert(rulesSrc.includes('isTicketReporter()'), 'firestore.rules must scope Teacher ticket reads');
  const ticketsBlock = rulesSrc.slice(rulesSrc.indexOf('match /tickets/{ticketId}') + 1).split('\n    match /')[0];
  const notifBlock = rulesSrc.slice(rulesSrc.indexOf('match /notifications/{notifId}') + 1).split('\n    match /')[0];
  assert(!/allow read:\s*if isApprovedUser\(\);/.test(ticketsBlock), 'tickets collection must not allow unfiltered read by any Teacher');
  assert(!/allow read,\s*create:\s*if isApprovedUser\(\);/.test(notifBlock), 'notifications must not allow broadcast read by Teacher');
  assert(ticketsBlock.includes('allow get: if isStaffOrAbove() || isTicketReporter();'), 'tickets get must require staff or reporter');
  assert(ticketsBlock.includes('allow list: if isStaffOrAbove() || (isApprovedUser() && resource.data.reporterEmail == authEmail());'), 'tickets list must require staff or direct reporterEmail equality');

  // 5. track.js & firebase-chat.js Teacher single-field scoping, create-only chat metadata & reporterEmail notif
  assert(trackSrc.includes(".where('reporterEmail', '==', myOpenEmail).get()"), 'track.js fallback open query for Teacher must use single-field reporterEmail query');
  assert(!trackSrc.includes(".where('reporterEmail', '==', myOpenEmail).where('ticketId'"), 'track.js must not chain reporterEmail + ticketId without composite index');
  assert(trackSrc.includes('!roomSnap || !roomSnap.exists') && !trackSrc.includes("doc(chatRoomId).set({\n              ticketId: docIdOf(job, id),\n              reporterEmail: chatOwnerEmail\n            }, { merge: true })"), 'track.js must check chat room existence before create instead of unconditional merge');
  assert(chatSrc.includes('!roomSnap || !roomSnap.exists'), 'firebase-chat.js must create chats/{roomId} metadata only when missing');
  assert(/NotificationHub\.publish\(\{[\s\S]*?reporterEmail:\s*notifReporterEmail/.test(chatSrc), 'firebase-chat.js must forward reporterEmail to NotificationHub.publish');

  console.log('PASS Security Hardening: Code.gs fail-closed auth & escaping, Teacher scoping, showImageModal guard, chat metadata & firestore.rules');
}

async function runTeacherRepairSubmissionTests() {
  const rulesSrc = read('firestore.rules');
  const pwaSrc = read('src/js/modules/pwa-install.js');
  const hubSrc = read('src/js/modules/notification-hub.js');
  const mdSrc = read('src/js/modules/master-data.js');
  const mainSrc = read('src/js/modules/main.js');

  // 1. Static assertions: case-insensitive user status/role, migratedAt, lean CEL rules, safe SW & optimistic toast guard
  assert(
    rulesSrc.includes("s == ''") &&
      rulesSrc.includes("s.lower() in ['approved', 'success']"),
    'firestore.rules isUserDocApproved() must tolerate mixed-case/empty status values'
  );
  assert(
    rulesSrc.includes("r != ''"),
    'firestore.rules isSignedInUserRole() must fall back to Teacher on empty string role'
  );
  assert(
    rulesSrc.includes("data.status.lower() in ['approved', 'success', 'pending', 'banned']") &&
      rulesSrc.includes("isOptionalUrlOrDash(data, 'picture')") &&
      rulesSrc.includes("'migratedAt'"),
    'firestore.rules isValidUser() must tolerate legacy status casing, picture dash/empty, migratedAt, and legacy timestamps'
  );
  assert(
    rulesSrc.includes("allow create: if canCreateTicket(request.resource.data);") &&
      rulesSrc.includes("isValidTicketCreateCore(d)") &&
      !rulesSrc.includes('function validStringLength') &&
      !rulesSrc.includes('isOptionalBool') &&
      rulesSrc.includes('isBoolOrNull(data.isStandalone)'),
    'firestore.rules must use lean single-lookup ticket validators and defined bool helper to avoid 1000-expression limit'
  );
  assert(
    rulesSrc.includes("counterId == 'tickets' && request.resource.data.keys().size() == 1"),
    'firestore.rules system_counters create must enforce single-key tickets counter init'
  );
  assert(
    pwaSrc.includes('const hadControllerAtStartup = Boolean(navigator.serviceWorker.controller);') &&
      pwaSrc.includes('if (hadControllerAtStartup && !refreshing)'),
    'pwa-install.js must not reload page during initial first-install SW activation (protects Google Login GSI)'
  );
  assert(
    hubSrc.includes('change.doc.metadata.hasPendingWrites'),
    'notification-hub.js must ignore unconfirmed local pending writes in ticket listener'
  );

  // 2. Runtime test: MasterData.load() uses DEFAULT_DATA fallback before login and skips unauthenticated Firestore reads
  let masterDataReadsBeforeLogin = 0;
  let masterDataAuthUser = null;
  let masterDataDocs = [];
  const mdStorage = new Map();
  const mdEnv = {
    console, Math, JSON, Array, String, Number, Boolean, Date, Set, Map, Promise, Error,
    setTimeout, clearTimeout,
    localStorage: {
      getItem: k => (mdStorage.has(k) ? mdStorage.get(k) : null),
      setItem: (k, v) => mdStorage.set(k, String(v)),
      removeItem: k => mdStorage.delete(k)
    },
    document: {
      readyState: 'complete',
      addEventListener() {},
      getElementById: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ value: '', textContent: '', appendChild() {}, className: '' })
    },
    firebaseAuth: { get currentUser() { return masterDataAuthUser; } },
    firebase: { auth: () => mdEnv.firebaseAuth, firestore: { FieldValue: { serverTimestamp: () => 'SERVER_TS' } } },
    firestoreDb: {
      batch: () => ({ set() {}, commit: async () => {} }),
      collection: name => ({
        doc: id => ({ set: async () => {} }),
        get: async () => {
          masterDataReadsBeforeLogin++;
          if (!masterDataAuthUser) {
            throw new Error('Unexpected unauthenticated master_data read');
          }
          return {
            empty: masterDataDocs.length === 0,
            forEach: fn => masterDataDocs.forEach(fn)
          };
        }
      })
    },
    initFirebase() {},
    sanitizeHtml: s => String(s || ''),
    extractDriveFileId: () => ''
  };
  mdEnv.window = mdEnv;
  vm.createContext(mdEnv);
  vm.runInContext(mdSrc, mdEnv, { filename: 'master-data.js' });

  const mdStateOffline = await mdEnv.MasterData.load();
  assert.strictEqual(masterDataReadsBeforeLogin, 0, 'MasterData.load() must skip Firestore read when firebaseAuth.currentUser is null');
  assert(Array.isArray(mdStateOffline.locations) && mdStateOffline.locations.length > 0, 'MasterData must populate default locations without Firestore access');
  assert(Array.isArray(mdStateOffline.departments) && mdStateOffline.departments.length > 0, 'MasterData must populate default departments without Firestore access');

  masterDataAuthUser = { email: 'teacher@school.ac.th' };
  masterDataDocs = [
    { id: 'locations', data: () => ({ items: [{ name: 'อาคาร 9 ทดสอบสด' }] }) }
  ];
  const mdStateLive = await mdEnv.MasterData.load(true);
  assert.strictEqual(masterDataReadsBeforeLogin, 1, 'MasterData.load(true) must query Firestore after Google Sign-In');
  assert(mdStateLive.locations.some(item => (typeof item === 'string' ? item : item && item.name) === 'อาคาร 9 ทดสอบสด'));

  // 3. Runtime test: submitRepair(), backgroundSubmitAndSync(), and promptAuthRecoveryOnSubmitError()
  let fbUser = null;
  let counterDocCalls = 0;
  let simulateTicketWritePermDenied = false;
  const savedTickets = new Map();
  const swalCalls = [];
  const formValues = new Map([
    ['subject', 'แอร์ไม่เย็น'],
    ['detail', ''],
    ['reporter', 'ครูทดสอบ'],
    ['department', 'กลุ่มสาระฯ วิทย์'],
    ['repair_location', 'ห้อง 101'],
    ['repair_inst', 'วพบ.'],
    ['contact', '0812345678'],
    ['incident_date', '2026-12-25T10:00']
  ]);
  const makeStubEl = id => ({
    id,
    get value() { return formValues.get(id) || ''; },
    set value(v) { formValues.set(id, v); },
    files: [],
    disabled: false,
    innerHTML: '',
    textContent: '',
    style: {},
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener() {},
    reset() {}
  });
  const elCache = new Map();
  const getEl = id => {
    if (!elCache.has(id)) elCache.set(id, makeStubEl(id));
    return elCache.get(id);
  };

  const mainStorage = new Map([
    ['logged_teacher', 'ครูทดสอบ'],
    ['logged_email', 'stale@wrong.ac.th'],
    ['logged_role', 'Teacher']
  ]);
  const mainSession = new Map();
  const mainEnv = {
    console, Math, JSON, Array, String, Number, Boolean, Date, Set, Map, Promise, Error, RegExp, URLSearchParams, AbortController,
    setTimeout, clearTimeout,
    location: { origin: 'https://parinyabtc69-txohu-dzwz.github.io', hostname: 'parinyabtc69-txohu-dzwz.github.io', href: 'https://parinyabtc69-txohu-dzwz.github.io/FaCiLiTy/', pathname: '/FaCiLiTy/', search: '' },
    navigator: { userAgent: 'Mozilla/5.0' },
    localStorage: {
      getItem: k => (mainStorage.has(k) ? mainStorage.get(k) : null),
      setItem: (k, v) => mainStorage.set(k, String(v)),
      removeItem: k => mainStorage.delete(k)
    },
    sessionStorage: {
      getItem: k => (mainSession.has(k) ? mainSession.get(k) : null),
      setItem: (k, v) => mainSession.set(k, String(v)),
      removeItem: k => mainSession.delete(k)
    },
    document: {
      readyState: 'complete',
      body: makeStubEl('body'),
      getElementById: id => getEl(id),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => makeStubEl('tmp')
    },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ status: 'success' }), json: async () => ({ status: 'success' }) }),
    Swal: {
      fire: async opts => {
        swalCalls.push(opts || {});
        return { isConfirmed: false };
      },
      close() {},
      showLoading() {}
    },
    google: { accounts: { id: { initialize() {}, renderButton() {} } } },
    firebaseAuth: {
      get currentUser() { return fbUser; },
      onAuthStateChanged() {},
      signOut: async () => { fbUser = null; }
    },
    firebase: {
      apps: [{}],
      initializeApp: () => ({}),
      auth: () => mainEnv.firebaseAuth,
      firestore: Object.assign(() => mainEnv.firestoreDb, {
        FieldValue: { serverTimestamp: () => 'SERVER_TS' },
        Timestamp: { fromDate: d => d }
      })
    },
    firestoreDb: {
      runTransaction: async fn => fn({
        get: async () => ({ exists: true, data: () => ({ building_69: 4 }) }),
        set() {},
        update() {}
      }),
      collection: name => ({
        doc: id => ({
          get: async () => {
            if (name === 'system_counters') counterDocCalls++;
            return { exists: false, data: () => null };
          },
          set: async data => {
            if (name === 'tickets') {
              if (simulateTicketWritePermDenied) {
                const err = new Error('Missing or insufficient permissions.');
                err.code = 'permission-denied';
                throw err;
              }
              savedTickets.set(id, data);
            }
          }
        })
      })
    },
    NotificationHub: { publish: async () => {} },
    MasterData: { load: async () => {} },
    openInExternalBrowser() {}
  };
  mainEnv.window = mainEnv;
  mainEnv.window.location = mainEnv.location;
  mainEnv.window.navigator = mainEnv.navigator;
  vm.createContext(mainEnv);
  vm.runInContext(mainSrc, mainEnv, { filename: 'main.js' });

  // 3a: Empty detail blocked before Firestore
  await mainEnv.submitRepair();
  assert.strictEqual(swalCalls.length, 1);
  assert.strictEqual(swalCalls[0].title, 'กรอกข้อมูลไม่ครบ');
  assert.strictEqual(savedTickets.size, 0);

  // 3b: Full fields but firebaseAuth.currentUser === null -> blocked with friendly Google re-auth prompt
  formValues.set('detail', 'น้ำแอร์หยดลงโต๊ะครู');
  await mainEnv.submitRepair();
  assert.strictEqual(counterDocCalls, 0, 'Must abort before touching system_counters when Firebase Auth user is null');
  assert.strictEqual(savedTickets.size, 0);
  assert.strictEqual(swalCalls[swalCalls.length - 1].title, 'กรุณายืนยันตัวตน Google อีกครั้ง');

  // Direct backgroundSubmitAndSync check confirms err.code === 'auth-required'
  let directAuthErr = null;
  try {
    await mainEnv.backgroundSubmitAndSync({ action: 'submit_repair' }, 'building', 'S', 'D', 'R', '', 'L', '', '');
  } catch (err) {
    directAuthErr = err;
  }
  assert(directAuthErr && directAuthErr.code === 'auth-required', 'backgroundSubmitAndSync must throw code=auth-required without Firebase Auth');

  // 3c: Signed-in Teacher with mismatched stale email -> reporterEmail synced from fbUser.email.toLowerCase()
  fbUser = { email: 'Teacher.Alice@School.ac.th', displayName: 'Alice', getIdToken: async () => 'tok' };
  await mainEnv.submitRepair();
  assert.strictEqual(savedTickets.size, 1, 'Authenticated Teacher submission must write ticket to Firestore');
  const [createdDoc] = Array.from(savedTickets.values());
  assert.strictEqual(createdDoc.reporterEmail, 'teacher.alice@school.ac.th');
  assert.strictEqual(createdDoc.type, 'building');
  assert.strictEqual(createdDoc.status, 'รอดำเนินการ');
  assert.strictEqual(mainStorage.get('logged_email'), 'teacher.alice@school.ac.th');

  // 3d: Firestore permission-denied when signed in shows localized Thai error (never raw English only)
  simulateTicketWritePermDenied = true;
  formValues.set('subject', 'หลอดไฟขาด');
  formValues.set('detail', 'ไฟหน้ากระดานดับ 2 ดวง');
  formValues.set('reporter', 'ครูทดสอบ');
  formValues.set('repair_location', 'ห้อง 101');
  await mainEnv.submitRepair();
  assert.strictEqual(swalCalls[swalCalls.length - 1].title, 'บัญชีไม่มีสิทธิ์ส่งรายการ (Permission Denied)');

  // 3e: Frontend syncSessionUserFromFirestore accepts mixed-case 'Approved' & 'Success' status without kicking user out
  mainEnv.firestoreDb = {
    collection: name => ({
      doc: () => ({
        get: async () => ({
          exists: true,
          data: () => ({ name: 'ครูผู้แจ้ง', role: 'Teacher', status: 'Approved' })
        })
      })
    })
  };
  const mixedSyncRes = await mainEnv.syncSessionUserFromFirestore();
  assert(
    mixedSyncRes && mixedSyncRes.status === 'approved' && mainStorage.get('logged_email') === 'teacher.alice@school.ac.th',
    'syncSessionUserFromFirestore must normalize and allow mixed-case Approved status'
  );

  console.log('PASS Teacher Repair Submission: validation, auth-required guard, reporterEmail sync, MasterData fallback, SW reload guard, mixed-case status & lean rules verified');
}

(async () => {
  runStaticChecks();
  await runFirebaseAuthAndSessionTests();
  await runServerGuardTest();
  await runRoleTestNotificationChecks();
  runCalibrationProvenanceTests();
  await runSupervisorProjectWorkflowTests();
  await runSecurityHardeningTests();
  await runTeacherRepairSubmissionTests();
  console.log('\nALL V6 PHASE 4 REGRESSION TESTS PASSED!');
  process.exit(0);
})().catch(err => {
  console.error('REGRESSION TEST FAILED:', err);
  process.exit(1);
});
