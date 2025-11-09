# Premiere Pro Project Converter / Downgrader

This repository contains a small web tool (Express + frontend) that can extract the XML from a Premiere Pro project (`.prproj`), change the project version, and repackage it so it can be opened in older versions of Premiere Pro.

Features
- Recover XML from `.prproj` archives using multiple heuristics (gzip, zip, direct search)
- Sanitize and set project version
- Repack the archive while preserving original content using 7-Zip (recommended)
- Browser frontend for one-file conversion and server endpoint for upload & download

Prerequisites
- Node.js 16+ (tested)
- 7-Zip installed (Windows) and the path configured in `server_7.mjs` (FULL_7Z_PATH)

Quick start (development)

1. Install dependencies

```bash
cd "Premier pro"
npm install
```

2. Run the server

```bash
node server_7.mjs
```

3. Open the web UI

Visit http://localhost:3000 and upload a `.prproj` file. Choose the target version and download the converted file.

Security & notes
- Uploaded files are saved under `uploads/` (see `.gitignore` to exclude in the repo). The app attempts cleanup but consider running behind a process manager and configuring limits for production.
- The server uses 7-Zip for robust extraction/repacking. Ensure `FULL_7Z_PATH` points to your `7z.exe`.
- This tool may not preserve proprietary features incompatible with older Premiere versions.

Contributing
- Open an issue for bugs or feature requests.
- PRs welcome.

License
- MIT — see `LICENSE` (you can add one if desired).