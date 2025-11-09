import express from 'express';
import multer from 'multer';
import AdmZip from 'adm-zip';
import path from 'path';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


// If 7z is not on PATH, set this to the absolute executable path, e.g. "C:\\Program Files\\7-Zip\\7z.exe"
const FULL_7Z_PATH = 'C:\\Program Files\\7-Zip\\7z.exe'; // or '/usr/bin/7z', or 'C:\\Program Files\\7-Zip\\7z.exe'

const UPLOAD_DIR = path.join(__dirname, 'uploads');
await fs.mkdir(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage, limits: { fileSize: 400 * 1024 * 1024 } }); // adjust limit

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));

function modifyXmlVersion(xmlText, targetVersion = '20') {
  const rx = /(<Project\b[^>]*\bVersion=")(\d+)(")/i;
  if (!rx.test(xmlText)) return null;
  return xmlText.replace(rx, (m, p1) => p1 + targetVersion + '"');
}

function spawn7zExtract(prprojPath, outDir) {
  return new Promise((resolve, reject) => {
    // Example args: e <archive> .File -o<outDir> -y
    const exe = FULL_7Z_PATH;
    const args = ['e', prprojPath, '.File', `-o${outDir}`, '-y'];
    const proc = spawn(exe, args, { stdio: 'inherit' });

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(`7z exited with code ${code}`));
      const outPath = path.join(outDir, '.File');
      if (!existsSync(outPath)) return reject(new Error('.File not extracted by 7z'));
      return resolve(outPath);
    });
  });
}

app.get('/', (req, res) => res.render('index', { message: null }));

app.post('/downgrade', upload.single('prproj'), async (req, res) => {
  if (!req.file) return res.status(400).render('index', { message: 'No file uploaded' });

  const originalPath = req.file.path;
  const originalName = req.file.originalname;
  const targetVersion = String(req.body.targetVersion || '20');

  // helper to cleanup uploaded file
  async function cleanupTemp(tempPaths = []) {
    try {
      if (originalPath && existsSync(originalPath)) await fs.unlink(originalPath);
    } catch (e) { console.warn('failed to remove upload', e.message); }
    for (const p of tempPaths) {
      try {
        if (await fs.stat(p).then(() => true).catch(() => false)) {
          const st = await fs.stat(p);
          if (st.isDirectory()) await fs.rm(p, { recursive: true, force: true });
          else await fs.unlink(p);
        }
      } catch (e) { /* best-effort */ }
    }
  }

  try {
    if (!/\.prproj$/i.test(originalName)) {
      await cleanupTemp();
      return res.status(400).render('index', { message: 'Please upload a .prproj file' });
    }

    // Try adm-zip directly
    try {
      const buf = await fs.readFile(originalPath);
      const zip = new AdmZip(buf);
      const entries = zip.getEntries();
      const fileEntry = entries.find(e => e.entryName === '.File' || e.entryName.endsWith('.File') || e.entryName.toLowerCase().endsWith('.xml'));
      if (!fileEntry) throw new Error('.File not found inside archive (adm-zip path)');

      const xml = fileEntry.getData().toString('utf8');
      const updatedXml = modifyXmlVersion(xml, targetVersion);
      if (!updatedXml) throw new Error('Project Version attribute not found in .File (adm-zip path)');

      zip.updateFile(fileEntry.entryName, Buffer.from(updatedXml, 'utf8'));
      const outBuffer = zip.toBuffer();
      const outName = originalName.replace(/\.prproj$/i, '') + `_downgraded_v${targetVersion}.prproj`;

      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${outName}"`
      });
      res.send(outBuffer);
      await cleanupTemp();
      return;
    } catch (admErr) {
      console.warn('adm-zip failed, falling back to 7z:', admErr.message);
      // continue to 7z fallback
    }

    // 7-Zip fallback: extract .File and rebuild minimal prproj
    const tmpDir = path.join(os.tmpdir(), `prproj-extract-${Date.now()}`);
    await fs.mkdir(tmpDir, { recursive: true });

    try {
      const extractedPath = await spawn7zExtract(originalPath, tmpDir);
      const xmlText = await fs.readFile(extractedPath, 'utf8');
      const updatedXml = modifyXmlVersion(xmlText, targetVersion);
      if (!updatedXml) throw new Error('Project Version attribute not found in extracted .File (7z path)');

      // Rebuild minimal archive containing .File
      const newZip = new AdmZip();
      newZip.addFile('.File', Buffer.from(updatedXml, 'utf8'));
      const outBuffer = newZip.toBuffer();

      const outName = originalName.replace(/\.prproj$/i, '') + `_downgraded_v${targetVersion}.prproj`;
      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${outName}"`
      });
      res.send(outBuffer);
      await cleanupTemp([tmpDir]);
      return;
    } catch (sevenErr) {
      // 7z failed as well
      console.error('7-Zip fallback failed:', sevenErr);
      await cleanupTemp([tmpDir]);
      return res.status(500).render('index', { message: 'Failed to recover .File using 7-Zip: ' + sevenErr.message });
    }
  } catch (err) {
    console.error('Unexpected error:', err);
    await cleanupTemp();
    return res.status(500).render('index', { message: 'Server error: ' + err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));