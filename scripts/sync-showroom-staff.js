const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const { isDeepStrictEqual } = require('node:util');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { makeAccount } = require('../src/importCsvStaff');
const { canonicalSite, emailKey, OWNER_EMAIL, siteKey } = require('../src/services/accountAccess');
const protectedFields = ['password_hash', 'must_change_password', 'role', 'active', 'deleted_at', 'active_site',
  'locked_site', 'allowed_sites', 'all_sites', 'platform_access', 'network_lookup'];
const staffFields = ['email', 'name', 'position', 'phone', 'employee_status', 'site'];
const projection = Object.fromEntries([...staffFields, ...protectedFields, 'id', 'auth_version'].map(key => [key, 1]));

function readRoster(file) {
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(rows) || !rows.length) throw new Error('Expected a nonempty JSON array of staff records');
  const seen = new Set();
  return rows.map((row, index) => {
    const field = key => typeof row?.[key] === 'string' ? row[key].trim() : '';
    const email = emailKey(field('email'));
    const name = field('name');
    const position = field('position');
    const rawSite = field('site');
    const site = canonicalSite(rawSite);
    const status = field('status');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email === OWNER_EMAIL || seen.has(email) ||
        !name || !position || (rawSite && (!site || site === 'All Sites')) || (status && status !== 'Employed')) {
      throw new Error(`Invalid or duplicate staff record at row ${index + 1}`);
    }
    seen.add(email);
    return { email, name, position, site, status, phone: field('phone') };
  });
}

function profileChanges(staff, user) {
  const fields = { name: staff.name, position: staff.position };
  if (staff.phone) fields.phone = staff.phone;
  if (staff.status) fields.employee_status = staff.status;
  // A home site correction must fit the user's existing access restrictions.
  const site = siteKey(staff.site);
  const allowed = user.allowed_sites;
  if (site && siteKey(user.site) !== site && (!user.locked_site || siteKey(user.locked_site) === site) &&
      (user.all_sites === true || !Array.isArray(allowed) || allowed.some(value => siteKey(value) === site))) {
    fields.site = staff.site;
  }
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => user[key] !== value));
}

async function planRoster(stores, staff) {
  const snapshots = await Promise.all(stores.map(({ users }) => users.find({}, { projection }).toArray()));
  const plans = [];
  for (const [index, store] of stores.entries()) {
    const entries = [];
    for (const [rowIndex, row] of staff.entries()) {
      const existing = snapshots[index].filter(user => emailKey(user.email) === row.email);
      if (existing.length > 1) throw new Error(`Duplicate login in ${store.platform} for staff row ${rowIndex + 1}`);
      const user = existing[0];
      const counterpart = snapshots.find((_, other) => other !== index)?.find(account => emailKey(account.email) === row.email);
      const changes = user ? profileChanges(row, user) : {};
      // Preserve disabled, deleted, or explicitly restricted logins across platforms.
      const platformAccess = store.platform === 'panel' ? ['crm', 'sales_floor', 'delivery_centre'] : ['lead_centre'];
      const restricted = counterpart && (counterpart.active === false || counterpart.deleted_at ||
        (Array.isArray(counterpart.platform_access) && !platformAccess.some(value => counterpart.platform_access.includes(value))));
      const action = user ? (Object.keys(changes).length ? 'update' : 'unchanged') : restricted ? 'restricted' : 'create';
      entries.push({ row, user, counterpart, changes, action });
    }
    plans.push({ ...store, entries });
  }
  return plans;
}

function newAccount(staff, counterpart, platform, hash) {
  const account = makeAccount({ ...staff, management: !staff.site }, null, platform, hash);
  if (/^COO$/i.test(staff.position)) account.role = 'sales_manager';
  if (counterpart) {
    for (const key of ['id', 'site', 'active_site', 'locked_site', 'allowed_sites', 'all_sites', 'platform_access', 'network_lookup', 'auth_version']) {
      if (Object.hasOwn(counterpart, key)) account[key] = counterpart[key];
    }
  }
  account.must_change_password = true;
  return account;
}

async function applyPlan(plans, password) {
  if (!password && plans.some(({ entries }) => entries.some(({ action }) => action === 'create'))) {
    throw new Error('Set STAFF_INITIAL_PASSWORD to create missing accounts');
  }
  for (const { platform, users, entries } of plans) {
    for (const { row, user, counterpart, changes, action } of entries) {
      if (action === 'restricted' || action === 'unchanged') continue;
      if (action === 'update') {
        const result = await users.updateOne({ _id: user._id, email: user.email }, { $set: { ...changes, updatedAt: new Date() } });
        if (!result.matchedCount) throw new Error(`Account identity changed during ${platform} sync`);
        continue;
      }
      const hash = await bcrypt.hash(password, 12);
      const account = newAccount(row, counterpart, platform, hash);
      const escapedEmail = row.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const email = new RegExp(`^\\s*${escapedEmail}\\s*$`, 'i');
      const { upsertedCount } = await users.updateOne({ email }, { $setOnInsert: account }, { upsert: true });
      if (!upsertedCount) throw new Error(`An account was created during ${platform} sync; preview again`);
    }
  }
}

async function verifyPlan(plans, password) {
  for (const { platform, users, entries } of plans) {
    const current = await users.find({}, { projection }).toArray();
    for (const [rowIndex, { row, user, counterpart, changes, action }] of entries.entries()) {
      if (action === 'restricted') continue;
      const matches = current.filter(account => emailKey(account.email) === row.email);
      const [after] = matches;
      const expected = user ? { ...changes, ...Object.fromEntries(protectedFields.map(key => [key, user[key]])) }
        : newAccount(row, counterpart, platform, after?.password_hash);
      const keys = user ? Object.keys(expected) : ['name', 'position', 'role', 'site', 'active', 'must_change_password'];
      if (matches.length !== 1 || keys.some(key => !isDeepStrictEqual(after[key], expected[key])) ||
          (user ? String(after._id) !== String(user._id) : !await bcrypt.compare(password, after.password_hash))) {
        throw new Error(`Account verification failed in ${platform} for staff row ${rowIndex + 1}`);
      }
    }
  }
}

async function main() {
  const [file, ...flags] = process.argv.slice(2);
  if (!file || flags.length > 1 || flags.some(flag => flag !== '--apply')) {
    throw new Error('Usage: node scripts/sync-showroom-staff.js roster.json [--apply]');
  }
  const roster = readRoster(file);
  require('dotenv').config({ path: path.join(__dirname, '../.env') });
  dns.setDefaultResultOrder('ipv4first');
  if (process.env.STAFF_DNS_SERVERS) dns.setServers(process.env.STAFF_DNS_SERVERS.split(',').map(server => server.trim()));
  const connections = [];
  try {
    const stores = [];
    for (const [platform, key] of [['panel', 'DELIVERY_CENTER_MONGO_URI'], ['leads', 'LEAD_CENTER_MONGO_URI']]) {
      if (!process.env[key]) throw new Error(`Missing ${key}`);
      const connection = mongoose.createConnection(process.env[key], { autoIndex: false, serverSelectionTimeoutMS: 15000 });
      connections.push(connection);
      await connection.asPromise();
      stores.push({ platform, users: connection.db.collection('users') });
    }
    const plans = await planRoster(stores, roster);
    const apply = flags.includes('--apply');
    if (apply) {
      await applyPlan(plans, process.env.STAFF_INITIAL_PASSWORD);
      await verifyPlan(plans, process.env.STAFF_INITIAL_PASSWORD);
    }
    const platforms = Object.fromEntries(plans.map(({ platform, entries }) => [platform, {
      actions: entries.reduce((counts, { action }) => ({ ...counts, [action]: counts[action] + 1 }),
        { create: 0, update: 0, unchanged: 0, restricted: 0 }),
      fields: [...new Set(entries.flatMap(({ changes }) => Object.keys(changes)))].sort(),
    }]));
    console.log(JSON.stringify({ apply, staff: roster.length, platforms }, null, 2));
  } finally {
    await Promise.all(connections.map(connection => connection.close()));
  }
}

module.exports = { applyPlan, newAccount, planRoster, profileChanges, readRoster, verifyPlan };
if (require.main === module) main().catch(error => {
  console.error(error.name === 'Error' ? error.message : `${error.name}: showroom staff synchronization failed`);
  process.exitCode = 1;
});
