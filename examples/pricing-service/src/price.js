import fs from 'node:fs';

const cfg = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url)));
const legacy = process.env.PRICE_MODE === 'legacy';

export function round(x) {
  return cfg.rounding === 'cents' ? Math.round(x * 100) / 100 : x;
}

export function subtotal(items) {
  return items.reduce((s, i) => s + i.price * i.qty, 0);
}

export function discount(sub) {
  return sub >= cfg.discountThreshold ? (sub * cfg.discountPct) / 100 : 0;
}

export function total(items) {
  const sub = subtotal(items);
  const d = discount(sub);
  const taxable = legacy ? sub : sub - d;
  return round(sub - d + taxable * cfg.taxRate);
}

export function freeShipping(items) {
  const sub = subtotal(items);
  return sub - discount(sub) >= cfg.freeShippingAt;
}
