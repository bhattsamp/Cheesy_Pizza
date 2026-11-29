const test = require('node:test');
const assert = require('node:assert');
const { invoicePage, when } = require('../server/invoice');

const o = { id: 'ord1', no: 'A-004', ts: Date.UTC(2026, 9, 15, 18, 41), type: 'takeaway', by: 'Jay', customer: { name: 'Vijay <b>', phone: '9725604468' },
  items: [{ qty: 1, name: 'Puff Garlic Strip', unit: 150, size: 's7', addons: ['x'] }, { qty: 1, name: 'Carry Bag', unit: 11, addons: [] }], subtotal: 161, total: 161, paid: true, pay: { mode: 'upi' } };
const opts = { sizes: [{ id: 's7', label: '7"' }], addons: { x: { name: 'Extra cheese' } } };

test('invoice with GST works the tax out of the total', () => {
  const h = invoicePage(o, { name: 'Main', legal: 'Cheesy Foods Pvt Ltd', area: 'Nadiad', phone: '9898905689', gstin: '24AAAAA0000A1Z5', gstRate: 5, fssai: '107240' }, opts);
  assert.match(h, /CHEESY FOODS|Cheesy Foods Pvt Ltd/);
  assert.match(h, /TAX INVOICE/);
  assert.match(h, /Sub Total<\/span><span>₹153.33/);
  assert.match(h, /SGST \(2.5%\)<\/span><span>₹3.83/);
  assert.match(h, /CGST \(2.5%\)<\/span><span>₹3.83/);
  assert.match(h, /Round off Amount:<\/span><span>₹\+0.01/);
  assert.match(h, /Total Payable Amount:<\/span><span>₹161/);
  assert.match(h, /Paid via UPI/);
  assert.match(h, /Token No.<\/div><div class="v">4/);
  assert.match(h, /Vijay &lt;b&gt;/);
  assert.match(h, /FSSAI: 107240/);
  assert.strictEqual(when(o.ts), '16/10/26 12:11 AM');
});

test('invoice without GSTIN shows no tax lines', () => {
  const h = invoicePage(o, { name: 'Main', area: 'Nadiad' }, opts);
  assert.match(h, />INVOICE</);
  assert.doesNotMatch(h, /SGST|TAX INVOICE|GSTIN/);
  assert.match(h, /7&quot;, Extra cheese/);
});

test('invoice for GST added on top shows tax over the net amount and the round off', () => {
  // ₹153 of food + 5% GST = 160.65, billed ₹161
  const ex = { ...o, items: [{ qty: 1, name: 'Pizza', unit: 153, addons: [] }], subtotal: 153, total: 161, gst: { rate: 5, mode: 'excl', tax: 7.65, net: 153 } };
  const h = invoicePage(ex, { name: 'Main', gstin: '24AAAAA0000A1Z5', gstRate: 5 }, opts);
  assert.match(h, /Sub Total<\/span><span>₹153</);
  assert.match(h, /Round off Amount:<\/span><span>₹\+0.34/);
  assert.match(h, /SGST \(2.5%\)<\/span><span>₹3.83/);
  assert.match(h, /Total Payable Amount:<\/span><span>₹161/);
});

test('invoice lists each part of a split payment and the UPI reference', () => {
  const h = invoicePage({ ...o, pay: { mode: 'split', splits: [{ mode: 'cash', amt: 100 }, { mode: 'upi', amt: 61 }], utr: '123456789012' } }, { name: 'Main' }, opts);
  assert.match(h, /Payment mode \(Paid via Cash\)<\/span><span>₹100.00/);
  assert.match(h, /Payment mode \(Paid via UPI · UPI ref 123456789012\)<\/span><span>₹61.00/);
  assert.doesNotMatch(h, /Not Paid/);
});

test('invoice for a part paid order shows what is paid and the balance', () => {
  const h = invoicePage({ ...o, paid: false, pay: { mode: 'split', splits: [{ mode: 'cash', amt: 100 }] } }, { name: 'Main' }, opts);
  assert.match(h, /Payment mode \(Paid via Cash\)<\/span><span>₹100.00/);
  assert.match(h, /Payment mode \(Not Paid\)<\/span><span>₹61.00/);
});

test('dine-in invoice shows the table and the number of persons', () => {
  const h = invoicePage({ ...o, type: 'dine', table: '5', guests: 4 }, { name: 'Main' }, opts);
  assert.match(h, /Table No.<\/div><div class="v">5/);
  assert.match(h, /No. of Persons<\/div><div class="v">4/);
  assert.doesNotMatch(invoicePage(o, { name: 'Main' }, opts), /No. of Persons/);
});

test('merged table invoice groups items by table', () => {
  const h = invoicePage({ ...o, type: 'dine', table: '2', items: [{ qty: 1, name: 'Mexican', unit: 270, addons: [] }, { qty: 2, name: 'Fries', unit: 100, addons: [], from: 'T1' }] }, { name: 'Main' }, opts);
  assert.match(h, /<tr class="grp"><td colspan="4">T2<\/td><td class="r">270/);
  assert.match(h, /<tr class="grp"><td colspan="4">T1<\/td><td class="r">200/);
  assert.ok(h.indexOf('>T2<') < h.indexOf('>T1<'));
  assert.doesNotMatch(invoicePage(o, { name: 'Main' }, opts), /class="grp"/);
});

test('invoice shows the outlet address, and GSTIN and FSSAI only when the outlet has them', () => {
  const h = invoicePage(o, { name: 'Main', legal: 'Cheesy Foods Pvt Ltd', area: 'G 9-10, Radhe Complex, Nadiad', fssai: '107240' }, opts);
  assert.match(h, /G 9-10, Radhe Complex, Nadiad/);
  assert.match(h, /FSSAI : 107240/);
  assert.doesNotMatch(h, /GSTIN/);
  assert.match(h, /Sub Total<\/span><span>₹161/);
  const none = invoicePage(o, { name: 'Main' }, opts);
  assert.doesNotMatch(none, /GSTIN|FSSAI/);
});


test('bill layout: hidden parts, own address and mobile, title and footer', () => {
  const out = { name: 'Main', legal: 'Cheesy Pizza', area: 'Old address', phone: '111', fssai: '107240', bill: { hide: { token: true, biller: true, fssai: true, logo: true }, address: 'Shop 4, College Road, Nadiad', phone: '98989 05689', invTitle: 'BILL', footer: 'Line one\nLine two' } };
  const h = invoicePage(o, out, opts);
  assert.match(h, /Shop 4, College Road, Nadiad/);
  assert.match(h, /98989 05689/);
  assert.doesNotMatch(h, /Old address|Token No\.|Biller Name|FSSAI|logo-badge/);
  assert.match(h, /<div class="tt">BILL<\/div>/);
  assert.match(h, /Line one<br>Line two/);
});

test('bill sections follow the order the owner dragged them to', () => {
  const out = { name: 'Main', area: 'Nadiad', bill: { order: ['footer', 'items', 'head'] } };
  const h = invoicePage(o, out, opts);
  const at = s => h.indexOf(s);
  assert.ok(at('class="ft"') < at('<table>'), 'footer before items');
  assert.ok(at('<table>') < at('<header'), 'items before the heading');
  assert.ok(at('<header') < at('class="grid"'), 'sections not listed keep their standard place after the ones before them');
  const plain = invoicePage(o, { name: 'Main' }, opts);
  assert.ok(plain.indexOf('<header') < plain.indexOf('class="grid"') && plain.indexOf('<table>') < plain.indexOf('class="ft"'));
});
