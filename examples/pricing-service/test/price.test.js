import test from 'node:test';
import assert from 'node:assert/strict';
import { subtotal, total, freeShipping } from '../src/price.js';

test('subtotal sums line items', () => assert.equal(subtotal([{ price: 10, qty: 3 }]), 30));
test('small order gets no discount', () => assert.equal(total([{ price: 20, qty: 2 }]), 43.2));
test('medium order gets no discount', () => assert.equal(total([{ price: 30, qty: 2 }]), 64.8));
test('large order gets 10% off, taxed after discount', () => assert.equal(total([{ price: 50, qty: 3 }]), 145.8));
test('totals round to cents', () => assert.equal(total([{ price: 0.333, qty: 3 }]), 1.08));
test('free shipping for an $80 cart', () => assert.equal(freeShipping([{ price: 80, qty: 1 }]), true));
test('free shipping for a $90 cart', () => assert.equal(freeShipping([{ price: 90, qty: 1 }]), true));
test('no free shipping for a $70 cart', () => assert.equal(freeShipping([{ price: 70, qty: 1 }]), false));
