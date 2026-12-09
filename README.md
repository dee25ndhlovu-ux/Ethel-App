# Octavious

Shop stock, deliveries and till in one page (React + Tailwind, built with Vite).

- **Till:** scan a packet barcode or tap a till button to sell one.
- **Delivery:** scan a box off the truck, set up new products, open boxes onto the shelf.
- **Stock:** see what is running low; tap a product for its numbers and actions.
- **Money:** profit so far, with the full breakdown on request.

Data is saved in the browser (localStorage) on each device.

## Run locally

```
npm install
npm run dev
```

## Deploy on Render

Static site. Build command `npm ci && npm run build`, publish directory `dist` (see `render.yaml`).
