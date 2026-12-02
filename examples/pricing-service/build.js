import fs from 'node:fs';
import { total, freeShipping } from './src/price.js';

const catalog = [
  { sku: 'mug', items: [{ price: 12, qty: 1 }] },
  { sku: 'mug-6pack', items: [{ price: 12, qty: 6 }] },
  { sku: 'espresso-kit', items: [{ price: 149, qty: 1 }] },
];
fs.mkdirSync('dist', { recursive: true });
const out = catalog.map((c) => ({ sku: c.sku, total: total(c.items), freeShipping: freeShipping(c.items) }));
fs.writeFileSync('dist/catalog.json', JSON.stringify(out, null, 2));
console.log(`built ${out.length} prices (request ${Math.random().toString(36).slice(2, 8)})`);
