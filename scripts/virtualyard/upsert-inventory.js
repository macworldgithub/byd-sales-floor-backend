'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual, parseArgs } = require('node:util');
const mongoose = require('mongoose');
const Inventory = require('./models/Inventory');
const { ObjectId,BSON } = mongoose.mongo;
const SITE = 'BYD Nunawading';
const sourceId = value => String(value ?? '').trim();
const key = value => sourceId(value).toUpperCase();
const siteCode = value => /^(?:BYD\s+)?(?:Nunawading|NWD)(?:,?\s+VIC)?$/i.test(sourceId(value));
const genericLocation = value => !sourceId(value) || /^(?:BYD Dealership|All Sites|N\/A|#N\/A|[_-])$/i.test(sourceId(value));
const scoped = doc => [doc.location, doc.orderYard, doc.shirleyData?.outBoundStore].some(siteCode);
const identity = row => new ObjectId(crypto.createHash('sha256').update('virtualyard:inventories:'+row.id).digest('hex').slice(0,24));
const count = (summary,name) => summary[name] = (summary[name] || 0) + 1;
const fromVirtualYard = doc => doc.platform === 'virtualyard';
const currentVin = doc => key(doc.registration?.vin);
const sameVin = (row,doc) => row.vin && currentVin(doc) === row.vin;
const differentVin = (row,doc) => row.vin && currentVin(doc) && currentVin(doc) !== row.vin;
const compatible = doc => siteCode(doc.location) || genericLocation(doc.location) && (scoped(doc) || !doc.orderYard && !doc.shirleyData?.outBoundStore);
const externalId = doc => key(doc.virtualyardVehicleId || doc.virtualyard?.vehicleId);

function index(documents) {
  const indexes = { id: new Map(), stock: new Map(), vin: new Map() };
  for (const doc of documents) {
    const keys = {
      id: [doc.virtualyardVehicleId, doc.virtualyard?.vehicleId, fromVirtualYard(doc) ? doc.identifier : ''],
      stock: [doc.stock],
      vin: [doc.registration?.vin],
    };
    for (const [field, values] of Object.entries(keys)) {
      for (const value of new Set(values.map(key).filter(Boolean))) {
        const matches = indexes[field].get(value) || [];
        matches.push(doc);
        indexes[field].set(value, matches);
      }
    }
  }
  return indexes;
}
const lookup = (idx, field, value) => idx[field].get(key(value)) || [];

async function readExisting(db, rows) {
  const variants = values => [...new Set(values.filter(Boolean).flatMap(value => [value, value.toUpperCase(), value.toLowerCase()]))];
  const numeric = values => [...new Set(values.flatMap(value => /^\d{1,15}$/.test(value) ? [value, Number(value)] : [value]))];
  const ids = numeric(rows.map(row => row.id));
  const stocks = numeric(variants(rows.map(row => row.stock)));
  const vins = variants(rows.map(row => row.vin));
  return db.collection('inventories').find({ $or: [
    { platform: 'virtualyard', identifier: { $in: ids } },
    { virtualyardVehicleId: { $in: ids } },
    { 'virtualyard.vehicleId': { $in: ids } },
    { stock: { $in: stocks } },
    { 'registration.vin': { $in: vins } },
  ] }).toArray();
}

function choose(row, idx, ids, vinCount) {
  function anotherListing(doc) {
    const legacy = key(doc.identifier);
    const legacyIsVehicleId = fromVirtualYard(doc) && (ids.has(legacy) || /^\d+$/.test(legacy) && legacy !== key(doc.stock));
    const id = externalId(doc) || (legacyIsVehicleId ? legacy : '');
    return id && id !== row.id;
  }
  const exact = lookup(idx, 'id', row.id).filter(doc => externalId(doc) === row.id ||
    fromVirtualYard(doc) && key(doc.identifier) === row.id && !anotherListing(doc));
  if (exact.length > 1) return { skip:'duplicateVehicleIdInDatabase' };
  if (exact.length === 1) {
    const [doc] = exact;
    const confirmedTransfer = fromVirtualYard(doc) && key(doc.stock) === key(row.stock);
    if (!compatible(doc) && !confirmedTransfer) return { skip:'vehicleIdAtAnotherSite' };
    if (differentVin(row,doc)) return { skip:'vehicleIdWithDifferentVin' };
    return { doc, match:'vehicleId' };
  }

  const stock = lookup(idx,'stock',row.stock).filter(compatible);
  const byStock = stock.filter(doc => !anotherListing(doc) && !differentVin(row,doc) && (fromVirtualYard(doc) || sameVin(row,doc)));
  if (byStock.length > 1) return { skip:'ambiguousStockMatch' };
  if (byStock.length === 1) return { doc:byStock[0], match:'stock' };
  if (stock.some(fromVirtualYard)) return { skip:'conflictingVirtualYardStock' };

  if (row.vin && vinCount.get(row.vin) === 1) {
    const byVin = lookup(idx,'vin',row.vin).filter(doc => scoped(doc) && compatible(doc) && !anotherListing(doc));
    if (byVin.length > 1) return { skip:'ambiguousVinMatch' };
    if (byVin.length === 1) return { doc:byVin[0], match:'vin' };
  }
  return { match:'newVehicleId' };
}

function shape(row, doc) {
  const sameSource = !doc || fromVirtualYard(doc);
  const terminalOrAllocated = /^(?:delivered|deal pending|allocated|on hold|held|damaged)$/i.test(String(doc?.status || ''));
  const mayAdvanceToSold = row.status === 'Sold' && !/^delivered$/i.test(String(doc?.status || ''));
  const status = terminalOrAllocated && !mayAdvanceToSold ? doc.status : row.status || doc?.status || 'Unknown';
  const statusCodes = { 'In Stock':'InStock', 'In Transit':'InTransit', 'On Offer':'OnOffer','Not For Sale':'NotForSale' };
  const preferred = (value,old) => value && (sameSource || !old) ? value : undefined;
  const finance = row.amount > 0 && (sameSource || !doc?.priceData?.ui);
  return {
    platform:doc ? undefined : 'virtualyard',
    identifier:doc?.identifier || (!doc || fromVirtualYard(doc) ? row.id : undefined),
    virtualyardVehicleId:row.id,
    stock:sameSource ? row.stock : doc?.stock || row.stock,
    location:SITE,
    title:preferred(row.title,doc?.title),
    model:preferred(row.specs.model,doc?.model),
    condition:preferred(row.condition,doc?.condition),
    status,
    itemStatus:statusCodes[status] || (status === 'Unknown' ? doc?.itemStatus : status),
    price:finance ? row.listedPrice : undefined,
    firstPhotoUrl:preferred(row.photo.startsWith('https://dealerships.virtualyard.com.au/') && row.photo,doc?.firstPhotoUrl),
    'priceData.ui':finance ? row.amount : undefined,
    'priceData.currency':finance ? 'AUD' : undefined,
    'priceData.label':finance && row.priceBasis ? row.priceBasis : undefined,
    'registration.vin':row.vin || undefined,
    'registration.rego':preferred(row.rego,doc?.registration?.rego),
    'odometer.value':row.odometer != null && (sameSource || !doc?.odometer?.value) ? row.odometer : undefined,
    'odometer.unit':row.odometer != null && (sameSource || !doc?.odometer?.value) ? 'Kilometres' : undefined,
    'specifications.make':preferred(row.specs.make,doc?.specifications?.make),
    'specifications.model':preferred(row.specs.model,doc?.specifications?.model),
    'specifications.badge':preferred(row.specs.badge,doc?.specifications?.badge),
    'specifications.year':preferred(row.specs.year,doc?.specifications?.year),
    'virtualyard.vehicleId':row.id,
    'virtualyard.stock':row.stock,
    'virtualyard.yard':row.site,
    'virtualyard.statusCode':row.statusCode,
    'virtualyard.status':row.status || undefined,
    'virtualyard.badge':row.badge || undefined,
    'virtualyard.build':row.build || undefined,
    'virtualyard.body':row.body || undefined,
    'virtualyard.priceDisplay':row.listedPrice || undefined,
    'virtualyard.priceBasis':row.priceBasis || undefined,
  };
}

const get = (object, field) => field.split('.').reduce((obj, part) => obj?.[part], object);
function set(object, field, value) {
  const parts = field.split('.');
  const last = parts.pop();
  let target = object;
  for (const part of parts) {
    target[part] ||= {};
    target = target[part];
  }
  target[last] = value;
}

function makePlan(rows, documents) {
  const idx = index(documents);
  const ids = new Set(rows.map(row => row.id));
  const vinCount = new Map();
  for (const row of rows) {
    if (row.vin) vinCount.set(row.vin, (vinCount.get(row.vin) || 0) + 1);
  }
  const plan = { inserted:0, updated:0, unchanged:0, yardTransfers:0, skipped:{}, matchedBy:{}, statuses:{}, writes:[], accepted:[] };
  const seen = new Set();
  const timestamp = new Date();
  for (const row of rows) {
    const resolution = choose(row, idx, ids, vinCount);
    if (resolution.skip) { count(plan.skipped,resolution.skip); continue; }
    const { doc,match } = resolution;
    if (!row.title && !row.vin && !(doc?.title && doc.title !== 'BYD Vehicle')) {
      count(plan.skipped,'missingVehicleDescription');
      continue;
    }
    const mongoId = doc?._id || identity(row);
    if (seen.has(String(mongoId))) { count(plan.skipped,'multipleSourceRowsForDatabaseRecord'); continue; }
    seen.add(String(mongoId));
    const fields = shape(row,doc);
    count(plan.matchedBy, match);
    count(plan.statuses, fields.status);
    plan.accepted.push({ id:row.id,mongoId });
    if (doc) {
      const patch = {};
      for (const [field,value] of Object.entries(fields)) {
        if (value === undefined || isDeepStrictEqual(value,get(doc,field))) continue;
        const [parent,child] = field.split('.');
        if (child && Object.hasOwn(doc,parent) && (doc[parent] == null || typeof doc[parent] !== 'object' || Array.isArray(doc[parent]))) {
          set(patch,field,value);
        } else {
          patch[field] = value;
        }
      }
      if (!Object.keys(patch).length) {
        plan.unchanged++;
        continue;
      }
      patch.updatedAt = timestamp;
      patch.lastSeen = timestamp;
      if (!siteCode(doc.location) && !genericLocation(doc.location)) plan.yardTransfers++;
      plan.writes.push({ before:doc, operation:{ updateOne:{
        filter:{ _id:doc._id, updatedAt:doc.updatedAt ?? null },
        update:{ $set:patch },
      } } });
      plan.updated++;
      continue;
    }
    const newRecord = {};
    for (const [field,value] of Object.entries(fields)) if (value !== undefined) set(newRecord,field,value);
    const typed = new Inventory(newRecord);
    if (typed.validateSync()) throw new Error('Inventory model validation failed');
    const record = { ...typed.toObject(), virtualyardVehicleId:row.id, virtualyard:newRecord.virtualyard,
      _id:mongoId, createdAt:timestamp, updatedAt:timestamp, lastSeen:timestamp };
    plan.writes.push({ operation:{ updateOne:{
      filter:{ _id:mongoId },
      update:{ $setOnInsert:record },
      upsert:true,
    } } });
    plan.inserted++;
  }
  return plan;
}

function summary(plan) {
  const {writes,accepted,...counts} = plan;
  return { ...counts, accepted:accepted.length };
}

function makeBackup(plan, db, source, requestedDirectory) {
  const destination = path.resolve(requestedDirectory);
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  const backupDir = fs.mkdtempSync(path.join(destination, 'inventory-'));
  if (process.platform === 'win32') {
    const who = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
    const sid = /\bS-1-(?:\d+-)*\d+\b/.exec(who)?.[0];
    if (!sid) throw new Error('Unable to identify Windows account for backup ACL');
    execFileSync('icacls.exe', [backupDir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], { windowsHide: true });
  }
  const backupFile = path.join(backupDir,'before.ejson');
  const backup = {
    database:db.databaseName, collection:'inventories', site:SITE, attachmentHashes:source.hashes,
    backedUpAt:new Date(), before:plan.writes.filter(write => write.before).map(write => write.before),
    newIds:plan.writes.filter(write => !write.before).map(write => write.operation.updateOne.filter._id),
  };
  fs.writeFileSync(backupFile,BSON.EJSON.stringify(backup,{relaxed:false}),{flag:'wx',mode:0o600});
  return backupFile;
}

function readSource(filename) {
  const source = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const textFields = ['stock', 'title', 'status', 'condition', 'vin', 'rego', 'listedPrice', 'priceBasis', 'photo', 'build', 'body', 'badge'];
  const numberOrNull = value => value === null || Number.isFinite(value) && value >= 0;
  if (source?.site !== SITE || !Array.isArray(source.rows) || !source.rows.length ||
      source.rows.some(row => !row || row.site !== SITE || typeof row.id !== 'string' || !/^\d{1,15}$/.test(row.id) ||
        !sourceId(row.stock) || typeof row.statusCode !== 'string' || !/^[A-Z]{1,4}$/.test(row.statusCode) ||
        textFields.some(field => typeof row[field] !== 'string') ||
        !numberOrNull(row.odometer) || !numberOrNull(row.amount) || !row.specs ||
        !numberOrNull(row.specs.year) || ['make', 'model', 'badge'].some(field => typeof row.specs[field] !== 'string') ||
        row.vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(row.vin))) {
    throw new Error('Expected normalized BYD Nunawading inventory from parse-inventory.py');
  }
  for (const field of ['id', 'stock']) {
    if (new Set(source.rows.map(row => key(row[field]))).size !== source.rows.length) {
      throw new Error(`Duplicate inventory ${field} in the source`);
    }
  }
  return source;
}

async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, 'backup-dir': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: npm run import:virtualyard-inventory -- <source.json> [--dry-run | --apply --backup-dir=<directory>]');
    return;
  }
  if (positionals.length !== 1 || values.apply && (values['dry-run'] || !values['backup-dir'])) {
    throw new Error('Provide one source file. A live import uses --apply with --backup-dir.');
  }
  const source = readSource(positionals[0]);
  const { rows } = source;
  require('dotenv').config({ path: path.resolve(__dirname, '../../.env'), quiet: true });
  const uri = process.env.LEAD_CENTER_MONGO_URI;
  if (!uri) throw new Error('LEAD_CENTER_MONGO_URI is required for inventory import');
  const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  try {
    await client.connect();
    const db = client.db();
    const plan = makePlan(rows, await readExisting(db, rows));
    console.log(JSON.stringify({ database: db.databaseName, site: SITE, reportedRows: source.sourceCount,
      receivedRows: rows.length, dryRun: !values.apply, ...summary(plan) }, null, 2));
    if (!values.apply || !plan.writes.length) return;
    const backupFile = makeBackup(plan, db, source, values['backup-dir']);
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const result = await db.collection('inventories').bulkWrite(plan.writes.map(x => x.operation),{ordered:true,session});
        if (result.upsertedCount !== plan.inserted || result.modifiedCount !== plan.updated) {
          throw new Error('Inventory changed during import; transaction aborted');
        }
      },{readConcern:{level:'snapshot'},writeConcern:{w:'majority'}});
    } finally { await session.endSession(); }
    console.log(JSON.stringify({ committed:true, backupFile, inserted:plan.inserted, updated:plan.updated }));
    const after = makePlan(rows, await readExisting(db, rows));
    if (after.writes.length || !isDeepStrictEqual(after.accepted,plan.accepted)) {
      throw new Error('Post-commit verification found remaining changes or a different record match');
    }
    console.log(JSON.stringify({ verified:true, repeatChanges:0, matched:after.accepted.length }));
  } finally { await client.close(); }
}

module.exports = { makePlan, readSource };
if (require.main === module) main().catch(error => {
  console.error(JSON.stringify({ error: error.name, code: error.code,
    message: error.message?.replace(/mongodb(?:\+srv)?:\/\/\S+/gi, '[database URI]') }));
  process.exitCode = 1;
});
