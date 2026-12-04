// Read-only audit: scans every audio.wav under dubbed-production/{lang}/{accent}/{lectureId}/
// and reports which ones are silent. Writes a CSV to output/.
//
// Strategy (avoids downloading ~100 GB):
//   1. Ranged GET of the WAV header to locate fmt/data chunks.
//   2. Ranged GETs of SAMPLE_WINDOWS short windows spread evenly across the file.
//      If any window's RMS is above the threshold → NOT silent.
//   3. If every sampled window is silent → SILENT. With --confirm, download the full
//      file and confirm with isSilentAudio() (same check the pipeline uses; slow).
//
// Usage: node scripts/audit-silent-production.js [prefix] [--confirm]   (default prefix: dubbed-production)

require("dotenv").config();

const fs = require("fs");
const os = require("os");
const path = require("path");
const { S3Client, ListObjectsV2Command, GetObjectCommand } = require("@aws-sdk/client-s3");
const { isSilentAudio } = require("../src/services/audio");
const { S3_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION } = require("../src/config");

const ARGS = process.argv.slice(2);
const CONFIRM_FULL = ARGS.includes("--confirm");
const PREFIX = (ARGS.find((a) => !a.startsWith("--")) || "dubbed-production").replace(/\/$/, "");
const THRESHOLD_DB = -60;
const SAMPLE_WINDOWS = 40;
const WINDOW_SEC = 0.5;
const CONCURRENCY = 16;
const OUTPUT_DIR = path.join(__dirname, "../output");
const DATA_DIR = path.join(__dirname, "../data");

const s3 = new S3Client({
  region: AWS_REGION,
  credentials: { accessKeyId: AWS_ACCESS_KEY_ID, secretAccessKey: AWS_SECRET_ACCESS_KEY },
});

async function getRange(key, start, end) {
  const r = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key, Range: `bytes=${start}-${end}` }));
  return Buffer.from(await r.Body.transformToByteArray());
}

function parseHeader(buf) {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV");
  let off = 12, fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      fmt = {
        format: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bits: buf.readUInt16LE(off + 22),
      };
    } else if (id === "data") {
      if (!fmt) throw new Error("data chunk before fmt");
      return { ...fmt, dataOffset: off + 8, dataSize: size };
    }
    off += 8 + size + (size % 2);
  }
  throw new Error("data chunk not found in header range");
}

function rmsDb(buf, channels) {
  const n = Math.floor(buf.length / 2 / channels);
  if (n === 0) return -Infinity;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let ch = 0; ch < channels; ch++) s += buf.readInt16LE((i * channels + ch) * 2);
    s = s / channels / 32768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / n);
  return rms === 0 ? -Infinity : 20 * Math.log10(rms);
}

async function checkObject(obj) {
  const h = parseHeader(await getRange(obj.Key, 0, 65535));
  if (h.bits !== 16) throw new Error(`unsupported ${h.bits}-bit`);
  const frame = 2 * h.channels;
  const dataSize = Math.min(h.dataSize, obj.Size - h.dataOffset);
  const durationSec = dataSize / frame / h.sampleRate;
  const winBytes = Math.floor(WINDOW_SEC * h.sampleRate) * frame;

  let loudest = -Infinity;
  for (let i = 0; i < SAMPLE_WINDOWS; i++) {
    const rel = Math.floor(((dataSize - winBytes) * (i + 0.5)) / SAMPLE_WINDOWS / frame) * frame;
    const start = h.dataOffset + Math.max(0, rel);
    const db = rmsDb(await getRange(obj.Key, start, Math.min(start + winBytes, obj.Size) - 1), h.channels);
    if (db > loudest) loudest = db;
    if (loudest >= THRESHOLD_DB) return { silent: false, loudestDb: loudest, durationSec, method: "sampled" };
  }

  // Every sampled window is below the threshold → treat as silent.
  // Pass --confirm to download the full file and double-check with isSilentAudio() (slow).
  if (!CONFIRM_FULL) return { silent: true, loudestDb: loudest, durationSec, method: "sampled" };
  const tmp = path.join(os.tmpdir(), `audit_${obj.Key.replace(/\//g, "_")}`);
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: obj.Key }));
    await fs.promises.writeFile(tmp, Buffer.from(await r.Body.transformToByteArray()));
    return { silent: isSilentAudio(tmp, { thresholdDb: THRESHOLD_DB }), loudestDb: loudest, durationSec, method: "full" };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function loadLectureIndex() {
  const idx = {};
  for (const f of fs.readdirSync(DATA_DIR).filter((f) => f.endsWith(".json"))) {
    const course = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), "utf-8"));
    for (const s of course.sections || []) {
      for (const l of s.lectures || []) {
        idx[l._id.$oid] = { courseName: course.courseName, sectionName: s.sectionName, lectureName: l.lectureName };
      }
    }
  }
  return idx;
}

const csvCell = (v) => {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function main() {
  const objects = [];
  let token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: S3_BUCKET, Prefix: `${PREFIX}/`, ContinuationToken: token }));
    objects.push(...(r.Contents || []));
    token = r.NextContinuationToken;
  } while (token);

  const keys = new Set(objects.map((o) => o.Key));
  const wavs = objects.filter((o) => o.Key.endsWith(".wav"));
  const lectureIdx = loadLectureIndex();
  console.log(`Found ${wavs.length} WAVs under s3://${S3_BUCKET}/${PREFIX}/`);

  const rows = new Array(wavs.length);
  let next = 0, done = 0;
  async function worker() {
    while (next < wavs.length) {
      const i = next++;
      const obj = wavs[i];
      const parts = obj.Key.split("/"); // prefix/lang/accent/lectureId/audio.wav
      const [language, accent, lectureId] = parts.slice(-4, -1);
      const row = {
        language, accent, lectureId,
        ...(lectureIdx[lectureId] || {}),
        s3Key: obj.Key,
        hasVtt: keys.has(obj.Key.replace(/\.wav$/, ".vtt")),
        sizeMB: (obj.Size / 1024 / 1024).toFixed(2),
        lastModified: obj.LastModified.toISOString(),
      };
      try {
        const r = await checkObject(obj);
        Object.assign(row, {
          status: r.silent ? "SILENT" : "OK",
          durationSec: r.durationSec.toFixed(1),
          loudestSampledDb: Number.isFinite(r.loudestDb) ? r.loudestDb.toFixed(1) : "-inf",
          checkMethod: r.method,
        });
      } catch (err) {
        Object.assign(row, { status: "ERROR", error: err.message });
      }
      rows[i] = row;
      done++;
      if (row.status !== "OK") console.log(`  ${row.status}  ${obj.Key}${row.error ? "  " + row.error : ""}`);
      if (done % 25 === 0) console.log(`  … ${done}/${wavs.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const cols = ["language", "accent", "lectureId", "status", "courseName", "sectionName", "lectureName",
    "durationSec", "sizeMB", "loudestSampledDb", "checkMethod", "hasVtt", "lastModified", "s3Key", "error"];
  rows.sort((a, b) => (a.status === b.status ? 0 : a.status === "SILENT" ? -1 : b.status === "SILENT" ? 1 : 0)
    || `${a.language}/${a.accent}`.localeCompare(`${b.language}/${b.accent}`)
    || a.lectureId.localeCompare(b.lectureId));
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const csvPath = path.join(OUTPUT_DIR, `silent-audit-${PREFIX.replace(/\//g, "_")}-${new Date().toISOString().slice(0, 10)}.csv`);
  fs.writeFileSync(csvPath, [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n");

  const summary = {};
  for (const r of rows) {
    const k = `${r.language}/${r.accent}`;
    summary[k] ||= { total: 0, SILENT: 0, OK: 0, ERROR: 0 };
    summary[k].total++;
    summary[k][r.status]++;
  }
  console.table(summary);
  console.log(`CSV → ${csvPath}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
