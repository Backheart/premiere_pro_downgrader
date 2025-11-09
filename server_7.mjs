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
import rateLimit from 'express-rate-limit';  // Add this import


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
// Add MIME type validation to multer
const upload = multer({
  storage,
  limits: { fileSize: 1024 * 1024 * 1024 }, // 1GB
  fileFilter: (req, file, cb) => {
    // Check both extension and mime type
    const validExtension = /\.prproj$/i.test(file.originalname);
    const validMime = ['application/octet-stream', 'application/zip'].includes(file.mimetype);
    if (validExtension && validMime) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Please upload a .prproj file.'));
    }
  }
});

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));

// Add rate limiting here, right after the other middleware setup
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100 // limit each IP to 100 requests per windowMs
});
app.use(limiter);

// ✅ Sanitize XML and set versions
function sanitizeAndSetVersions(xmlText, targetVersion) {
  if (!xmlText) return xmlText;
  
  // Remove BOM if present
  if (xmlText.charCodeAt(0) === 0xFEFF) {
    xmlText = xmlText.slice(1);
  }

  // Preserve original XML declaration if possible, only fix if missing/invalid
  if (!xmlText.includes('<?xml')) {
    xmlText = '<?xml version="1.0" encoding="UTF-8"?>\n' + xmlText;
  }

  // Update version numbers while preserving all other attributes
  xmlText = xmlText.replace(
    /(<PremiereData\b[^>]*\bVersion=)["']?\d+["']?([^>]*>)/i,
    '$1"3"$2'
  );
  
  xmlText = xmlText.replace(
    /(<Project\b[^>]*\bVersion=)["']?\d+["']?([^>]*>)/i,
    `$1"${targetVersion}"$2`
  );

  // Ensure proper line endings
  xmlText = xmlText.replace(/\r\n?|\n/g, '\r\n');
  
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

// ✅ Repack full archive using 7z with proper compression
async function repackWith7zPreserveAll(originalPrprojPath, updatedXml, outPrprojPath) {
  const tmpDir = path.join(os.tmpdir(), `prproj-repack-${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  // Extract with simpler approach and timeout
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      p.kill();
      reject(new Error('Extraction timed out after 30 seconds'));
    }, 30000);

    const args = ['x', originalPrprojPath, `.File`, `-o${tmpDir}`, '-y'];
    console.log('Executing 7z with args:', args.join(' '));
    
    const p = spawn(FULL_7Z_PATH, args, {
      stdio: 'inherit',
      timeout: 30000 // Process timeout
    });
    
    p.on('error', (err) => {
      clearTimeout(timeout);
      console.error('7z spawn error:', err);
      reject(err);
    });
    
    p.on('close', code => {
      clearTimeout(timeout);
      if (code === 0) {
        console.log('7z extraction completed successfully');
        resolve();
      } else {
        reject(new Error(`7z extract failed with code ${code}`));
      }
    });
  });

  // Simple non-recursive file listing
  async function listFiles(dir) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const files = [];
      
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isFile()) {
          files.push(fullPath);
        }
      }
      
      return files;
    } catch (err) {
      console.error('Error listing files:', err);
      return [];
    }
  }

  // Set a timeout for the entire operation
  const timeoutPromise = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('Operation timed out')), 30000); // 30 seconds timeout
  });

  try {
    // Log extracted contents with timeout
    const files = await Promise.race([listFiles(tmpDir), timeoutPromise]);
    console.log('Extracted files:', files);

    // Look for .File in the root directory only
    const xmlFilePath = path.join(tmpDir, '.File');
    console.log('Checking for XML file at:', xmlFilePath);

  if (!xmlFilePath) {
    // If we can't find the file, create it at the root
    xmlFilePath = path.join(tmpDir, '.File');
    console.log('Creating new .File at root:', xmlFilePath);
  }

  // Write updated XML with UTF-8 encoding and no BOM
  await fs.writeFile(xmlFilePath, Buffer.from(updatedXml, 'utf8'));

  // Repack with simpler approach
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      p.kill();
      reject(new Error('Repacking timed out after 30 seconds'));
    }, 30000);

    const args = ['a', '-tzip', outPrprojPath, '*', '-mx=9'];
    console.log('Repacking with args:', args.join(' '));
    
    const p = spawn(FULL_7Z_PATH, args, {
      cwd: tmpDir,
      stdio: 'inherit',
      timeout: 30000
    });
    
    p.on('error', (err) => {
      clearTimeout(timeout);
      console.error('7z repack error:', err);
      reject(err);
    });
    
    p.on('close', code => {
      clearTimeout(timeout);
      if (code === 0) {
        console.log('7z repack completed successfully');
        resolve();
      } else {
        reject(new Error(`7z repack failed with code ${code}`));
      }
    });
  });

  const outBuf = await fs.readFile(outPrprojPath);
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  return outBuf;
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// ✅ Routes
app.get('/', (req, res) => res.render('index', { message: null }));

// Add version validation
const VALID_VERSIONS = ['20', '19', '18'];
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
    
    // Create a more descriptive filename with version info
    const baseNameWithoutExt = path.parse(originalName).name;
    const outName = `${baseNameWithoutExt}_v${targetVersion}_converted.prproj`;

    // Set headers to trigger "Save As" dialog with suggested filename
    res.setHeader('Content-Disposition', `attachment; filename="${outName}"`);
    res.setHeader('Content-Type', 'application/vnd.adobe.premiere-project');
    // Add header to suggest opening with Premiere Pro
    res.setHeader('X-Suggested-Application', 'Adobe Premiere Pro');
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