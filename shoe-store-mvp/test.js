// End-to-end check of the order + stock flow. Run: node test.js
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');
process.env.DB_FILE = path.join(os.tmpdir(), `shoe-test-${Date.now()}.db`);
process.env.ADMIN_PIN = '9999';
process.env.PORT = '0';
const { server } = require('./server.js');

(async () => {
  await new Promise(r => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (m, p, body, admin) => {
    const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json', ...(admin ? { 'X-Admin-Pin': '9999' } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const ok = (name) => console.log('  ✓', name);

  assert.equal((await call('GET', '/api/admin/orders')).status, 401); ok('admin API rejects requests without PIN');
  assert.equal((await call('POST', '/api/admin/login', { pin: 'bad' })).status, 401); ok('wrong PIN rejected');

  const created = await call('POST', '/api/admin/products', { name: 'Air Max', brand: 'Nike', price: 5000, mrp: 6000, variants: [{ size: '8', colour: 'Black', on_hand: 1 }, { size: '9', colour: 'Black', on_hand: 5 }, { size: '10', colour: 'Black', on_hand: 0 }] }, true);
  assert.equal(created.status, 201);
  let cat = (await call('GET', '/api/products')).data;
  assert.equal(cat.length, 1);
  assert.deepEqual(cat[0].variants.map(v => v.size), ['8', '9']); ok('storefront shows only sizes in stock (size 10 hidden)');
  const v8 = cat[0].variants[0].id, v9 = cat[0].variants[1].id;

  // concurrency: 5 people race for the last pair of size 8
  const mk = (i) => call('POST', '/api/orders', { name: 'C' + i, phone: '98765432' + (10 + i), fulfilment: 'PICKUP', items: [{ variant_id: v8, qty: 1 }] });
  const results = await Promise.all([0, 1, 2, 3, 4].map(mk));
  const won = results.filter(r => r.status === 201), lost = results.filter(r => r.status === 409);
  assert.equal(won.length, 1); assert.equal(lost.length, 4); ok('last pair: 1 order succeeded, 4 got "sold out" (no overselling)');
  assert.equal((await call('GET', '/api/products')).data[0].variants.some(v => v.id === v8), false); ok('size 8 disappears from shop once reserved');

  // multi-line order, partial failure rolls back everything
  const bad = await call('POST', '/api/orders', { name: 'Z', phone: '9876543299', fulfilment: 'PICKUP', items: [{ variant_id: v9, qty: 2 }, { variant_id: v8, qty: 1 }] });
  assert.equal(bad.status, 409);
  let adm = (await call('GET', '/api/admin/products', null, true)).data[0].variants;
  assert.equal(adm.find(v => v.id === v9).reserved, 0); ok('failed multi-item order rolls back (size 9 not left reserved)');

  // validation
  assert.equal((await call('POST', '/api/orders', { name: '', phone: '1', fulfilment: 'PICKUP', items: [{ variant_id: v9, qty: 1 }] })).status, 400); ok('bad customer details rejected');
  assert.equal((await call('POST', '/api/orders', { name: 'A', phone: '9876543210', fulfilment: 'DELIVERY', items: [{ variant_id: v9, qty: 1 }] })).status, 400); ok('delivery without address rejected');

  // reject releases stock
  const orders = (await call('GET', '/api/admin/orders', null, true)).data;
  const o1 = orders[0];
  const rej = await call('PATCH', `/api/admin/orders/${o1.id}/status`, { status: 'REJECTED', reason: 'Damaged' }, true);
  assert.equal(rej.data.status, 'REJECTED');
  assert.equal((await call('GET', '/api/products')).data[0].variants.some(v => v.id === v8), true); ok('rejecting an order releases the reservation');
  assert.equal((await call('PATCH', `/api/admin/orders/${o1.id}/status`, { status: 'ACCEPTED' }, true)).status, 400); ok('invalid status transition blocked');

  // happy path: place -> accept -> ready -> complete, stock reduces exactly once
  const placed = await call('POST', '/api/orders', { name: 'Ravi', phone: '9000000001', fulfilment: 'PICKUP', items: [{ variant_id: v9, qty: 2 }] });
  const oid = (await call('GET', '/api/admin/orders', null, true)).data.find(o => o.number === placed.data.number).id;
  for (const s of ['ACCEPTED', 'READY_FOR_PICKUP', 'COMPLETED']) assert.equal((await call('PATCH', `/api/admin/orders/${oid}/status`, { status: s }, true)).data.status, s);
  adm = (await call('GET', '/api/admin/products', null, true)).data[0].variants;
  const a9 = adm.find(v => v.id === v9);
  assert.equal(a9.on_hand, 3); assert.equal(a9.reserved, 0); ok('completed order: on-hand 5 → 3, reserved back to 0 (deducted once)');

  // customer lookup requires matching phone
  assert.equal((await call('GET', `/api/orders/lookup?number=${placed.data.number}&phone=9111111111`)).status, 404);
  assert.equal((await call('GET', `/api/orders/lookup?number=${placed.data.number}&phone=9000000001`)).data.status, 'COMPLETED'); ok('order lookup needs the right phone number');

  // customer cancel only before acceptance
  const p2 = await call('POST', '/api/orders', { name: 'Sam', phone: '9000000002', fulfilment: 'PICKUP', items: [{ variant_id: v9, qty: 1 }] });
  assert.equal((await call('POST', '/api/orders/lookup/cancel', { number: p2.data.number, phone: '9000000002' })).data.status, 'CANCELLED'); ok('customer can cancel a not-yet-accepted order');

  // stock adjust can't go below reserved
  const p3 = await call('POST', '/api/orders', { name: 'Tia', phone: '9000000003', fulfilment: 'PICKUP', items: [{ variant_id: v9, qty: 2 }] });
  assert.equal((await call('PUT', `/api/admin/variants/${v9}/stock`, { on_hand: 1 }, true)).status, 400);
  assert.equal((await call('PUT', `/api/admin/variants/${v9}/stock`, { on_hand: 10 }, true)).status, 200); ok('stock edit blocked below reserved, allowed above');

  console.log('\nAll checks passed.');
  server.close(); process.exit(0);
})().catch(e => { console.error('FAILED:', e); process.exit(1); });
