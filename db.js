/**
 * Storage abstraction with two backends, chosen by whether MONGODB_URI is
 * set:
 *   - Set (e.g. on Vercel)  -> MongoDB. Required there: Vercel's filesystem
 *     is read-only outside /tmp, and /tmp is wiped every cold start, so
 *     local JSON files can't persist data on that platform.
 *   - Unset (local dev, Fly.io, any host with a real disk) -> the original
 *     JSON-file-per-collection behavior, unchanged.
 *
 * Both expose the same read(file)/write(file, data) shape used throughout
 * server.js, so route handlers don't need to know which backend is active.
 */
const fs = require("fs");
const path = require("path");

const MONGODB_URI = process.env.MONGODB_URI || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");

const collectionName = (file) => file.replace(/\.json$/, "");

// ─── MongoDB backend ────────────────────────────────────────
let clientPromise = null;
function getClient() {
  if (!clientPromise) {
    const { MongoClient } = require("mongodb");
    clientPromise = new MongoClient(MONGODB_URI).connect().then((client) => {
      // Indexes for the click redirect (idempotent; failures only cost speed).
      const db = client.db('dealzone');
      try {
        Promise.all([db.collection('clicks').createIndex({ clickedAt: 1 }), db.collection('deals').createIndex({ asin: 1 })]).catch(() => {});
      } catch { /* driver without createIndex (tests) */ }
      return client;
    });
  }
  return clientPromise;
}

async function mongoRead(file) {
  const client = await getClient();
  const db = client.db("dealzone");
  return db.collection(collectionName(file)).find({}, { projection: { _id: 0 } }).toArray();
}

async function mongoWrite(file, data) {
  const client = await getClient();
  const db = client.db("dealzone");
  const coll = db.collection(collectionName(file));
  await coll.deleteMany({});
  if (data.length) await coll.insertMany(data);
}

// ─── File backend ───────────────────────────────────────────
function fileRead(file) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const p = path.join(DATA_DIR, file);
  if (!fs.existsSync(p)) return [];
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return []; }
}

function fileWrite(file, data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, file), JSON.stringify(data, null, 2));
}

// ─── Public API (always async, regardless of backend) ──────
async function read(file) {
  return MONGODB_URI ? mongoRead(file) : fileRead(file);
}

async function write(file, data) {
  return MONGODB_URI ? mongoWrite(file, data) : fileWrite(file, data);
}

// Event inserts and counters must not replace an entire collection. File
// operations stay synchronous so concurrent requests in this process cannot
// interleave a read and its write.
async function append(file, record) {
  if (MONGODB_URI) {
    const client = await getClient();
    await client.db("dealzone").collection(collectionName(file)).insertOne({ ...record });
  } else {
    const records = fileRead(file);
    records.push(record);
    fileWrite(file, records);
  }
}

async function increment(file, id, field, fields = {}) {
  if (MONGODB_URI) {
    const client = await getClient();
    await client.db("dealzone").collection(collectionName(file)).updateOne(
      { id }, { $inc: { [field]: 1 }, $set: fields }
    );
  } else {
    const records = fileRead(file);
    const record = records.find((item) => item.id === id);
    if (record) {
      Object.assign(record, fields, { [field]: Number(record[field] || 0) + 1 });
      fileWrite(file, records);
    }
  }
}

async function remove(file, id) {
  if (MONGODB_URI) {
    const client = await getClient();
    await client.db("dealzone").collection(collectionName(file)).deleteOne({ id });
  } else {
    fileWrite(file, fileRead(file).filter((record) => record.id !== id));
  }
}

async function upsert(file, record) {
  if (MONGODB_URI) {
    const client = await getClient();
    await client.db('dealzone').collection(collectionName(file)).updateOne(
      { id: record.id }, { $set: { ...record } }, { upsert: true }
    );
  } else {
    const records = fileRead(file);
    const index = records.findIndex((item) => item.id === record.id);
    if (index === -1) records.push(record);
    else records[index] = record;
    fileWrite(file, records);
  }
}

// Records whose ISO timestamp field is at or after sinceIso (ISO strings sort
// in time order), without loading the whole collection.
async function recent(file, field, sinceIso) {
  if (MONGODB_URI) {
    const client = await getClient();
    return client.db('dealzone').collection(collectionName(file))
      .find({ [field]: { $gte: sinceIso } }, { projection: { _id: 0 } }).toArray();
  }
  return fileRead(file).filter((record) => String(record[field] || '') >= sinceIso);
}

// One record by exact field match (the click redirect needs one deal, not all of them).
async function findOne(file, query) {
  if (MONGODB_URI) {
    const client = await getClient();
    return client.db('dealzone').collection(collectionName(file)).findOne(query, { projection: { _id: 0 } });
  }
  return fileRead(file).find((record) => Object.entries(query).every(([k, v]) => record[k] === v)) || null;
}

module.exports = { read, write, append, increment, remove, upsert, recent, findOne };
