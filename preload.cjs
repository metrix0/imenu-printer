const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('api', {
    getConfig: () => ipcRenderer.invoke('config:get'),
    getOnboardingStatus: () => ipcRenderer.invoke('onboarding:status'),
    finishOnboarding: () => ipcRenderer.invoke('onboarding:finish'),
    isAuthenticated: () => ipcRenderer.invoke('auth:status'),
    onAuthRequired: callback => {
        ipcRenderer.on('auth:required', (_, restaurantId) => callback(restaurantId))
    },
    getAccounts: () => ipcRenderer.invoke('accounts:list'),
    switchAccount: id => ipcRenderer.invoke('accounts:switch', id),
    saveConfig: (config, restaurantId) => ipcRenderer.invoke('config:save', config, restaurantId),
    selectReceiptLogo: () => ipcRenderer.invoke('receipt-logo:select'),
    getReceiptLogoPreview: imagePath => ipcRenderer.invoke('receipt-logo:preview', imagePath),
    detectPrinters: () => ipcRenderer.invoke('printers:detect'),
    openBluetoothSettings: () => ipcRenderer.invoke('printers:bluetooth-settings'),
    testPrinter: (config, restaurantId) => ipcRenderer.invoke('printer:test', config, restaurantId),
    getPrintHistory: () => ipcRenderer.invoke('orders:history'),
    reprintOrder: (orderId, restaurantId, manual) => ipcRenderer.invoke('orders:reprint', orderId, restaurantId, manual),
    login: payload => ipcRenderer.invoke('auth:login', payload),
    loginWithGoogle: () => ipcRenderer.invoke('auth:google'),
    logout: () => ipcRenderer.invoke('auth:logout'),
    getUpdateStatus: () => ipcRenderer.invoke('update:get-status'),
    checkForUpdates: () => ipcRenderer.invoke('update:check'),
    installUpdate: () => ipcRenderer.invoke('update:install'),
    openSupport: () => ipcRenderer.invoke('support:open'),
    quitApplication: () => ipcRenderer.invoke('app:quit'),

    onUpdateStatus: callback => {
        ipcRenderer.on('update:status', (_, status) => callback(status))
    },

    onLog: callback => {
        ipcRenderer.on('log', (_, message, restaurantId) => callback(message, restaurantId))
    },
})
