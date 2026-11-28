---
status: ready
last_updated: 2026-11-28
---

# MVP Plan

## What We're Building
A single-retailer website for an independent footwear store.
- **Retailer admin (PIN protected):** add products, set size/colour stock, view and update orders.
- **Customer storefront (mobile-friendly):** browse products, see only in-stock sizes, cart, checkout (name, phone, pickup or delivery address).
- Payment: pay at pickup / cash on delivery. No gateway.
- Stock is reserved atomically when an order is placed and released on rejection or cancellation.

Deliberately left out: multi-store discovery, POS billing, GST invoices, purchase entries, inventory ledger, SMS/WhatsApp, online payments.

## Why This Form
The full PRD bundles three bets (stock accuracy, billing switch, online demand). One store with one catalogue and a simple order inbox tests the two that matter most with the least build: will the retailer keep stock current, and will customers order.

## Hypotheses Being Tested
1. A retailer will keep size-wise stock updated in software if it is simple enough.
2. Customers near the store will order footwear online from a local store and collect or receive it.
3. The retailer can fulfil online orders alongside normal store operations.

## Success Criteria (2-week pilot with one real store)
- Retailer updates stock on at least 5 of 7 days per week without being reminded.
- At least 20 real products with size-wise stock are live.
- At least 10 orders from real customers (not friends testing).
- Fewer than 3 stock mismatches (customer ordered a size the store did not have).
- Retailer says he would keep using it.

## Distribution Plan
Retailer shares the store link on WhatsApp status, his store counter (QR code), and with existing customers. Founder checks in with the retailer every 2-3 days.

## Experiments Log
(none yet)
