const fs = require('fs');
const path = require('path');

const srcDir = path.join(__dirname, 'src');
const indexHtmlPath = path.join(__dirname, 'index.html');

let htmlTemplate = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8').replace(/^\uFEFF/, '');

// replace CSS
const cssFiles = fs.readdirSync(path.join(srcDir, 'css')).filter(f => f.endsWith('.css'));
let cssContent = '';
for (const file of cssFiles) {
  cssContent += fs.readFileSync(path.join(srcDir, 'css', file), 'utf8').replace(/^\uFEFF/, '') + '\n';
}
htmlTemplate = htmlTemplate.replace('/* INCLUDE_CSS */', () => cssContent);
// replace JS
const jsModulesDir = path.join(srcDir, 'js', 'modules');
let jsApp = '';

// Explicit load order to prevent reference errors for global variables
const loadOrder = [
  'firebase-config.js',
  'firebase-chat.js',
  'master-data.js',
  'qrcode.js',
  'main.js',
  'track.js',
  'chime-sound.js',
  'notification-hub.js',
  'pwa-install.js'
];

if (fs.existsSync(jsModulesDir)) {
  const allFiles = fs.readdirSync(jsModulesDir).filter(f => f.endsWith('.js') && !f.toLowerCase().includes('backup') && !f.toLowerCase().includes('.bak'));
  
  // Load explicitly ordered files first
  for (const file of loadOrder) {
    if (allFiles.includes(file)) {
      jsApp += fs.readFileSync(path.join(jsModulesDir, file), 'utf8').replace(/^\uFEFF/, '') + '\n\n';
    }
  }
  
  // Load any remaining files
  for (const file of allFiles) {
    if (!loadOrder.includes(file)) {
      jsApp += fs.readFileSync(path.join(jsModulesDir, file), 'utf8').replace(/^\uFEFF/, '') + '\n\n';
    }
  }
}

// Fallback to old app.js if still migrating
const oldAppJsPath = path.join(srcDir, 'js', 'app.js');
if (fs.existsSync(oldAppJsPath)) {
  jsApp += fs.readFileSync(oldAppJsPath, 'utf8').replace(/^\uFEFF/, '') + '\n';
}

htmlTemplate = htmlTemplate.replace('<!-- INCLUDE_JS -->', () => jsApp);

// replace components
const pagesDir = path.join(srcDir, 'pages');
if (fs.existsSync(pagesDir)) {
  const pageFiles = fs.readdirSync(pagesDir).filter(f => f.endsWith('.html'));
  let pagesContent = '';
  for (const pageFile of pageFiles) {
    pagesContent += fs.readFileSync(path.join(pagesDir, pageFile), 'utf8').replace(/^\uFEFF/, '') + '\n';
  }
  htmlTemplate = htmlTemplate.replace('<!-- INCLUDE_PAGES -->', () => pagesContent);
}

// บันทึก index_app.html เสมอ
const forceLive = process.argv.includes('--live') || process.env.FORCE_LIVE === '1';
const indexAppPath = path.join(__dirname, 'index_app.html');
fs.writeFileSync(indexAppPath, htmlTemplate);

// ถ้าอยู่ในโหมดปิดปรับปรุงระบบ ให้คงหน้า maintenance ไว้ที่ index.html เว้นแต่สั่ง --live
const isMaintenanceMode = !forceLive && fs.existsSync(indexHtmlPath) && fs.readFileSync(indexHtmlPath, 'utf8').includes('ปิดปรับปรุงระบบชั่วคราว');
if (!isMaintenanceMode) {
  fs.writeFileSync(indexHtmlPath, htmlTemplate);
  console.log(forceLive ? '[Production Live Forced] index.html restored and live!' : '[Production Online Mode] index.html updated and live!');
} else {
  console.log('[Maintenance Mode Active] index.html preserved as maintenance page. index_app.html updated.');
}
console.log('Build successful!');
