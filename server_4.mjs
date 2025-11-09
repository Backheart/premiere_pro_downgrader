// server_3.mjs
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

// Configure 7z path (adjust if needed)
const FULL_7Z_PATH = 'C:\\Program Files\\7-Zip\\7z.exe'; // or '7z' if on PATH

// Uploads
const UPLOAD_DIR = path.join(__dirname, 'uploads');
await fs.mkdir(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage, limits: { fileSize: 1024 * 1024 * 1024 } }); // 1GB limit, adjust

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));

// ---------- Helpers ----------

/**
 * Try to recover XML from buffer using heuristics:
 * - GZIP -> gunzip (then check for XML or nested ZIP)
 * - ZIP -> adm-zip direct read
 * - Binary scan for <?xml ... </PremiereData> or </Project>
 * - 7z extraction fallback when originalPath provided
 */
async function recoverXmlFromBuffer(buf, originalPath = null) {
  const headerHex = buf.slice(0, 4).toString('hex');

  // 1) GZIP
  if (headerHex.startsWith('1f8b')) {
    try {
      const ungz = zlib.gunzipSync(buf);
      const txt = ungz.toString('utf8');
      if (txt.includes('<?xml')) return txt;
      const innerHeader = ungz.slice(0, 4).toString('hex');
      if (innerHeader === '504b0304') {
        try {
          const zip = new AdmZip(ungz);
          const ent = zip.getEntries().find(e =>
            e.entryName === '.File' || e.entryName.endsWith('.File') || e.entryName.toLowerCase().endsWith('.xml')
          );
          if (ent) return ent.getData().toString('utf8');
        } catch (e) { /* fallthrough */ }
      }
    } catch (e) { /* continue */ }
  }

  // 2) ZIP (central dir present)
  if (headerHex === '504b0304') {
    try {
      const zip = new AdmZip(buf);
      const ent = zip.getEntries().find(e =>
        e.entryName === '.File' || e.entryName.endsWith('.File') || e.entryName.toLowerCase().endsWith('.xml')
      );
      if (ent) return ent.getData().toString('utf8');
    } catch (e) { /* invalid central dir -> continue */ }
  }

  // 3) Binary scan for XML
  const xmlStartIdx = buf.indexOf(Buffer.from('<?xml'));
  if (xmlStartIdx !== -1) {
    const endTag = Buffer.from('</PremiereData>');
    let endIdx = buf.indexOf(endTag, xmlStartIdx);
    if (endIdx === -1) {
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
    } catch (e) { /* continue */ }
  }

  // 4) 7z extraction fallback (if we have originalPath)
  if (originalPath) {
    const tmpDir = path.join(os.tmpdir(), `prproj-extract-${Date.now()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    const exe = FULL_7Z_PATH || '7z';
    try {
      await new Promise((resolve, reject) => {
        const args = ['e', originalPath, '.File', `-o${tmpDir}`, '-y'];
        const p = spawn(exe, args, { stdio: 'inherit' });
        p.on('error', reject);
        p.on('close', code => (code === 0 ? resolve() : reject(new Error('7z exited ' + code))));
      });
      const extracted = path.join(tmpDir, '.File');
      if (existsSync(extracted)) {
        const xmlText = await fs.readFile(extracted, 'utf8');
        try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch (e) {}
        return xmlText;
      }
      try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch (e) {}
    } catch (e) {
      try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch (er) {}
      throw e;
    }
  }

  throw new Error('Could not recover XML: not ZIP, not GZIP, and no XML marker found');
}

/** Sanitize XML prologue, strip BOM and set PremiereData and Project Version attributes */
function sanitizeAndSetVersions(xmlText, targetVersion) {
  if (!xmlText) return xmlText;
  if (xmlText.charCodeAt(0) === 0xFEFF) xmlText = xmlText.slice(1);
  xmlText = xmlText.replace(/<\?xml\s+version=.*?\?>/i, '<?xml version="1.0" encoding="UTF-8"?>');
  xmlText = xmlText.replace(/(<PremiereData\b[^>]*\bVersion=")(\d+)(")/i, (m, p1) => p1 + targetVersion + '"');
  xmlText = xmlText.replace(/(<Project\b[^>]*\bVersion=")(\d+)(")/i, (m, p1) => p1 + targetVersion + '"');
  return xmlText;
}

/** Repack preserving all extracted files using 7z: extract all -> overwrite .File -> create new zip */
async function repackWith7zPreserveAll(originalPrprojPath, updatedXml, outPrprojPath) {
  const tmpDir = path.join(os.tmpdir(), `prproj-repack-${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  // extract everything (x preserves directory structure)
  await new Promise((resolve, reject) => {
    const args = ['x', originalPrprojPath, `-o${tmpDir}`, '-y'];
    const p = spawn(FULL_7Z_PATH, args, { stdio: 'inherit' });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve() : reject(new Error('7z extract failed: ' + code))));
  });

  // find .File recursively
  async function findFile(root, name) {
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      const entries = await fs.readdir(cur, { withFileTypes: true });
      for (const ent of entries) {
        const p = path.join(cur, ent.name);
        if (ent.isFile() && ent.name === name) return p;
        if (ent.isDirectory()) stack.push(p);
      }
    }
    return null;
  }

  const extractedFilePath = await findFile(tmpDir, '.File');
  const targetPath = extractedFilePath || path.join(tmpDir, '.File');
  await fs.writeFile(targetPath, Buffer.from(updatedXml, 'utf8'));

  // pack all files in tmpDir into outPrprojPath
  await new Promise((resolve, reject) => {
    const args = ['a', '-tzip', outPrprojPath, '*'];
    const p = spawn(FULL_7Z_PATH, args, { cwd: tmpDir, stdio: 'inherit' });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve() : reject(new Error('7z pack failed: ' + code))));
  });

  const outBuf = await fs.readFile(outPrprojPath);
  try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch (e) {}
  return outBuf;
}

// ---------- Routes ----------

app.get('/', (req, res) => res.render('index', { message: null }));

app.post('/downgrade', upload.single('prproj'), async (req, res) => {
  if (!req.file) return res.status(400).render('index', { message: 'No file uploaded' });

  const originalPath = req.file.path;
  const originalName = req.file.originalname;
  const targetVersion = String(req.body.targetVersion || '20');

  async function cleanupTemp(paths = []) {
    try { if (originalPath && existsSync(originalPath)) await fs.unlink(originalPath); } catch (e) {}
    for (const p of paths) {
      try { if (await fs.stat(p).then(() => true).catch(() => false)) await fs.rm(p, { recursive: true, force: true }); } catch (e) {}
    }
  }

  try {
    if (!/\.prproj$/i.test(originalName)) {
      await cleanupTemp();
      return res.status(400).render('index', { message: 'Please upload a .prproj file' });
    }

    // read buffer (supports memoryStorage if used)
    const buf = req.file.buffer ? req.file.buffer : await fs.readFile(originalPath);

    // attempt recovery
    let xmlText;
    let heuristicUsed = 'none';
    try {
      // peek header for logs
      console.log('uploaded header:', buf.slice(0, 16).toString('hex'));
      xmlText = await recoverXmlFromBuffer(buf, originalPath);
      heuristicUsed = 'recovered';
    } catch (recoverErr) {
      console.warn('automatic recovery failed:', recoverErr.message);
      await cleanupTemp();
      return res.status(500).render('index', { message: 'Could not recover project XML: ' + recoverErr.message });
    }

    // sanitize and set versions
    const updatedXml = sanitizeAndSetVersions(xmlText, targetVersion);

    // Prefer to preserve original archive layout: repack with 7z
    try {
      const tmpOut = path.join(os.tmpdir(), `out-${Date.now()}.prproj`);
      const finalBuffer = await repackWith7zPreserveAll(originalPath, updatedXml, tmpOut);

      console.log('repacked header:', finalBuffer.slice(0, 4).toString('hex')); // should be 504b0304

      const outName = originalName.replace(/\.prproj$/i, '') + `_downgraded_v${targetVersion}.prproj`;
      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${outName}"`
      });
      res.send(finalBuffer);

      try { await fs.unlink(tmpOut); } catch (e) {}
      await cleanupTemp([/* no extra tmp dirs here */]);
      return;
    } catch (repackErr) {
      console.error('repackWith7zPreserveAll failed:', repackErr);
      // As a final fallback, build a minimal zip with only .File (less ideal)
      const minimalZip = new AdmZip();
      minimalZip.addFile('.File', Buffer.from(updatedXml, 'utf8'));
      const outBuffer = minimalZip.toBuffer();
      const outName = originalName.replace(/\.prproj$/i, '') + `_downgraded_v${targetVersion}_minimal.prproj`;
      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${outName}"`
      });
      res.send(outBuffer);
      await cleanupTemp();
      return;
    }
  } catch (err) {
    console.error('downgrade error:', err);
    await cleanupTemp();
    return res.status(500).render('index', { message: 'Server error: ' + err.message });
  }
});

// ---------- Start ----------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));