// gen-pdf.cjs — HTML → PDF via Puppeteer/Chrome (cross-platform).
//
// Uso:
//   node gen-pdf.cjs <input.html> <output.pdf> [--landscape] [--no-bg]
//
// Exemplos:
//   node gen-pdf.cjs ./guide-update.html ~/Downloads/Guide.pdf
//   node gen-pdf.cjs report.html out.pdf --landscape
//
// Caso input/output não sejam passados, usa defaults (guide-update.html no mesmo dir e ~/Documents/output.pdf).

const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const os = require('os');

function findChrome() {
  const home = os.homedir();
  let paths = [];

  if (process.platform === 'darwin') {
    paths = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
  } else if (process.platform === 'win32') {
    paths = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ];
  } else {
    paths = [
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
    ];
  }

  for (const p of paths) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function parseArgs(argv) {
  const flags = new Set();
  const positional = [];
  for (const a of argv) {
    if (a.startsWith('--')) flags.add(a.slice(2));
    else positional.push(a);
  }
  return { positional, flags };
}

(async () => {
  const { positional, flags } = parseArgs(process.argv.slice(2));

  const htmlPath = path.resolve(positional[0] || path.join(__dirname, 'guide-update.html'));
  const pdfPath = path.resolve(positional[1] || path.join(os.homedir(), 'Documents', 'output.pdf'));

  if (!fs.existsSync(htmlPath)) {
    console.error(`[gen-pdf] HTML não encontrado: ${htmlPath}`);
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });

  const chromePath = findChrome();
  const launchOpts = {
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  };
  if (chromePath) launchOpts.executablePath = chromePath;

  let browser;
  try {
    browser = await puppeteer.launch(launchOpts);
    const page = await browser.newPage();

    const fileUrl = 'file://' + htmlPath.replace(/\\/g, '/');
    await page.goto(fileUrl, { waitUntil: 'networkidle0', timeout: 30000 });

    await page.pdf({
      path: pdfPath,
      format: 'A4',
      landscape: flags.has('landscape'),
      printBackground: !flags.has('no-bg'),
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
    });

    console.log(JSON.stringify({ ok: true, input: htmlPath, output: pdfPath }));
  } catch (err) {
    console.error('[gen-pdf] erro:', err.message);
    process.exit(2);
  } finally {
    if (browser) try { await browser.close(); } catch {}
  }
})();
