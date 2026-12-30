/**
 * One-step start for people who downloaded the ZIP. The "Start on Windows" and
 * "Start on Mac" files run this. It needs no API keys: it downloads the data
 * the daily refresh already published, builds the report, and opens it.
 *
 * The report goes in my-report/, which is rebuilt on every run. Scoring uses the
 * project's current screener.js, with the copy in this folder as a backup.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DATA_URL = 'https://codeload.github.com/kellyc515/sp500-screener/tar.gz/refs/heads/state';
const SCREENER_URL = 'https://raw.githubusercontent.com/kellyc515/sp500-screener/main/screener.js';
const OUT_DIR = path.join(__dirname, 'my-report');
const REPORT = path.join(OUT_DIR, 'screener-report.html');

function openInBrowser(file) {
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [file]]
    : process.platform === 'darwin' ? ['open', [file]]
      : ['xdg-open', [file]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // the path is printed below either way
  child.unref();
}

async function downloadData(dir) {
  const res = await fetch(DATA_URL, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error('GitHub answered with HTTP ' + res.status);
  fs.writeFileSync(path.join(dir, 'data.tar.gz'), Buffer.from(await res.arrayBuffer()));
  // tar ships with macOS, Linux, and Windows 10 or newer. Relative names only:
  // some versions of tar read "C:" in a path as the name of another computer.
  const tar = spawnSync('tar', ['-xzf', 'data.tar.gz', '--strip-components=1'], { cwd: dir, encoding: 'utf8' });
  if (tar.error || tar.status !== 0) throw new Error('could not unpack the data (' + (tar.error ? tar.error.message : tar.stderr.trim()) + ')');
  fs.rmSync(path.join(dir, 'data.tar.gz'));
  if (!fs.existsSync(path.join(dir, 'companies.json'))) throw new Error('the downloaded data is incomplete');
}

// An older download keeps working with newer data this way.
async function getScreener(dir) {
  const target = path.join(dir, 'screener.js');
  try {
    const res = await fetch(SCREENER_URL, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    fs.writeFileSync(target, await res.text());
  } catch {
    fs.copyFileSync(path.join(__dirname, 'screener.js'), target);
  }
}

async function main() {
  // Build in a temporary folder first, so a failed run keeps the last report.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp500-screener-'));
  try {
    console.log('\n  1 of 3  Downloading the latest stock data...');
    await downloadData(temp);

    console.log('  2 of 3  Scoring the S&P 500...');
    await getScreener(temp);
    const run = spawnSync(process.execPath, ['screener.js'], { cwd: temp, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (run.status !== 0 || !fs.existsSync(path.join(temp, 'screener-report.html'))) {
      throw new Error('could not build the report\n' + (run.stderr || '').trim());
    }

    fs.rmSync(OUT_DIR, { recursive: true, force: true });
    fs.cpSync(temp, OUT_DIR, { recursive: true });
  } catch (err) {
    console.error('\n  Something went wrong: ' + err.message);
    if (!fs.existsSync(REPORT)) {
      console.error('  Check your internet connection and try again.');
      console.error('  You can also use the website: https://kellyc515.github.io/sp500-screener/\n');
      process.exitCode = 1;
      return;
    }
    console.error('  Opening your last report instead.');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }

  console.log('  3 of 3  Opening the report in your browser...');
  openInBrowser(REPORT);
  console.log('\n  Done. If it did not open, double-click this file:\n  ' + REPORT + '\n');
}

main();
