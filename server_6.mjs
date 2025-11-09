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

// 🔧 Path to 7-Zip executable (adjust if needed)
const FULL_7Z_PATH = 'C:\\Program Files\\7-Zip\\7z.exe';

// 🔧 Upload directory
const UPLOAD_DIR = path.join(__dirname, 'uploads');
await fs.mkdir(UPLOAD_DIR, { recursive: true });

// 🔧 Multer setup
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage, limits: { fileSize: 1024 * 1024 * 1024 } }); // 1GB

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));

// ✅ Sanitize XML and set versions
function sanitizeAndSetVersions(xmlText, targetVersion) {
  if (!xmlText) return xmlText;
  if (xmlText.charCodeAt(0) === 0xFEFF) xmlText = xmlText.slice(1);
  xmlText = xmlText.replace(/<\?xml\s+version=.*?\?>/i, '<?xml version="1.0" encoding="UTF-8"?>');
  xmlText = xmlText.replace(/(<PremiereData\b[^>]*\bVersion=")(\d+)(")/i, (_, p1) => p1 + '3"');
  xmlText = xmlText.replace(/(<Project\b[^>]*\bVersion=")(\d+)(")/i, (_, p1) => p1 + targetVersion + '"');
  return xmlText;
}

// ✅ Recover XML from buffer using heuristics
async function recoverXmlFromBuffer(buf, originalPath = null) {
  const headerHex = buf.slice(0, 4).toString('hex');

  if (headerHex.startsWith('1f8b')) {
    try {
      const ungz = zlib.gunzipSync(buf);
      const txt = ungz.toString('utf8');
      if (txt.includes('<?xml')) return txt;
      const innerHeader = ungz.slice(0, 4).toString('hex');
      if (innerHeader === '504b0304') {
        const zip = new AdmZip(ungz);
        const ent = zip.getEntries().find(e => e.entryName === '.File');
        if (ent) return ent.getData().toString('utf8');
      }
    } catch {}
  }

  if (headerHex === '504b0304') {
    try {
      const zip = new AdmZip(buf);
      const ent = zip.getEntries().find(e => e.entryName === '.File');
      if (ent) return ent.getData().toString('utf8');
    } catch {}
  }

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
    const xmlBuf = buf.slice(xmlStartIdx, endIdx);
    const xmlText = xmlBuf.toString('utf8');
    if (xmlText.includes('<?xml')) return xmlText;
  }

  if (originalPath) {
    const tmpDir = path.join(os.tmpdir(), `prproj-extract-${Date.now()}`);
    await fs.mkdir(tmpDir, { recursive: true });
    try {
      await new Promise((resolve, reject) => {
        const args = ['e', originalPath, '.File', `-o${tmpDir}`, '-y'];
        const p = spawn(FULL_7Z_PATH, args, { stdio: 'inherit' });
        p.on('error', reject);
        p.on('close', code => code === 0 ? resolve() : reject(new Error('7z exited ' + code)));
      });
      const extracted = path.join(tmpDir, '.File');
      if (existsSync(extracted)) {
        const xmlText = await fs.readFile(extracted, 'utf8');
        await fs.rm(tmpDir, { recursive: true, force: true });
        return xmlText;
      }
    } catch (e) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }

  throw new Error('Could not recover XML');
}

// ✅ Repack full archive using 7z
async function repackWith7zPreserveAll(originalPrprojPath, updatedXml, outPrprojPath) {
  const tmpDir = path.join(os.tmpdir(), `prproj-repack-${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  await new Promise((resolve, reject) => {
    const args = ['x', originalPrprojPath, `-o${tmpDir}`, '-y'];
    const p = spawn(FULL_7Z_PATH, args, { stdio: 'inherit' });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error('7z extract failed: ' + code)));
  });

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

  await new Promise((resolve, reject) => {
    const args = ['a', '-tzip', outPrprojPath, '*'];
    const p = spawn(FULL_7Z_PATH, args, { cwd: tmpDir, stdio: 'inherit' });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error('7z pack failed: ' + code)));
  });

  const outBuf = await fs.readFile(outPrprojPath);
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  return outBuf;
}

// ✅ Routes
app.get('/', (req, res) => res.render('index', { message: null }));

app.post('/downgrade', upload.single('prproj'), async (req, res) => {
  if (!req.file) return res.status(400).render('index', { message: 'No file uploaded' });

  const originalPath = req.file.path;
  const originalName = req.file.originalname;
  const targetVersion = String(req.body.targetVersion || '20');

  async function cleanupTemp(paths = []) {
    try { if (originalPath && existsSync(originalPath)) await fs.unlink(originalPath); } catch {}
    for (const p of paths) {
      try { if (await fs.stat(p).then(() => true).catch(() => false)) await fs.rm(p, { recursive: true, force: true }); } catch {}
    }
  }

  try {
    if (!/\.prproj$/i.test(originalName)) {
      await cleanupTemp();
      return res.status(400).render('index', { message: 'Please upload a .prproj file' });
    }

    const buf = req.file.buffer ? req.file.buffer : await fs.readFile(originalPath);
    let xmlText;
    try {
      xmlText = await recoverXmlFromBuffer(buf, originalPath);
    } catch (err) {
      await cleanupTemp();
      return res.status(500).render('index', { message: 'Could not recover project XML: ' + err.message });
    }

    const updatedXml = sanitizeAndSetVersions(xmlText, targetVersion);
    const tmpOut = path.join(os.tmpdir(), `out-${Date.now()}.prproj`);
    const finalBuffer = await repackWith7zPreserveAll(originalPath, updatedXml, tmpOut);
    const outName = originalName.replace(/\.prproj$/i, `_downgraded.prproj`);

    res.setHeader('Content-Disposition', `attachment; filename="${outName}"`);
    res.setHeader('Content-Type', 'application/vnd.adobe.premiere-project');
    res.send(finalBuffer);

    await cleanupTemp([tmpOut]);
  } catch (e) {
    console.error('Downgrade error:', e);
    await cleanupTemp();
    return res.status(500).render('index', { message: 'Internal server error: ' + e.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));