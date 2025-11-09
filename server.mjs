import express from 'express';
import multer from 'multer';
import AdmZip from 'adm-zip';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const UPLOAD_DIR = path.join(__dirname, 'uploads');
await fs.mkdir(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage, limits: { fileSize: 300 * 1024 * 1024 } });

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));

app.get('/', (req, res) => res.render('index', { message: null }));

function modifyXmlVersion(xmlText, targetVersion = '20') {
  const rx = /(<Project\b[^>]*\bVersion=")(\d+)(")/i;
  if (!rx.test(xmlText)) return null;
  return xmlText.replace(rx, (m, p1) => p1 + targetVersion + '"');
}

app.post('/downgrade', upload.single('prproj'), async (req, res) => {
  if (!req.file) return res.status(400).render('index', { message: 'No file uploaded' });

  const originalPath = req.file.path;
  const originalName = req.file.originalname;
  const targetVersion = String(req.body.targetVersion || '20');

  try {
    if (!/\.prproj$/i.test(originalName)) {
      return res.status(400).render('index', { message: 'Please upload a .prproj file' });
    }

    // Try adm-zip directly from disk buffer
    const buffer = await fs.readFile(originalPath);
    let zip;
    try {
      zip = new AdmZip(buffer);
    } catch (e) {
      throw new Error('Failed to open archive with adm-zip: ' + e.message);
    }

    const entries = zip.getEntries();
    const fileEntry = entries.find(e => e.entryName === '.File' || e.entryName.endsWith('.File') || e.entryName.toLowerCase().endsWith('.xml'));
    if (!fileEntry) {
      return res.status(400).render('index', { message: `Could not find .File entry inside ${originalName}` });
    }

    const xml = fileEntry.getData().toString('utf8');
    const updatedXml = modifyXmlVersion(xml, targetVersion);
    if (!updatedXml) return res.status(400).render('index', { message: 'Project Version attribute not found in .File' });

    zip.updateFile(fileEntry.entryName, Buffer.from(updatedXml, 'utf8'));
    const outBuffer = zip.toBuffer();
    const outName = originalName.replace(/\.prproj$/i, '') + `_downgraded_v${targetVersion}.prproj`;

    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${outName}"`
    });
    res.send(outBuffer);
  } catch (err) {
    console.error(err);
    res.status(500).render('index', { message: 'Server error: ' + err.message });
  } finally {
    // cleanup uploaded file (best effort)
    try { if (req.file && req.file.path && existsSync(req.file.path)) await fs.unlink(req.file.path); } catch (e) { console.warn('cleanup failed', e.message); }
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));