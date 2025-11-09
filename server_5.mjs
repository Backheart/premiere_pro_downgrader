import express from 'express';
import multer from 'multer';
import AdmZip from 'adm-zip';
import path from 'path';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import zlib from 'zlib';


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


// ✅ Add this function right here
function sanitizeAndSetVersions(xmlText, targetVersion) {
  if (!xmlText) return xmlText;
  if (xmlText.charCodeAt(0) === 0xFEFF) xmlText = xmlText.slice(1);
  xmlText = xmlText.replace(/<\?xml\s+version=.*?\?>/i, '<?xml version="1.0" encoding="UTF-8"?>');
  xmlText = xmlText.replace(/(<PremiereData\b[^>]*\bVersion=")(\d+)(")/i, (m, p1) => p1 + '3"');
  xmlText = xmlText.replace(/(<Project\b[^>]*\bVersion=")(\d+)(")/i, (m, p1) => p1 + targetVersion + '"');
  return xmlText;
}



// Helper: attempt to recover XML from a Buffer using multiple heuristics
async function recoverXmlFromBuffer(buf, originalPath = null) {
  const headerHex = buf.slice(0,4).toString('hex');

  // 1) GZIP header -> try gunzip
  if (headerHex.startsWith('1f8b')) {
    try {
      const ungz = zlib.gunzipSync(buf);
      const txt = ungz.toString('utf8');
      if (txt.includes('<?xml')) return txt;
      // If gunzip gave a zip container, try adm-zip on it next
      const innerHeader = ungz.slice(0,4).toString('hex');
      if (innerHeader === '504b0304') {
        try {
          const zip = new AdmZip(ungz);
          const ent = zip.getEntries().find(e => e.entryName === '.File' || e.entryName.endsWith('.File') || e.entryName.toLowerCase().endsWith('.xml'));
          if (ent) return ent.getData().toString('utf8');
        } catch (e) {
          // fallthrough to xml-scan
        }
      }
    } catch (e) {
      // continue to next heuristics
    }
  }

  // 2) If buffer looks like ZIP, try adm-zip (central dir present)
  if (headerHex === '504b0304') {
    try {
      const zip = new AdmZip(buf);
      const ent = zip.getEntries().find(e => e.entryName === '.File' || e.entryName.endsWith('.File') || e.entryName.toLowerCase().endsWith('.xml'));
      if (ent) return ent.getData().toString('utf8');
    } catch (e) {
      // adm-zip failed (invalid central dir); continue to binary-scan
    }
  }

  // 3) Binary scan for embedded XML marker <?xml ... </PremiereData>
  const xmlStartIdx = buf.indexOf(Buffer.from('<?xml'));
  if (xmlStartIdx !== -1) {
    const endTag = Buffer.from('</PremiereData>');
    let endIdx = buf.indexOf(endTag, xmlStartIdx);
    if (endIdx === -1) {
      // fallback to closing </Project> if PremiereData not present
      const altTag = Buffer.from('</Project>');
      endIdx = buf.indexOf(altTag, xmlStartIdx);
      if (endIdx !== -1) endIdx += altTag.length;
    } else {
      endIdx += endTag.length;
    }
    if (endIdx === -1) endIdx = buf.length;
    try {
      const xmlBuf = buf.slice(xmlStartIdx, endIdx);
      const xmlText = xmlBuf.toString('utf8');
      if (xmlText.includes('<?xml')) return xmlText;
    } catch (e) {
      // continue
    }
  }

  // 4) Last-resort: if a filesystem path for the upload exists, try 7z extraction
  if (originalPath) {
    // spawn 7z to extract .File; expects 7z on PATH or FULL_7Z_PATH configured in your file
    const tmpDir = path.join(os.tmpdir(), `prproj-extract-${Date.now()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    const exe = typeof FULL_7Z_PATH !== 'undefined' ? FULL_7Z_PATH : '7z';
    await new Promise((resolve, reject) => {
      const args = ['e', originalPath, '.File', `-o${tmpDir}`, '-y'];
      const p = spawn(exe, args, { stdio: 'inherit' });
      p.on('error', reject);
      p.on('close', code => code === 0 ? resolve() : reject(new Error('7z exited ' + code)));
    }).catch(async (err) => {
      // cleanup and rethrow
      try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch (e) {}
      throw err;
    });

    const extracted = path.join(tmpDir, '.File');
    if (existsSync(extracted)) {
      const xmlText = await fs.readFile(extracted, 'utf8');
      // cleanup
      try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch (e) {}
      return xmlText;
    } else {
      try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch (e) {}
    }
  }

  throw new Error('Could not recover XML: not ZIP, not GZIP, and no XML marker found');
}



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



// Replace your POST /downgrade handler with this integrated handler
app.post('/downgrade', upload.single('prproj'), async (req, res) => {
  if (!req.file) return res.status(400).render('index', { message: 'No file uploaded' });

  const originalPath = req.file.path; // may be undefined if memoryStorage used
  const originalName = req.file.originalname;
  const targetVersion = String(req.body.targetVersion || '20');

  // best-effort cleanup helper
  async function cleanupTemp(paths = []) {
    try { if (originalPath && existsSync(originalPath)) await fs.unlink(originalPath); } catch (e) {}
    for (const p of paths) {
      try { if (await fs.stat(p).then(()=>true).catch(()=>false)) await fs.rm(p, { recursive: true, force: true }); } catch (e) {}
    }
  }

  try {
    if (!/\.prproj$/i.test(originalName)) {
      await cleanupTemp();
      return res.status(400).render('index', { message: 'Please upload a .prproj file' });
    }

    // Read buffer (diskStorage) or buffer directly (if memoryStorage)
    const buf = req.file.buffer ? req.file.buffer : await fs.readFile(originalPath);

    // Attempt to recover XML using all heuristics
    let xmlText;
    try {
      xmlText = await recoverXmlFromBuffer(buf, originalPath);
    } catch (recoverErr) {
      console.log('header:', buf.slice(0,16).toString('hex'))
      console.warn('automatic recovery failed:', recoverErr.message);
      await cleanupTemp();
      return res.status(500).render('index', { message: 'Could not recover project XML: ' + recoverErr.message });
    }

    // ✅ Sanitize and set versions
   const updatedXml = sanitizeAndSetVersions(xmlText, targetVersion);

    // Build minimal prproj (ZIP with .File)
    const outZip = new AdmZip();
    outZip.addFile('.File', Buffer.from(updatedXml, 'utf8'));
    const outBuffer = outZip.toBuffer();
    const outName = originalName.replace(/\.prproj$/i, '') + `_downgraded_v${targetVersion}.prproj`;

    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${outName}"`
    });
    res.send(outBuffer);

    await cleanupTemp();
  } catch (err) {
    console.error('downgrade error:', err);
    await cleanupTemp();
    return res.status(500).render('index', { message: 'Server error: ' + err.message });
  }
});


const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));