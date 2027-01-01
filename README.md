# iMenu Impressora

A Windows desktop app that sends [iMenu](https://www.imenuapp.com.br/) restaurant orders to thermal receipt printers. Built with Electron and Node.js.

[Download the latest Windows installer](https://github.com/metrix0/imenu-printer/releases/latest) · [iMenu ordering platform](https://github.com/metrix0/imenu)

![The app's receipt preview showing a fictional burger order with item prices and a total](docs/receipt-preview.png)

*Sample order from the app's built-in receipt preview.*

## Compatibility

Use the current installer for Windows 10 or 11. The app supports Windows print queues and selected ESC/POS receipt printers over network, USB, or serial connections, depending on the printer and configuration. Windows 7 has a [separate legacy release](https://github.com/metrix0/imenu-printer-windows7-legacy/releases).

## How an order reaches the printer

1. Sign in to the desktop app and choose the printer and receipt settings for the restaurant.
2. iMenu queues orders for printing. The desktop app uses Supabase Realtime signals to wake the restaurant's queue worker and fetch the next available job.
3. The worker formats the receipt and sends it through the configured Windows printer or an ESC/POS connection. If a failed attempt may already have reached the printer, the app avoids resending it automatically.

The [reliability tests](printer-reliability.test.cjs) cover cases such as waiting for active printing before installing an update and keeping the app open if the installer fails to start. Run them with `npm ci` followed by `node --test printer-reliability.test.cjs`.
