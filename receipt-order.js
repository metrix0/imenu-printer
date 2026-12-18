// Shared by the settings preview and all printer transports.
function receiptSectionOrder(saved) {
    const defaults = [
        'ORDER_NUMBER', 'CUSTOMER_NAME', 'CUSTOMER_PHONE', 'ADDRESS',
        'ITEMS', 'TOTALS', 'PAYMENT', 'FOOTER', 'ORDER_TIME',
    ]
    // A malformed preference must never hide or duplicate a section.
    return Array.isArray(saved) && saved.length === defaults.length &&
        defaults.every(key => saved.includes(key)) ? saved : defaults
}

if (typeof module !== 'undefined') module.exports = receiptSectionOrder
