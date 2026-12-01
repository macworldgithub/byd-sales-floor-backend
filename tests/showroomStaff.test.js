const assert = require('node:assert/strict');
const test = require('node:test');
const { applyPlan, planRoster, verifyPlan } = require('../scripts/sync-showroom-staff');

function store(platform, initial) {
  const records = structuredClone(initial);
  return { platform, records, users: {
    find: () => ({ toArray: async () => structuredClone(records) }),
    async updateOne(filter, update) {
      const found = records.find(user => filter.email instanceof RegExp
        ? filter.email.test(user.email) : user._id === filter._id && user.email === filter.email);
      if (found && update.$set) Object.assign(found, update.$set);
      if (!found && update.$setOnInsert) {
        records.push({ _id: records.length + 1, ...update.$setOnInsert });
        return { upsertedCount: 1 };
      }
      return { matchedCount: Number(Boolean(found)), upsertedCount: 0 };
    },
  } };
}

test('updates an existing profile and provisions its missing counterpart with the initial password', async () => {
  const row = { email: 'staff@example.test', name: 'New Staff Name', position: 'Sales Consultant',
    site: 'BYD Doncaster', status: 'Employed', phone: '0400 000 001' };
  const existing = { _id: 1, email: 'STAFF@example.test', name: 'Former Staff Name', site: 'BYD Fairfield',
    locked_site: 'BYD Fairfield', password_hash: 'existing-hash', role: 'sales_consultant', must_change_password: false };
  const panel = store('panel', [existing]);
  const leads = store('leads', []);
  const plans = await planRoster([panel, leads], [row]);
  assert.deepEqual(plans.map(plan => plan.entries[0].action), ['update', 'create']);
  assert.equal(panel.records[0].name, existing.name);
  const initialPassword = 'temporary-test-password';
  await applyPlan(plans, initialPassword);
  await verifyPlan(plans, initialPassword);
  assert.equal(panel.records[0].name, row.name);
  assert.equal(panel.records[0].password_hash, existing.password_hash);
  assert.equal(panel.records[0].site, existing.site);
  assert.equal(leads.records[0].locked_site, existing.locked_site);
  assert.equal(leads.records[0].must_change_password, true);
  const repeat = await planRoster([panel, leads], [row]);
  assert.deepEqual(repeat.map(plan => plan.entries[0].action), ['unchanged', 'unchanged']);
});
