// MongoDB collections for Cheesy Pizza (Mongoose models).
// Each document's _id is the app's own key (menu item id, customer phone, ...).
// Schemas list the fields the app looks up by; `strict: false` keeps every
// other field the app saves (prices, riders, wallet history, order lines, ...).
const mongoose = require('mongoose');
const { Schema } = mongoose;

const opts = { strict: false, minimize: false, versionKey: false };
const doc = (fields = {}, extra = {}) => new Schema({ _id: String, _pos: Number, ...fields }, { ...opts, ...extra });

const orderSchema = doc({ id: String, outletId: String, date: String, status: String, ts: Number });
orderSchema.index({ outletId: 1, date: 1 });
orderSchema.index({ 'customer.phone': 1 });
orderSchema.index({ status: 1 });

const models = {
  // Lookup lists shown in the app
  Category: mongoose.model('Category', doc({ label: String, labelGu: String }), 'categories'),
  OrderType: mongoose.model('OrderType', doc({ label: String }), 'order_types'),
  PaymentMode: mongoose.model('PaymentMode', doc({ label: String, color: String }), 'payment_modes'),
  Setting: mongoose.model('Setting', new Schema({ _id: String, value: Schema.Types.Mixed }, opts), 'settings'),
  Counter: mongoose.model('Counter', new Schema({ _id: String, n: Number }, opts), 'counters'),
  PushToken: mongoose.model('PushToken', new Schema({ _id: String, role: String, outletId: String, staffId: String, orders: [String], ts: Number }, { versionKey: false }), 'push_tokens'), // phones to alert: Admin apps by outlet, customer apps for offers and their orders
  RiderLoc: mongoose.model('RiderLoc', new Schema({ _id: String, lat: Number, lng: Number, acc: Number, speed: Number, name: String, ts: Number }, { versionKey: false }), 'rider_locations'), // latest rider position per order out for delivery
  Login: mongoose.model('Login', new Schema({ _id: String, staffId: String, role: String, outletId: String, device: String, label: String, ip: String, ts: Number, seen: Number, ended: Number, endedBy: String }, { versionKey: false }), 'logins'), // staff logged in on each device (server/logins.js)
  Image: mongoose.model('Image', new Schema({ _id: String, type: String, data: Buffer, ts: Number }, { versionKey: false }), 'images'), // uploaded menu photos

  // App data
  Size: mongoose.model('Size', doc({ id: String }), 'sizes'),
  Outlet: mongoose.model('Outlet', doc({ id: String, code: String }), 'outlets'),           // riders: [{name, phone}], alert: {tone, vol, loop}, alertSound
  MenuItem: mongoose.model('MenuItem', doc({ id: String, cat: String }), 'menu_items'),     // prices: {size: price}
  Addon: mongoose.model('Addon', doc(), 'addons'),                                          // prices: {size: price}
  Offer: mongoose.model('Offer', doc({ id: String, type: String }), 'offers'),
  Combo: mongoose.model('Combo', doc({ id: String }), 'combos'),
  ExtraMenu: mongoose.model('ExtraMenu', doc({ id: String }), 'extra_menus'),               // items: [{name, prices: {size: price}}]
  Staff: mongoose.model('Staff', doc({ id: String, pinHash: String }), 'staff'),
  Customer: mongoose.model('Customer', doc({ phone: String, pinHash: String }), 'customers'), // tx, myCodes
  Order: mongoose.model('Order', orderSchema, 'orders'),
  Backup: mongoose.model('Backup', new Schema({ _id: String, data: Buffer, size: Number, ts: Number }, { versionKey: false }), 'backups'), // daily copy of all data, kept 30 days
  UpiAlert: mongoose.model('UpiAlert', doc({ id: String, outletId: String, ts: Number, orderId: String }), 'upi_alerts'), // payments read from the shop UPI app's alerts
  CustomCategory: mongoose.model('CustomCategory', doc({ id: String }), 'custom_categories'), // menu categories the owner adds                                   // items, customer, pay, times
};

module.exports = models;
