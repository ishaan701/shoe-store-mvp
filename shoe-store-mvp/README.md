# Single-retailer footwear store MVP

One store. The retailer keeps size-wise stock up to date; customers browse, pick an in-stock size and place an order (pay at pickup / on delivery).

## Run it

Needs Node 22.13 or newer. No packages to install.

```
ADMIN_PIN=choose-a-pin node server.js
```

- Shop (share this link): http://localhost:3000/
- Retailer admin: http://localhost:3000/admin  (default PIN is `1234` if you don't set ADMIN_PIN)
- Data lives in `store.db` next to the server. Back it up by copying the file.
- Change the port with `PORT=8080`, the database location with `DB_FILE=/data/store.db`.

Check it works: `node test.js`

## What the retailer does
1. **Store info** tab: set store name, address, phone, hours.
2. **Stock** tab: "Add product", then type sizes like `7:2, 8:3, 9:5` (size:pairs). Edit the "On shelf" number any time a pair is sold in the shop or arrives.
3. **Orders** tab: new orders appear here (page checks every 20 s). Accept or reject, then mark ready / out for delivery / completed.

## How stock works
- Online orders *reserve* pairs immediately, so the shop never shows or sells a size that is already spoken for. Two people can't buy the last pair.
- Rejecting or cancelling releases the pairs. Completing the order removes them from the shelf count.
- Walk-in sales are not billed here: the retailer just reduces "On shelf" in the Stock tab. (This is the habit the MVP is testing.)

## Putting it online
Any host that runs Node 22 and keeps a persistent disk (Railway, Render, Fly.io, a small VPS) works. Set `ADMIN_PIN` and point `DB_FILE` at the persistent disk. Serverless hosts that wipe the disk (Vercel functions) will lose the data, so avoid those for this version.

## Deliberately not included
Multiple stores, POS billing, GST invoices, purchase entries, payments, SMS/WhatsApp alerts, customer accounts.
