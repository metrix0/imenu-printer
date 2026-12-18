const WebSocket = require('ws')
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, MenuItem, nativeImage, net: electronNet, shell, Tray, safeStorage } = require('electron')
const path = require('path')
const fs = require('fs')
const http = require('http')
const https = require('https')
const net = require('net')
const os = require('os')
const { exec, execFile, spawn } = require('child_process')
const { createHash, randomUUID } = require('crypto')
const { createClient } = require('@supabase/supabase-js')
const { SerialPort } = require('serialport')
const iconv = require('iconv-lite')
const receiptSectionOrder = require('./receipt-order.js')

const baseDir = app.getPath('userData')
const configPath = path.join(baseDir, 'config.json')
const onboardingPath = path.join(baseDir, 'printer-onboarding.json')
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) app.quit()

const PRINTER_CONFIG_URL = process.env.IMENU_PRINTER_CONFIG_URL || 'https://www.imenuapp.com.br/api/printer/config'
const connectionConfigPath = path.join(baseDir, 'connection-config.json')
let connectionConfig = null
let remoteUpdatePolicy = null
let updateInstallRequested = false
let activePrintOperations = 0
let activePrinterCycles = 0
let printOutput = Promise.resolve()
const PRINT_API_URL = process.env.IMENU_PRINTER_API_URL || 'https://www.imenuapp.com.br/api/printer'
const authSessionPath = path.join(baseDir, 'auth-session.json')
const GOOGLE_AUTH_CALLBACK_HOST = '127.0.0.1'
const GOOGLE_AUTH_CALLBACK_PORT = 47819
const GOOGLE_AUTH_CALLBACK_PATH = '/auth/callback'
const GOOGLE_AUTH_CALLBACK_URL = `http://${GOOGLE_AUTH_CALLBACK_HOST}:${GOOGLE_AUTH_CALLBACK_PORT}${GOOGLE_AUTH_CALLBACK_PATH}`
const GOOGLE_AUTH_TIMEOUT_MS = 5 * 60 * 1000

let win = null
let tray = null
let forceQuit = false
const printerWorkers = new Map()
const authClients = new Map()
const expiredAccounts = new Set()
const manualPrints = new Map()
let loginInProgress = false
let googleLoginInProgress = false

const RECEIPT_DEFAULT_PAPER_WIDTH = '58'
const RECEIPT_PAPER_COLUMNS = {
    '58': 32,
    '80': 48,
}
const RECEIPT_LOGO_MAX_WIDTH = 320
const RECEIPT_LOGO_MAX_HEIGHT = 160
const RECEIPT_LOGO_THRESHOLD = 180
const RECEIPT_LOGO_SIZES = {
    small: { width: 160, height: 80 },
    medium: { width: 240, height: 120 },
    large: { width: RECEIPT_LOGO_MAX_WIDTH, height: RECEIPT_LOGO_MAX_HEIGHT },
}
const MAX_PRINT_ATTEMPTS = 5
const LEGACY_MAX_PRINT_ATTEMPTS = 3
const PRINT_RETRY_DELAYS_MS = [1000, 30 * 1000, 90 * 1000, 180 * 1000]
const PRINT_OPERATION_TIMEOUT_MS = 20 * 1000
const RECEIPT_BUILD_TIMEOUT_MS = 15 * 1000
const UPDATE_INITIAL_DELAY_MS = 15 * 1000
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const UPDATE_REPOSITORY = 'metrix0/imenu-printer'
const SUPPORT_WHATSAPP_URL = 'https://wa.me/5519997235394?text=' + encodeURIComponent('Olá, preciso de ajuda com o iMenu Impressora!')

let updateCheckInProgress = false
let updateDownloadInProgress = false
let pendingUpdate = null
let updateInstallScheduled = false
const receiptLogoCache = new Map()
const printerAvailabilityCache = new Map()
let updateState = {
    status: 'idle',
    currentVersion: app.getVersion(),
    availableVersion: null,
    progress: null,
    message: 'Verificação automática de atualizações ativada.',
}

const ESC = {
    init: '\x1B\x40',

    alignLeft: '\x1B\x61\x00',
    alignCenter: '\x1B\x61\x01',

    fontA: '\x1B\x4D\x00',

    boldOn: '\x1B\x45\x01',
    boldOff: '\x1B\x45\x00',

    normalSize: '\x1D\x21\x00',
    doubleHeight: '\x1D\x21\x10',
    doubleSize: '\x1D\x21\x11',

    underlineOff: '\x1B\x2D\x00',
    charSpacingNormal: '\x1B\x20\x00',

    densityStrong1: '\x1D\x28\x45\x04\x00\x05\x05\x05\x05',
    densityStrong2: '\x12\x23\x07',

    cut: '\x1D\x56\x41\x10',
}


function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function createOperationError(message, retryable = true) {
    const error = new Error(message)
    error.printRetryable = retryable
    return error
}

function withTimeout(promise, timeoutMs, message) {
    let timeout = null

    const timeoutPromise = new Promise((_, reject) => {
        timeout = setTimeout(() => {
            reject(createOperationError(message, true))
        }, timeoutMs)
    })

    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timeout) clearTimeout(timeout)
    })
}

function sendLog(message, restaurantId) {
    console.log(message)
    if (win && !win.isDestroyed()) win.webContents.send('log', String(message), restaurantId)
}

function isLegacyBuild() {
    return String(app.getName() || '').toLowerCase().includes('legacy')
}

function publishUpdateStatus(patch = {}) {
    updateState = {
        ...updateState,
        ...patch,
        currentVersion: app.getVersion(),
    }

    if (win && !win.isDestroyed()) {
        win.webContents.send('update:status', updateState)
    }

    return updateState
}

function compareVersions(left, right) {
    const leftParts = String(left || '').replace(/^v/i, '').split('.').map(Number)
    const rightParts = String(right || '').replace(/^v/i, '').split('.').map(Number)
    const length = Math.max(leftParts.length, rightParts.length)

    for (let index = 0; index < length; index += 1) {
        const leftValue = Number.isFinite(leftParts[index]) ? leftParts[index] : 0
        const rightValue = Number.isFinite(rightParts[index]) ? rightParts[index] : 0

        if (leftValue > rightValue) return 1
        if (leftValue < rightValue) return -1
    }

    return 0
}

function requestJson(url, redirectCount = 0) {
    return new Promise((resolve, reject) => {
        const request = https.get(url, {
            headers: {
                'User-Agent': 'iMenu-Impressora',
                Accept: 'application/vnd.github+json',
            },
        }, response => {
            response.on('error', reject)
            if (
                response.statusCode >= 300 &&
                response.statusCode < 400 &&
                response.headers.location &&
                redirectCount < 5
            ) {
                response.resume()
                requestJson(new URL(response.headers.location, url).toString(), redirectCount + 1)
                    .then(resolve, reject)
                return
            }

            if (response.statusCode !== 200) {
                response.resume()
                reject(new Error(`Falha ao verificar atualização (HTTP ${response.statusCode}).`))
                return
            }

            let body = ''
            response.setEncoding('utf8')
            response.on('data', chunk => {
                body += chunk
            })
            response.on('end', () => {
                try {
                    resolve(JSON.parse(body))
                } catch (error) {
                    reject(error)
                }
            })
        })

        request.setTimeout(15000, () => {
            request.destroy(new Error('Tempo limite ao verificar atualização.'))
        })
        request.on('error', reject)
    })
}

function validPrinterConnection(data) {
    if (!data || typeof data.supabaseUrl !== 'string' || typeof data.supabaseAnonKey !== 'string') return null
    try {
        const parsed = new URL(data.supabaseUrl)
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
        const parts = data.supabaseAnonKey.split('.')
        const isPublic = data.supabaseAnonKey.startsWith('sb_publishable_') ||
            (parts.length === 3 && JSON.parse(Buffer.from(parts[1], 'base64url').toString()).role === 'anon')
        if (!isPublic) return null
        return { supabaseUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ''), supabaseAnonKey: data.supabaseAnonKey }
    } catch {
        return null
    }
}

function requiredPrinterUpdate() {
    return Boolean(remoteUpdatePolicy?.forceUpdate &&
        /^\d+\.\d+\.\d+$/.test(remoteUpdatePolicy.minimumVersion || '') &&
        compareVersions(app.getVersion(), remoteUpdatePolicy.minimumVersion) < 0)
}

async function requestSystemConfig(url) {
    // Chromium uses the Windows proxy and certificate settings.
    const response = await electronNet.fetch(url, {
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
    })
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
    return response.json()
}

async function refreshPrinterConnection(useSystemNetwork = false) {
    const url = PRINTER_CONFIG_URL + (isLegacyBuild() ? '?edition=legacy' : '')
    const data = useSystemNetwork
        ? await requestSystemConfig(url)
        : await withTimeout(requestJson(url), 6000, 'Tempo limite ao buscar configuração da impressora.')
    const validated = validPrinterConnection(data)
    if (!validated) throw new Error('Configuração pública inválida.')

    // Existing sessions continue with their connection until the next launch.
    if (!connectionConfig) connectionConfig = validated
    const policy = data.updates
    remoteUpdatePolicy = policy?.forceUpdate === true &&
        typeof policy.latestVersion === 'string' && /^\d+\.\d+\.\d+$/.test(policy.latestVersion) &&
        typeof policy.minimumVersion === 'string' && /^\d+\.\d+\.\d+$/.test(policy.minimumVersion) &&
        compareVersions(policy.minimumVersion, policy.latestVersion) <= 0
        ? { latestVersion: policy.latestVersion, minimumVersion: policy.minimumVersion,
            forceUpdate: true, downloadUrl: policy.downloadUrl }
        : null

    try {
        fs.mkdirSync(baseDir, { recursive: true })
        fs.writeFileSync(connectionConfigPath, JSON.stringify(validated), { mode: 0o600 })
    } catch (error) {
        sendLog('Não foi possível guardar a configuração pública: ' + error.message)
    }
}

function describeConfigFailure(error) {
    // Never copy raw messages, URLs, response bodies or keys into support diagnostics.
    const message = error?.message || ''
    const http = message.match(/^(?:Falha ao verificar atualização \()?HTTP (\d{3})(?:\)\.)?$/)
    if (http) return `Resposta do servidor (HTTP ${http[1]})`
    if (error?.name === 'SyntaxError') return 'Resposta inválida (JSON inválido)'
    if (message === 'Configuração pública inválida.') return 'Configuração inválida (INVALID_CONFIG)'
    if (error?.name === 'TimeoutError' || message.startsWith('Tempo limite ao ')) {
        return 'Tempo limite excedido (ETIMEDOUT)'
    }

    const chromiumCode = message.match(/^(?:net::)?(ERR_[A-Z0-9_]+)\b/)?.[1]
    const networkCode = /^(?:E[A-Z0-9_]+|CERT_[A-Z_]+|UNABLE_TO_[A-Z_]+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/
    const code = [error?.code, error?.cause?.code, chromiumCode]
        .find(value => typeof value === 'string' && value.length <= 64 && networkCode.test(value))
    if (!code) return 'Falha sem código informado'
    if (/DNS|NAME_NOT_RESOLVED|ENOTFOUND|EAI_/.test(code)) return `Falha de DNS (${code})`
    if (/CERT|TLS|SSL|ISSUER|SELF_SIGNED/.test(code)) return `Falha de certificado ou TLS (${code})`
    if (/TIMED?_?OUT/.test(code)) return `Tempo limite excedido (${code})`
    return `Falha de conexão (${code})`
}

async function retryPrinterConnection(first, second) {
    const message = 'Não foi possível carregar a configuração da impressora.'
    const diagnostics = [
        `iMenu Impressora ${app.getVersion()}`,
        `1. Conexão direta — ${first}`,
        `2. Conexão do sistema — ${second}`,
    ].join('\n')
    let hint = 'Verifique a conexão ou copie o diagnóstico para o suporte.'
    while (true) {
        const { response } = await dialog.showMessageBox({
            type: 'error',
            title: 'iMenu Impressora',
            message,
            detail: diagnostics + '\n\n' + hint,
            buttons: ['Tentar novamente', 'Sair', 'Copiar diagnóstico'],
            defaultId: 0,
            cancelId: 1,
        })
        if (response !== 2) return response === 0
        try {
            clipboard.writeText(message + '\n' + diagnostics)
            hint = 'Diagnóstico copiado. Envie ao suporte do iMenu.'
        } catch {
            hint = 'Não foi possível copiar. Envie uma foto desta tela ao suporte.'
        }
    }
}

async function initializePrinterConnection() {
    while (true) {
        let firstFailure
        try {
            await refreshPrinterConnection()
            return true
        } catch (error) {
            firstFailure = describeConfigFailure(error)
            sendLog('Falha ao buscar configuração: ' + firstFailure)
        }
        try {
            connectionConfig = validPrinterConnection(JSON.parse(fs.readFileSync(connectionConfigPath, 'utf8')))
        } catch {}
        if (connectionConfig) {
            sendLog('Servidor de configuração indisponível. Usando a última configuração pública salva.')
            return true
        }

        try {
            await refreshPrinterConnection(true)
            return true
        } catch (error) {
            if (!await retryPrinterConnection(firstFailure, describeConfigFailure(error))) return false
        }
    }
}

async function verifyUpdateChecksum(filePath, digest) {
    const expected = /^sha256:([0-9a-f]{64})$/i.exec(String(digest || ''))?.[1]
    if (!expected) return false
    const actual = await new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        const stream = fs.createReadStream(filePath)
        stream.on('data', chunk => hash.update(chunk))
        stream.on('error', reject)
        stream.on('end', () => resolve(hash.digest('hex')))
    })
    if (actual.toLowerCase() !== expected.toLowerCase()) {
        try { fs.unlinkSync(filePath) } catch {}
        throw new Error('O instalador baixado falhou na verificação de integridade.')
    }
    return true
}

function installUpdateIfIdle() {
    if (!updateInstallRequested || activePrintOperations > 0 || activePrinterCycles > 0) return
    installPendingUpdate()
}

function downloadUpdateFile(url, filePath, redirectCount = 0) {
    return new Promise((resolve, reject) => {
        const request = https.get(url, {
            headers: { 'User-Agent': 'iMenu-Impressora' },
        }, response => {
            if (
                response.statusCode >= 300 &&
                response.statusCode < 400 &&
                response.headers.location &&
                redirectCount < 8
            ) {
                response.resume()
                downloadUpdateFile(
                    new URL(response.headers.location, url).toString(),
                    filePath,
                    redirectCount + 1
                ).then(resolve, reject)
                return
            }

            if (response.statusCode !== 200) {
                response.resume()
                reject(new Error(`Falha ao baixar atualização (HTTP ${response.statusCode}).`))
                return
            }

            fs.mkdirSync(path.dirname(filePath), { recursive: true })
            const tempPath = `${filePath}.download`
            const stream = fs.createWriteStream(tempPath)
            const total = Number(response.headers['content-length'] || 0)
            let received = 0
            let lastReported = -1

            response.on('data', chunk => {
                received += chunk.length
                if (total > 0) {
                    const progress = Math.min(100, Math.floor((received / total) * 100))
                    if (progress !== lastReported && progress % 5 === 0) {
                        lastReported = progress
                        publishUpdateStatus({
                            status: 'downloading',
                            progress,
                            message: `Baixando atualização... ${progress}%`,
                        })
                    }
                }
            })

            response.pipe(stream)
            stream.on('finish', () => {
                stream.close(() => {
                    try {
                        if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
                        fs.renameSync(tempPath, filePath)
                        resolve(filePath)
                    } catch (error) {
                        reject(error)
                    }
                })
            })
            stream.on('error', error => {
                stream.destroy()
                try {
                    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
                } catch {}
                reject(error)
            })
        })

        request.setTimeout(30000, () => {
            request.destroy(new Error('Tempo limite ao baixar atualização.'))
        })
        request.on('error', reject)
    })
}

async function checkForAppUpdate({ installRequired = false } = {}) {
    if (isLegacyBuild()) {
        return publishUpdateStatus({
            status: 'legacy',
            availableVersion: null,
            progress: null,
            message: 'Atualizações do Windows 7/8 são instaladas manualmente.',
        })
    }

    if (!app.isPackaged) {
        return publishUpdateStatus({
            status: 'development',
            availableVersion: null,
            progress: null,
            message: 'Atualizações automáticas ficam ativas no aplicativo instalado.',
        })
    }

    if (updateCheckInProgress || updateDownloadInProgress || updateInstallRequested || updateInstallScheduled) {
        return updateState
    }
    updateCheckInProgress = true

    publishUpdateStatus({
        status: 'checking',
        progress: null,
        message: 'Verificando atualizações...',
    })

    try {
        await refreshPrinterConnection().catch(() => {})
        const release = await requestJson(
            `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`
        )
        const version = String(release?.tag_name || '').replace(/^v/i, '').trim()

        if (!version || compareVersions(version, app.getVersion()) <= 0) {
            if (requiredPrinterUpdate()) throw new Error('Versão obrigatória ainda não publicada.')
            pendingUpdate = null
            return publishUpdateStatus({
                status: 'current',
                availableVersion: null,
                progress: null,
                message: `Versão ${app.getVersion()} atualizada.`,
            })
        }

        const installer = (release.assets || []).find(asset =>
            /\.exe$/i.test(String(asset?.name || '')) &&
            !/\.blockmap$/i.test(String(asset?.name || '')) &&
            Number(asset?.size || 0) > 1000000
        )

        if (!installer?.browser_download_url) {
            throw new Error('A nova versão não possui um instalador válido.')
        }

        const updateDir = path.join(baseDir, 'updates', version)
        const installerPath = path.join(updateDir, `iMenu-Impressora-${version}.exe`)
        const mandatory = requiredPrinterUpdate()
        if (mandatory && compareVersions(version, remoteUpdatePolicy.minimumVersion) < 0) {
            throw new Error('Instalador anterior à versão mínima exigida.')
        }
        if (mandatory && !/^sha256:[0-9a-f]{64}$/i.test(String(installer.digest || ''))) {
            throw new Error('Instalador obrigatório sem hash SHA-256 verificável.')
        }

        pendingUpdate = { version, installerPath, installer }
        if (mandatory && installRequired) return (await downloadAndInstallUpdate()).status

        return publishUpdateStatus({
            status: 'available',
            availableVersion: version,
            progress: null,
            message: `Nova versão ${version} disponível.`,
        })
    } catch (error) {
        return publishUpdateStatus({
            status: 'error',
            progress: null,
            message: requiredPrinterUpdate() ? 'Atualização obrigatória indisponível. A impressão continuará funcionando.' : 'Não foi possível verificar atualizações agora.',
        })
    } finally {
        updateCheckInProgress = false
    }
}

async function downloadAndInstallUpdate() {
    if (updateDownloadInProgress || updateInstallRequested || updateInstallScheduled || !pendingUpdate?.installer) {
        return { ok: false, status: updateState }
    }

    const { version, installerPath, installer } = pendingUpdate
    updateDownloadInProgress = true

    try {
        const installerCached = fs.existsSync(installerPath) &&
            fs.statSync(installerPath).size === Number(installer.size)
        publishUpdateStatus({
            status: 'downloading',
            availableVersion: version,
            progress: 0,
            message: installerCached ? 'Preparando atualização...' : 'Baixando atualização...',
        })
        if (!installerCached) {
            await downloadUpdateFile(installer.browser_download_url, installerPath)
        }

        await verifyUpdateChecksum(installerPath, installer.digest)
        return await installPendingUpdate()
    } catch (error) {
        return {
            ok: false,
            status: publishUpdateStatus({
                status: 'available',
                progress: null,
                message: requiredPrinterUpdate()
                    ? 'Atualização obrigatória indisponível. A impressão continuará funcionando.'
                    : 'Não foi possível baixar ou verificar a atualização. Tente novamente.',
            }),
        }
    } finally {
        updateDownloadInProgress = false
    }
}

async function installPendingUpdate() {
    if (updateInstallScheduled) return { ok: false, status: updateState }

    updateInstallRequested = false
    if (
        isLegacyBuild() ||
        !app.isPackaged ||
        !pendingUpdate?.installerPath ||
        !fs.existsSync(pendingUpdate.installerPath)
    ) {
        return {
            ok: false,
            status: publishUpdateStatus({
                status: pendingUpdate?.installer ? 'available' : 'error',
                progress: null,
                message: 'A atualização ainda não está pronta.',
            }),
        }
    }

    if (activePrinterCycles > 0 || activePrintOperations > 0) {
        updateInstallRequested = true
        return {
            ok: false,
            status: publishUpdateStatus({
                status: 'waiting',
                progress: 100,
                message: 'Aguardando terminar a impressão em andamento...',
            }),
        }
    }

    updateInstallScheduled = true

    try {
        const child = spawn(
            pendingUpdate.installerPath,
            ['--updated', '/S', '--force-run'],
            {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            }
        )
        // spawn errors are emitted asynchronously. Keep the current app alive
        // unless Windows confirms that the installer process has started.
        await new Promise((resolve, reject) => {
            child.once('error', reject)
            child.once('spawn', resolve)
        })
        child.unref()
        stopLoop()

        const status = publishUpdateStatus({
            status: 'installing',
            availableVersion: pendingUpdate.version,
            progress: 100,
            message: 'Instalando atualização...',
        })

        forceQuit = true
        setTimeout(() => app.quit(), 250)

        return { ok: true, status }
    } catch (error) {
        updateInstallScheduled = false
        for (const worker of printerWorkers.values()) wakePrinter(worker)
        return {
            ok: false,
            status: publishUpdateStatus({
                status: 'available',
                progress: null,
                message: 'Não foi possível iniciar a atualização.',
            }),
        }
    }
}

function scheduleUpdateChecks() {
    if (isLegacyBuild() || !app.isPackaged) return

    const initialTimer = setTimeout(() => {
        checkForAppUpdate({ installRequired: true }).catch(() => {})
    }, UPDATE_INITIAL_DELAY_MS)
    initialTimer.unref?.()

    const interval = setInterval(() => {
        checkForAppUpdate({ installRequired: true }).catch(() => {})
    }, UPDATE_CHECK_INTERVAL_MS)
    interval.unref?.()
}

function configDefaults() {
    return {
        RESTAURANT_ID: '',
        RESTAURANT_NAME: '',
        LOGGED_IN_EMAIL: '',
        RESTAURANT_LOGO_URL: '',

        PRINTER_MODE: 'bluetooth',
        PRINTER_COM_PORT: '',
        PRINTER_BAUD_RATE: 9600,

        PRINTER_NAME: '',
        PRINTER_RENDER_MODE: 'escpos',
        WINDOWS_PAPER_WIDTH_MM: 58,
        WINDOWS_PAPER_HEIGHT_MM: 150,
        WINDOWS_MARGIN_MM: 2,
        PRINTER_IP: '',
        PRINTER_PORT: 9100,
        PRINT_TWO_COPIES: false,
        PRINTER_SECONDARY: null,
        PRINTER_VIA_1: 'primary',
        PRINTER_VIA_2: 'primary',

        RECEIPT_TITLE: 'COZINHA',
        RECEIPT_FOOTER_TEXT: '',
        RECEIPT_SHOW_ORDER_NUMBER: true,
        RECEIPT_SHOW_ORDER_TIME: true,
        RECEIPT_SHOW_CUSTOMER_NAME: true,
        RECEIPT_SHOW_CUSTOMER_PHONE: true,
        RECEIPT_SHOW_ADDRESS: true,
        RECEIPT_SHOW_PAYMENT: true,
        RECEIPT_SHOW_ITEM_PRICES: true,
        RECEIPT_SHOW_SUBITEMS: true,
        RECEIPT_SHOW_OBSERVATIONS: true,
        RECEIPT_SHOW_TOTALS: true,
        RECEIPT_PAPER_WIDTH: RECEIPT_DEFAULT_PAPER_WIDTH,
        RECEIPT_TEXT_SIZE: 'normal',
        RECEIPT_ORDER_SIZE: 'extra',
        RECEIPT_ITEM_SIZE: 'large',
        RECEIPT_TOTAL_SIZE: 'extra',
        RECEIPT_SPACING: 'normal',
        RECEIPT_SHOW_LOGO: false,
        RECEIPT_LOGO_PATH: '',
        RECEIPT_LOGO_POSITION: 'top',
        RECEIPT_LOGO_SIZE: 'large',

        POLL_EVERY_MS: 60000,
        CONNECT_TIMEOUT_MS: 5000,
    }

}

function readProfiles() {
    const empty = { activeId: '', accounts: {}, initialSettings: {} }
    if (!fs.existsSync(configPath)) return empty
    try {
        const stored = JSON.parse(fs.readFileSync(configPath, 'utf8'))
        if (stored.accounts && typeof stored.accounts === 'object') return stored
        if (!stored.RESTAURANT_ID) return { ...empty, initialSettings: stored }
        return {
            ...empty,
            activeId: stored.RESTAURANT_ID,
            legacyId: stored.RESTAURANT_ID,
            accounts: { [stored.RESTAURANT_ID]: { config: stored, connected: true } },
        }
    } catch (error) {
        console.error('Configuração inválida: ' + error.message)
        return empty
    }
}

function readConfig(restaurantId) {
    const profiles = readProfiles()
    const id = restaurantId ?? profiles.activeId
    return {
        ...configDefaults(),
        ...(id && Object.hasOwn(profiles.accounts, id)
            ? profiles.accounts[id].config
            : profiles.initialSettings),
    }
}

function writeJson(filePath, value) {
    fs.mkdirSync(baseDir, { recursive: true })
    const temporaryPath = filePath + '.tmp'
    try {
        fs.writeFileSync(temporaryPath, JSON.stringify(value, null, 2), { mode: 0o600 })
        fs.renameSync(temporaryPath, filePath)
    } finally {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath)
    }
}

// Evaluate before connection initialization creates its cache. A prior installation
// is never enrolled retroactively, even if no restaurant is currently connected.
function getPrinterOnboardingState() {
    if (fs.existsSync(onboardingPath)) {
        try {
            return JSON.parse(fs.readFileSync(onboardingPath, 'utf8')).state === 'pending' ? 'pending' : 'finished'
        } catch { return 'finished' }
    }
    const state = [configPath, connectionConfigPath, authSessionPath].some(file => fs.existsSync(file))
        ? 'finished' : 'pending'
    try { writeJson(onboardingPath, { state }) }
    catch { return 'finished' }
    return state
}

function accountSessionPath(restaurantId) {
    const name = createHash('sha256').update(restaurantId).digest('hex')
    return path.join(baseDir, 'auth-session-' + name + '.json')
}

function saveProfiles({ legacyId, ...profiles }) {
    if (legacyId && fs.existsSync(authSessionPath)) {
        const sessionPath = accountSessionPath(legacyId)
        if (!fs.existsSync(sessionPath)) fs.copyFileSync(authSessionPath, sessionPath)
    }
    writeJson(configPath, profiles)
    if (legacyId) {
        try { fs.unlinkSync(authSessionPath) } catch (error) {
            if (error.code !== 'ENOENT') console.error('Não foi possível remover a sessão antiga: ' + error.message)
        }
    }
}

function saveConfig(config) {
    const profiles = readProfiles()
    const id = config.RESTAURANT_ID
    if (id) {
        profiles.accounts[id] = { ...profiles.accounts[id], config, connected: true }
        if (!profiles.activeId) profiles.activeId = id
    } else {
        profiles.initialSettings = config
    }
    saveProfiles(profiles)
}

function createAuthStorage(restaurantId) {
    const sessionPath = accountSessionPath(restaurantId)
    return {
        getItem(key) {
            try {
                const file = !fs.existsSync(sessionPath) && readProfiles().legacyId === restaurantId
                    ? authSessionPath : sessionPath
                const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
                const legacyKey = stored.key === authStorageKey && key === accountAuthKey(restaurantId)
                if (stored.key !== key && !legacyKey) return null
                return stored.encrypted
                    ? safeStorage.decryptString(Buffer.from(stored.value, 'base64'))
                    : stored.value || null
            } catch {
                return null
            }
        },
        setItem(key, value) {
            const encrypted = safeStorage.isEncryptionAvailable()
            writeJson(sessionPath, {
                key,
                encrypted,
                value: encrypted ? safeStorage.encryptString(value).toString('base64') : value,
            })
        },
        removeItem() {
            for (const file of [sessionPath, ...(readProfiles().legacyId === restaurantId ? [authSessionPath] : [])]) {
                try { fs.unlinkSync(file) } catch (error) {
                    if (error.code !== 'ENOENT') throw error
                }
            }
        },
    }
}

const authStorageKey = 'sb-mjogdsnxbwhbqcoijrwt-auth-token'
const accountAuthKey = id => `${authStorageKey}-${id}`

function getSupabase(restaurantId = readConfig().RESTAURANT_ID, authOptions = null) {
    if (!authOptions && authClients.has(restaurantId)) return authClients.get(restaurantId)
    if (!connectionConfig) throw new Error('Configuração pública da impressora indisponível.')
    const client = createClient(connectionConfig.supabaseUrl, connectionConfig.supabaseAnonKey, {
        auth: {
            storage: authOptions ? createMemoryAuthStorage() : createAuthStorage(restaurantId),
            storageKey: restaurantId ? accountAuthKey(restaurantId) : authStorageKey,
            persistSession: true,
            autoRefreshToken: !authOptions,
            detectSessionInUrl: false,
            ...authOptions,
        },
        realtime: { transport: WebSocket },
    })

    if (!authOptions) authClients.set(restaurantId, client)
    return client
}

async function isAuthenticated(restaurantId = readConfig().RESTAURANT_ID) {
    if (!restaurantId || expiredAccounts.has(restaurantId)) return false
    const { data: { session } } = await getSupabase(restaurantId).auth.getSession()
    return Boolean(session)
}

function listAccounts() {
    const { accounts } = readProfiles()
    return Object.values(accounts).filter(account => account.connected).map(({ config }) => ({
        id: config.RESTAURANT_ID,
        name: config.RESTAURANT_NAME,
        email: config.LOGGED_IN_EMAIL,
        avatar: config.RESTAURANT_AVATAR_DATA || config.RESTAURANT_LOGO_URL,
        expired: expiredAccounts.has(config.RESTAURANT_ID),
    }))
}

async function loadAccountAvatar(restaurantId) {
    const account = readProfiles().accounts[restaurantId]
    if (!account?.connected || expiredAccounts.has(restaurantId)) return
    const config = account.config
    if (Date.now() - (config.RESTAURANT_AVATAR_CHECKED_AT || 0) < 24 * 60 * 60 * 1000) return

    const client = getSupabase(restaurantId)
    const { data, error } = await withTimeout(client.from('restaurants')
        .select('logo_url').eq('id', restaurantId).single(), 4000, 'Logo indisponível.')
    if (error || !data) return

    const source = data.logo_url || ''
    let avatar = config.RESTAURANT_AVATAR_SOURCE === source ? config.RESTAURANT_AVATAR_DATA || '' : ''
    if (source && !avatar && !/^https:\/\//i.test(source)) {
        const { data: image, error: downloadError } = await withTimeout(
            client.storage.from('restaurant-logos').download(source), 4000, 'Logo indisponível.')
        if (downloadError || !image || image.size > 2 * 1024 * 1024 ||
            !/^image\/(webp|png|jpeg|gif)$/i.test(image.type)) return
        avatar = 'data:' + image.type.toLowerCase() + ';base64,' + Buffer.from(await image.arrayBuffer()).toString('base64')
    }

    const profiles = readProfiles()
    const latest = profiles.accounts[restaurantId]
    if (!latest?.connected || expiredAccounts.has(restaurantId) ||
        latest.config.RESTAURANT_LOGO_URL !== config.RESTAURANT_LOGO_URL) return
    latest.config.RESTAURANT_LOGO_URL = source || (/^https:\/\//i.test(config.RESTAURANT_LOGO_URL || '') ? config.RESTAURANT_LOGO_URL : '')
    latest.config.RESTAURANT_AVATAR_SOURCE = source
    latest.config.RESTAURANT_AVATAR_DATA = avatar
    latest.config.RESTAURANT_AVATAR_CHECKED_AT = Date.now()
    saveProfiles(profiles)
}

function requireNewLogin(restaurantId) {
    expiredAccounts.add(restaurantId)
    stopWorker(restaurantId)
    if (win && !win.isDestroyed()) win.webContents.send('auth:required', restaurantId)
}

async function printerApi(action, payload = {}, restaurantId = readConfig().RESTAURANT_ID) {
    const { data: { session }, error } = await getSupabase(restaurantId).auth.getSession()
    if (error && (error.status === 0 || error.status >= 500)) throw error
    if (error || !session?.access_token) {
        requireNewLogin(restaurantId)
        throw new Error('Sessão expirada. Faça login novamente.')
    }

    const url = new URL(PRINT_API_URL)
    const body = JSON.stringify({ action, restaurant_id: restaurantId, ...payload })

    return await new Promise((resolve, reject) => {
        const request = https.request(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${session.access_token}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
        }, response => {
            let text = ''
            response.setEncoding('utf8')
            response.on('data', chunk => { text += chunk })
            response.on('end', () => {
                let data
                try {
                    data = JSON.parse(text)
                } catch {
                    reject(new Error('Resposta inválida do servidor de impressão.'))
                    return
                }

                if (response.statusCode === 401 || response.statusCode === 403) requireNewLogin(restaurantId)
                if (response.statusCode < 200 || response.statusCode >= 300) {
                    reject(new Error(data.error || `Falha no servidor (HTTP ${response.statusCode}).`))
                    return
                }
                resolve(data)
            })
        })
        request.setTimeout(15000, () => request.destroy(new Error('Tempo limite de conexão com o servidor de impressão.')))
        request.on('error', reject)
        request.end(body)
    })
}

function wakePrinter(worker) {
    if (worker) {
        worker.wakePending = true
        worker.wake?.()
    }
}

async function waitForPrinterWake(worker, timeoutMs, ignoreSignals = false) {
    if (worker.stopped) return
    if (worker.wakePending && !ignoreSignals) {
        worker.wakePending = false
        return
    }
    await new Promise(resolve => {
        const finish = () => {
            clearTimeout(timeout)
            worker.wake = null
            resolve()
        }
        const timeout = setTimeout(finish, timeoutMs)
        worker.wake = () => {
            if (worker.stopped || !ignoreSignals) finish()
        }
    })
    if (!ignoreSignals) worker.wakePending = false
}

function createMemoryAuthStorage() {
    const values = new Map()

    return {
        getItem(key) {
            return values.has(key) ? values.get(key) : null
        },
        setItem(key, value) {
            values.set(key, value)
        },
        removeItem(key) {
            values.delete(key)
        },
    }
}

async function listComPorts() {
    const ports = await SerialPort.list()

    return ports.map(port => ({
        path: port.path,
        manufacturer: port.manufacturer || '',
        friendlyName: port.friendlyName || '',
        serialNumber: port.serialNumber || '',
        type: 'bluetooth-or-serial',
    }))
}

function normalizeComPortName(value) {
    return String(value || '')
        .trim()
        .replace(/:$/, '')
        .toUpperCase()
}

function printerRouteKey(config) {
    return JSON.stringify([config.PRINTER_MODE, config.PRINTER_NAME, config.PRINTER_COM_PORT,
        config.PRINTER_IP, config.PRINTER_PORT])
}

function isLintianPrinter(...names) {
    return names.some(name => /\b(?:lintian|lt[- ]?8350)\b/i.test(String(name || '')))
}

function usesPortableEscPos(config) {
    if (isWindowsDriver(config) || normalizeReceiptPaperWidth(config.RECEIPT_PAPER_WIDTH) !== '58') return false
    if (config.PRINTER_MODE === 'usb' && isLintianPrinter(config.PRINTER_NAME)) return true
    return printerAvailabilityCache.get(printerRouteKey(config))?.portableEscPos === true
}


function runPrinterDiscoveryCommand(script) {
    return new Promise(resolve => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
            { timeout: 10000, windowsHide: true, maxBuffer: 256 * 1024 },
            (error, stdout) => resolve(error ? [] : String(stdout || '').split(/\r?\n/).filter(Boolean))
        )
    })
}

function decodeWindowsName(encoded) {
    try { return Buffer.from(encoded, 'base64').toString('utf8').trim() } catch { return '' }
}

function listWindowsPrintersPrimary() {
    return new Promise(resolve => {
        const cmd = 'powershell -NoProfile -Command "Get-Printer | Select-Object Name,PortName,DriverName | ConvertTo-Json -Compress"'

        exec(cmd, { timeout: 10000, windowsHide: true, maxBuffer: 256 * 1024 }, (err, stdout) => {
            if (err) {
                resolve([])
                return
            }

            try {
                const raw = String(stdout || '').trim()
                if (!raw) {
                    resolve([])
                    return
                }

                const parsed = JSON.parse(raw)
                const rows = Array.isArray(parsed) ? parsed : [parsed]

                resolve(rows
                    .map(printer => ({
                        name: String(printer.Name || '').trim(),
                        portName: String(printer.PortName || '').trim(),
                        driverName: String(printer.DriverName || '').trim(),
                        type: 'windows-printer',
                    }))
                    .filter(printer => printer.name))
            } catch {
                resolve([])
            }
        })
    })
}

async function listWindowsPrinters() {
    const primary = await listWindowsPrintersPrimary()
    if (primary.length) return primary

    // Chromium queries Windows directly; locked-down Windows installations may
    // forbid PowerShell even though the printer is installed and usable.
    if (win && !win.isDestroyed?.() && typeof win.webContents?.getPrintersAsync === 'function') {
        try {
            const printers = await withTimeout(win.webContents.getPrintersAsync(), 5000,
                'Tempo limite ao consultar impressoras do Windows.')
            const native = printers.map(printer => ({
                name: String(printer.name || '').trim(),
                portName: '',
                type: 'windows-printer',
            })).filter(printer => printer.name)
            if (native.length) return native
        } catch {
            // Retain the legacy WMI fallback when the native API is unavailable.
        }
    }

    // Windows printer discovery fallback for unavailable or unsuccessful Get-Printer.
    const lines = await runPrinterDiscoveryCommand(
        "$ErrorActionPreference='SilentlyContinue'; " +
        "Get-WmiObject Win32_Printer | ForEach-Object { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_.Name)) + '|' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_.PortName)) }"
    )
    return lines.map(line => {
        const [name, portName] = line.split('|')
        const decoded = decodeWindowsName(name)
        return decoded ? { name: decoded, portName: decodeWindowsName(portName), type: 'windows-printer' } : null
    }).filter(Boolean)
}

async function listPairedBluetoothDevices() {
    // Device enumeration is informational: pairing does not imply a usable print connection.
    const lines = await runPrinterDiscoveryCommand(
        "$ErrorActionPreference='SilentlyContinue'; " +
        "Get-WmiObject Win32_PnPEntity | Where-Object { $_.PNPDeviceID -like 'BTHENUM*DEV_*' -or $_.PNPDeviceID -like 'BTHLEDEVICE*' } | " +
        "ForEach-Object { if ($_.Name) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_.Name)) } }"
    )
    return [...new Set(lines.map(decodeWindowsName).filter(Boolean))]
}

function printerNameKey(name) {
    return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

function isVirtualWindowsPrinter(name) {
    return /^(microsoft print to pdf|microsoft xps document writer|fax|onenote(?:\b.*)?|send to onenote(?:\b.*)?|adobe pdf|anydesk printer)$/i.test(String(name || '').trim())
}

function isReceiptPrinterCandidate(name) {
    // A name is only a suggestion, never proof of protocol compatibility.
    // Unknown/document printers remain selectable but must be chosen explicitly.
    return /\b(?:pos[- _]?\d+|rp[- _]?(?:printer|\d+)|mp[- _]?\d+|tm[- _][a-z0-9]+|thermal|receipt|bematech|daruma)\b|impressora t[eé]rmica/i.test(String(name || ''))
}

function buildDiscoveredPrinters(windowsPrinters, comPorts, pairedBluetooth) {
    const devices = []
    const recognized = new Set()
    const detectedPorts = [...comPorts]
    const nameMatches = (a, b) => {
        const left = printerNameKey(a)
        const right = printerNameKey(b)
        return Boolean(left && right && (left === right ||
            (left.length >= 6 && right.includes(left)) ||
            (right.length >= 6 && left.includes(right))))
    }

    for (const printer of windowsPrinters) {
        if (isVirtualWindowsPrinter(printer.name)) continue
        devices.push({
            id: 'windows:' + printer.name,
            name: printer.name,
            detail: 'Instalada no Windows — USB, Bluetooth ou rede',
            ready: true,
            autoSelect: isReceiptPrinterCandidate(printer.name),
            mode: 'usb',
            printerName: printer.name,
        })
    }

    // If Windows already has a queue for the same serial port, prefer the queue.
    const serialPorts = detectedPorts.filter(port =>
        !windowsPrinters.some(p =>
            String(p.portName || '').split(',').some(n =>
                normalizeComPortName(n) === normalizeComPortName(port.path)
            )
        )
    )
    const unmatchedPaired = pairedBluetooth.filter(name =>
        !windowsPrinters.some(p => nameMatches(name, p.name))
    )

    for (const port of serialPorts) {
        const friendly = String(port.friendlyName || port.manufacturer || '').trim()
        const match = unmatchedPaired.find(name => nameMatches(friendly, name))
        // Generic COM ports are not necessarily printers (for example COM1).
        // Keep them available in advanced settings, not the one-click list.
        if (!match && !/bluetooth|printer|impressora|thermal|receipt|pos/i.test(friendly)) continue
        if (match) recognized.add(match)
        devices.push({
            id: 'serial:' + port.path,
            name: match || (friendly && !/^standard serial over bluetooth link/i.test(friendly)
                ? friendly : 'Dispositivo serial ' + port.path),
            detail: port.path + (match ? ' — conexão Bluetooth disponível' : ' — testar para confirmar'),
            ready: true,
            autoSelect: isReceiptPrinterCandidate(match || friendly),
            mode: 'bluetooth',
            comPort: port.path,
        })
    }

    // A single explicitly identified Bluetooth serial port can be offered as a
    // probable match. The test print, not pairing, confirms the actual route.
    const candidates = unmatchedPaired.filter(name => !recognized.has(name))
    const genericBluetoothPorts = devices.filter(d => d.mode === 'bluetooth' &&
        /bluetooth/i.test(String(serialPorts.find(p => p.path === d.comPort)?.friendlyName || '')))
    if (candidates.length === 1 && genericBluetoothPorts.length === 1) {
        genericBluetoothPorts[0].name = candidates[0]
        genericBluetoothPorts[0].detail += ' (conexão provável)'
        recognized.add(candidates[0])
    }

    for (const name of unmatchedPaired) {
        if (recognized.has(name)) continue
        devices.push({
            id: 'paired:' + name,
            name,
            detail: 'Bluetooth encontrado — ainda sem conexão de impressão',
            ready: false,
            mode: null,
        })
    }
    return devices
}

function putSavedSelectionFirst(items, savedValue, valueKey, missingItemFactory) {
    const saved = String(savedValue || '').trim()

    if (!saved) {
        return items
    }

    const existingIndex = items.findIndex(
        item => String(item?.[valueKey] || '').trim() === saved
    )

    if (existingIndex === 0) {
        return items
    }

    if (existingIndex > 0) {
        const reordered = [...items]
        const [selected] = reordered.splice(existingIndex, 1)
        reordered.unshift(selected)
        return reordered
    }

    return [missingItemFactory(saved), ...items]
}

async function detectPrinters() {
    printerAvailabilityCache.clear()
    const config = readConfig()
    const [detectedWindowsPrinters, serialPorts, pairedBluetooth] = await Promise.all([
        listWindowsPrinters(),
        listComPorts().catch(() => []),
        listPairedBluetoothDevices(),
    ])
    const detectedComPorts = serialPorts.map(port => {
        const portName = normalizeComPortName(port.path)
        const matchingPrinter = detectedWindowsPrinters.find(
            printer => String(printer.portName || '').split(',').some(name =>
                normalizeComPortName(name) === portName
            )
        )
        return matchingPrinter ? { ...port, friendlyName: matchingPrinter.name } : port
    })
    const devices = buildDiscoveredPrinters(detectedWindowsPrinters, detectedComPorts, pairedBluetooth)

    const comPorts = putSavedSelectionFirst(
        detectedComPorts, config.PRINTER_COM_PORT, 'path',
        savedPath => ({
            path: savedPath, manufacturer: '',
            friendlyName: 'Salva anteriormente (não detectada agora)',
            serialNumber: '', type: 'bluetooth-or-serial',
        })
    )
    const windowsPrinters = putSavedSelectionFirst(
        detectedWindowsPrinters, config.PRINTER_NAME, 'name',
        savedName => ({ name: savedName, type: 'windows-printer' })
    )
    return { devices, comPorts, windowsPrinters }
}

function printerSetupError(message) {
    const error = createOperationError(message)
    error.printerUnavailable = true
    return error
}

function validatePrinterConfiguration(config) {
    if (isWindowsDriver(config)) {
        if (config.PRINTER_MODE !== 'usb') {
            throw printerSetupError('Para usar o Driver do Windows, selecione uma impressora instalada no Windows em Sua impressora.')
        }
        windowsPaperSettings(config)
    }
    const mode = String(config.PRINTER_MODE || '').toLowerCase()
    if (mode === 'usb') {
        if (!String(config.PRINTER_NAME || '').trim()) {
            throw printerSetupError('Selecione sua impressora em Sua impressora. Se ela não aparecer, clique em Procurar novamente.')
        }
    } else if (mode === 'bluetooth') {
        if (!String(config.PRINTER_COM_PORT || '').trim()) {
            throw printerSetupError('Selecione sua impressora Bluetooth. Confira o pareamento no Windows e clique em Procurar novamente.')
        }
    } else if (mode === 'ethernet') {
        const port = Number(config.PRINTER_PORT)
        if (!String(config.PRINTER_IP || '').trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
            throw printerSetupError('Confira o IP e a porta da impressora nas configurações avançadas.')
        }
    } else {
        throw printerSetupError('Selecione o tipo de conexão da impressora nas configurações avançadas.')
    }
}

async function checkPrinterAvailability(config) {
    validatePrinterConfiguration(config)
    const key = printerRouteKey(config)
    if (Date.now() - (printerAvailabilityCache.get(key)?.checkedAt ?? 0) < 15000) return
    let portableEscPos = false
    if (config.PRINTER_MODE === 'usb') {
        const printers = await listWindowsPrinters()
        const selected = printers.find(printer => printer.name === config.PRINTER_NAME)
        // Enumeration may be unavailable on older Windows installations. Keep
        // their saved route usable and let the existing transport report errors.
        if (printers.length && !selected) {
            throw printerSetupError('A impressora salva não foi encontrada no Windows. Confira a conexão e clique em Procurar novamente.')
        }
        portableEscPos = isLintianPrinter(selected?.driverName)
    } else if (config.PRINTER_MODE === 'bluetooth') {
        const ports = await listComPorts().catch(() => null)
        const selected = ports?.find(port => normalizeComPortName(port.path) === normalizeComPortName(config.PRINTER_COM_PORT))
        if (ports && !selected) {
            throw printerSetupError('A conexão Bluetooth salva está indisponível. Confira o pareamento no Windows e clique em Procurar novamente.')
        }
        portableEscPos = isLintianPrinter(selected?.friendlyName, selected?.manufacturer)
    }
    // Do not start a Windows discovery process for every receipt in a backlog.
    printerAvailabilityCache.set(key, { checkedAt: Date.now(), portableEscPos })
}

function normalizePrinterText(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/ç/g, 'c')
        .replace(/Ç/g, 'C')
        .replace(/[“”]/g, '"')
        .replace(/[‘’]/g, "'")
        .replace(/[–—]/g, '-')
        .replace(/º/g, 'o')
        .replace(/ª/g, 'a')
}

function encodePrinterData(value) {
    if (Buffer.isBuffer(value)) return value
    return iconv.encode(normalizePrinterText(value), 'cp850')
}

function getReceiptLogoSetting(config, via, suffix, fallback) {
    const primaryKey = `RECEIPT_${suffix}`
    const viaKey = `RECEIPT_2_${suffix}`

    if (via === 2 && Object.prototype.hasOwnProperty.call(config, viaKey)) {
        return config[viaKey]
    }

    if (Object.prototype.hasOwnProperty.call(config, primaryKey)) {
        return config[primaryKey]
    }

    return fallback
}

function normalizeReceiptLogoPosition(value) {
    return String(value || '').toLowerCase() === 'bottom' ? 'bottom' : 'top'
}

function normalizeReceiptLogoSize(value) {
    const normalized = String(value || '').trim().toLowerCase()
    return Object.prototype.hasOwnProperty.call(RECEIPT_LOGO_SIZES, normalized)
        ? normalized
        : 'large'
}

function loadMonochromeReceiptLogo(imagePath, logoSize = 'large') {
    const normalizedPath = String(imagePath || '').trim()
    if (!normalizedPath || !fs.existsSync(normalizedPath)) return null

    const normalizedSize = normalizeReceiptLogoSize(logoSize)
    const target = RECEIPT_LOGO_SIZES[normalizedSize]
    const stats = fs.statSync(normalizedPath)
    const cacheId = `${normalizedPath}:${normalizedSize}`
    const cacheKey = `${normalizedPath}:${stats.mtimeMs}:${stats.size}:${normalizedSize}`
    const cached = receiptLogoCache.get(cacheId)
    if (cached?.cacheKey === cacheKey) return cached

    const source = nativeImage.createFromPath(normalizedPath)
    if (source.isEmpty()) return null

    const sourceSize = source.getSize()
    if (sourceSize.width < 1 || sourceSize.height < 1) return null

    const scale = Math.min(
        1,
        target.width / sourceSize.width,
        target.height / sourceSize.height
    )
    const width = Math.max(1, Math.round(sourceSize.width * scale))
    const height = Math.max(1, Math.round(sourceSize.height * scale))
    const resized = source.resize({ width, height, quality: 'best' })
    const bitmap = Buffer.from(resized.toBitmap())

    for (let index = 0; index < bitmap.length; index += 4) {
        const alpha = bitmap[index + 3] / 255
        const blue = bitmap[index] * alpha + 255 * (1 - alpha)
        const green = bitmap[index + 1] * alpha + 255 * (1 - alpha)
        const red = bitmap[index + 2] * alpha + 255 * (1 - alpha)
        const luminance = (red * 0.299) + (green * 0.587) + (blue * 0.114)
        const value = luminance < RECEIPT_LOGO_THRESHOLD ? 0 : 255

        bitmap[index] = value
        bitmap[index + 1] = value
        bitmap[index + 2] = value
        bitmap[index + 3] = 255
    }

    const monochromeImage = nativeImage.createFromBitmap(bitmap, { width, height })
    const processed = {
        cacheKey,
        width,
        height,
        bitmap,
        previewDataUrl: monochromeImage.toDataURL(),
    }

    receiptLogoCache.set(cacheId, processed)
    return processed
}

function createReceiptLogoRasterBuffer(imagePath, logoSize = 'large', portableColumns = 0) {
    const processed = loadMonochromeReceiptLogo(imagePath, logoSize)
    if (!processed) return null
    if (portableColumns) return createPortableLogoBuffer(processed, portableColumns * 12)

    const rowBytes = Math.ceil(processed.width / 8)
    const raster = Buffer.alloc(rowBytes * processed.height)

    for (let y = 0; y < processed.height; y += 1) {
        for (let x = 0; x < processed.width; x += 1) {
            const pixelOffset = (y * processed.width + x) * 4
            if (processed.bitmap[pixelOffset] >= 128) continue

            const byteOffset = y * rowBytes + Math.floor(x / 8)
            raster[byteOffset] |= 0x80 >> (x % 8)
        }
    }

    const header = Buffer.from([
        0x1d, 0x76, 0x30, 0x00,
        rowBytes & 0xff,
        (rowBytes >> 8) & 0xff,
        processed.height & 0xff,
        (processed.height >> 8) & 0xff,
    ])

    return Buffer.concat([
        encodePrinterData(ESC.alignCenter),
        header,
        raster,
        Buffer.from('\n'),
        encodePrinterData(ESC.alignLeft),
    ])
}

function createPortableLogoBuffer({ width, height, bitmap }, printableDots) {
    // ESC * prints 24-dot bands. Blank columns center the image without ESC a.
    const left = Math.floor((printableDots - width) / 2)
    const columns = left + width
    const header = Buffer.from([0x1b, 0x2a, 33, columns & 0xff, columns >> 8])
    const newline = Buffer.from([0x0a])
    const bands = [Buffer.from([0x1b, 0x33, 24])]
    for (let top = 0; top < height; top += 24) {
        const band = Buffer.alloc(columns * 3)
        for (let y = 0; y < Math.min(24, height - top); y += 1) {
            for (let x = 0; x < width; x += 1) {
                if (bitmap[((top + y) * width + x) * 4] < 128) {
                    band[(left + x) * 3 + (y >> 3)] |= 0x80 >> (y % 8)
                }
            }
        }
        bands.push(header, band, newline)
    }
    bands.push(Buffer.from([0x1b, 0x32]))
    return Buffer.concat(bands)
}

function createReceiptLogoBuffer(config, via, portableColumns) {
    const enabled = getReceiptLogoSetting(config, via, 'SHOW_LOGO', false) === true
    if (!enabled) return null

    const imagePath = String(getReceiptLogoSetting(config, via, 'LOGO_PATH', '') || '').trim()
    if (!imagePath) return null

    const logoSize = normalizeReceiptLogoSize(
        getReceiptLogoSetting(config, via, 'LOGO_SIZE', 'large')
    )

    return createReceiptLogoRasterBuffer(imagePath, logoSize, portableColumns)
}

function getReceiptLogoPreviewPayload(imagePath) {
    const processed = loadMonochromeReceiptLogo(imagePath)
    return {
        exists: Boolean(processed),
        fileName: path.basename(String(imagePath || '')),
        previewDataUrl: processed?.previewDataUrl || null,
    }
}

function printRaw(output, config) {
    validatePrinterConfiguration(config)
    const bytes = encodePrinterData(output)
    const mode = String(config.PRINTER_MODE || 'ethernet').toLowerCase()

    if (mode === 'usb') {
        return printUsb(bytes, config)
    }

    if (mode === 'bluetooth') {
        return printBluetooth(bytes, config)
    }

    return printEthernet(bytes, config)
}

function getPrintCopies(config) {
    return config.PRINT_TWO_COPIES === true ? 2 : 1
}

const PRINTER_ROUTE_FIELDS = [
    'PRINTER_MODE', 'PRINTER_NAME', 'PRINTER_COM_PORT', 'PRINTER_BAUD_RATE',
    'PRINTER_RENDER_MODE', 'PRINTER_IP', 'PRINTER_PORT',
    'WINDOWS_PAPER_WIDTH_MM', 'WINDOWS_PAPER_HEIGHT_MM', 'WINDOWS_MARGIN_MM',
]

function viaPrinter(config, via) {
    if (via === 2 && Object.hasOwn(config, 'RECEIPT_2_PAPER_WIDTH')) {
        config = { ...config, RECEIPT_PAPER_WIDTH: normalizeReceiptPaperWidth(config.RECEIPT_2_PAPER_WIDTH) }
    }
    if (config[`PRINTER_VIA_${via}`] === 'secondary' && config.PRINTER_SECONDARY) {
        const route = Object.fromEntries(PRINTER_ROUTE_FIELDS.map(key => [key, config.PRINTER_SECONDARY[key]]))
        return { ...config, ...route }
    }
    return config
}

function separatePrinters(config) {
    return getPrintCopies(config) === 2 &&
        printerRouteKey(viaPrinter(config, 1)) !== printerRouteKey(viaPrinter(config, 2))
}

async function checkConfiguredPrinters(config) {
    if (!separatePrinters(config)) return checkPrinterAvailability(viaPrinter(config, 1))
    const results = await Promise.allSettled([1, 2].map(via => checkPrinterAvailability(viaPrinter(config, via))))
    if (results.every(result => result.status === 'rejected')) throw results[0].reason
}

function copyProgressPath(config, jobId) {
    return path.join(baseDir, 'copy-progress-' + createHash('sha256')
        .update(JSON.stringify([config.RESTAURANT_ID, jobId])).digest('hex') + '.json')
}

function copyRouteSignature(config) {
    return JSON.stringify(Array.from({ length: getPrintCopies(config) }, (_, index) => {
        const route = viaPrinter(config, index + 1)
        return PRINTER_ROUTE_FIELDS.map(key => route[key])
    }))
}

async function sendIndependentCopies(receipts, config, jobId) {
    const file = jobId ? copyProgressPath(config, jobId) : null
    const signature = copyRouteSignature(config)
    let progress = { signature, states: ['pending', 'pending'] }
    if (file && fs.existsSync(file)) {
        try { progress = JSON.parse(fs.readFileSync(file, 'utf8')) }
        catch { throw createOperationError('Não foi possível confirmar as vias já enviadas. Confira o papel antes de reimprimir.', false) }
        if (progress.signature !== signature || !Array.isArray(progress.states) || progress.states.length !== 2 ||
            !progress.states.every(state => ['pending', 'sending', 'sent', 'uncertain'].includes(state))) {
            throw createOperationError('A configuração das vias mudou durante a impressão. Confira o papel antes de reimprimir.', false)
        }
    }
    const persist = () => {
        if (file) writeJson(file, progress)
    }
    const failures = []
    for (let index = 0; index < 2; index++) {
        const via = index + 1
        const route = viaPrinter(config, via)
        const destination = route.PRINTER_MODE === 'usb' ? route.PRINTER_NAME :
            route.PRINTER_MODE === 'bluetooth' ? route.PRINTER_COM_PORT : route.PRINTER_IP
        const label = `Via ${via} (${destination || 'impressora não configurada'})`
        if (progress.states[index] === 'sent') continue
        if (progress.states[index] !== 'pending') {
            failures.push(label + ': envio incerto. Confira o papel antes de reimprimir.')
            continue
        }
        try {
            await checkPrinterAvailability(route)
        } catch (error) {
            failures.push(label + ': ' + error.message)
            continue
        }
        // Persist before output: a crash or lost acknowledgement must never
        // cause an automatic duplicate of a possibly submitted copy.
        progress.states[index] = 'sending'
        try { persist() }
        catch { throw createOperationError('Não foi possível salvar o progresso da impressão.', false) }
        try {
            const receipt = receipts[Math.min(index, receipts.length - 1)]
            if (isWindowsDriver(route)) await printWindowsReceipt(receipt, route)
            else await printRaw(receipt, route)
            progress.states[index] = 'sent'
        } catch (error) {
            progress.states[index] = error?.printRetryable === true ? 'pending' : 'uncertain'
            failures.push(label + ': ' + String(error.message || error))
        }
        try { persist() }
        catch { throw createOperationError('Não foi possível confirmar o progresso. Confira o papel antes de reimprimir.', false) }
    }
    if (failures.length) {
        const sent = progress.states.map((state, index) => state === 'sent' ? 'Via ' + (index + 1) : null).filter(Boolean)
        const error = createOperationError((sent.length ? sent.join(', ') + ' enviada(s). ' : '') + failures.join(' | '),
            progress.states.includes('pending'))
        error.copyStates = progress.states
        throw error
    }
    return progress.states
}

function clearCopyProgress(config, jobId) {
    try { fs.unlinkSync(copyProgressPath(config, jobId)) } catch {}
}

async function printConfiguredCopies(receipts, config, jobId) {
    activePrintOperations += 1
    const previousOutput = printOutput
    let releaseOutput
    printOutput = new Promise(resolve => { releaseOutput = resolve })
    try {
        await previousOutput
        return await sendConfiguredCopies(receipts, config, jobId)
    } finally {
        releaseOutput()
        activePrintOperations -= 1
        installUpdateIfIdle()
    }
}

async function sendConfiguredCopies(receipts, config, jobId) {
    const copies = getPrintCopies(config)
    const receiptList = Array.isArray(receipts) ? receipts : [receipts]
    if (separatePrinters(config) || (jobId && fs.existsSync(copyProgressPath(config, jobId)))) {
        return sendIndependentCopies(receiptList, config, jobId)
    }

    const states = Array(copies).fill('pending')
    for (let copy = 1; copy <= copies; copy += 1) {
        const receipt = receiptList[Math.min(copy - 1, receiptList.length - 1)]

        const route = viaPrinter(config, copy)
        try {
            if (isWindowsDriver(route)) {
                await printWindowsReceipt(receipt, route)
            } else {
                await printRaw(receipt, route)
            }
            states[copy - 1] = 'sent'
        } catch (error) {
            if (error && typeof error === 'object') {
                states[copy - 1] = error.printRetryable === true ? 'pending' : 'uncertain'
                error.copyStates = states
                if (copy > 1) error.printRetryable = false
            }
            throw error
        }

        if (copy < copies) {
            await sleep(300)
        }
    }
    return states
}
function isWindowsDriver(config) {
    return config.PRINTER_RENDER_MODE === 'windows'
}

function windowsPaperSettings(config) {
    const width = Number(config.WINDOWS_PAPER_WIDTH_MM ?? config.RECEIPT_PAPER_WIDTH ?? 58)
    const height = Number(config.WINDOWS_PAPER_HEIGHT_MM ?? 150)
    const margin = Number(config.WINDOWS_MARGIN_MM ?? 2)
    if (!Number.isFinite(width) || width < 20 || width > 216 ||
        !Number.isFinite(height) || height < 20 || height > 2000 ||
        !Number.isFinite(margin) || margin < 0 || margin > 10 ||
        width - 2 * margin < 10 || height - 2 * margin < 10) {
        throw printerSetupError('Confira o tamanho do papel: largura de 20 a 216 mm, altura de 20 a 2000 mm e margens de 0 a 10 mm, deixando ao menos 10 mm para impressão.')
    }
    return { width, height, margin }
}

function windowsPaperColumns(config) {
    const { width, margin } = windowsPaperSettings(config)
    return Math.max(5, Math.floor((width - 2 * margin) / 1.7))
}

function renderWindowsReceipt(text, config, via = 1) {
    const { width, height, margin } = windowsPaperSettings(config)
    const escape = value => String(value).replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[char]))
    // Render the same Unicode receipt and formatting used by ESC/POS, before encoding.
    const tokens = [...new Set(Object.values(ESC))].sort((a, b) => b.length - a.length)
    const pattern = tokens.map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    const parts = String(text).split(new RegExp('(' + pattern + '|\\n)', 'g'))
    const lines = []
    let spans = []
    let bold = false
    let size = 'normal'
    let centered = false
    let lineSize = 'normal'
    let lineCentered = false
    for (const part of parts) {
        if (!part) continue
        if (part === '\n') {
            lines.push(`<div class="line ${lineSize}${lineCentered ? ' center' : ''}">${spans.join('') || '<br>'}</div>`)
            spans = []
            lineSize = 'normal'
        } else if (tokens.includes(part)) {
            if (part === ESC.boldOn) bold = true
            if (part === ESC.boldOff) bold = false
            if (part === ESC.alignCenter) centered = true
            if (part === ESC.alignLeft) centered = false
            if (part === ESC.normalSize) size = 'normal'
            if (part === ESC.doubleHeight) size = 'large'
            if (part === ESC.doubleSize) size = 'extra'
        } else {
            const clean = part.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
            if (!clean) continue
            if (!spans.length) lineCentered = centered
            if (size === 'extra' || (size === 'large' && lineSize !== 'extra')) lineSize = size
            spans.push(`<span class="${size}${bold ? ' bold' : ''}">${escape(clean)}</span>`)
        }
    }
    if (spans.length) lines.push(`<div class="line ${lineSize}${lineCentered ? ' center' : ''}">${spans.join('')}</div>`)

    let logo = ''
    if (getReceiptLogoSetting(config, via, 'SHOW_LOGO', false) === true) {
        const processed = loadMonochromeReceiptLogo(
            getReceiptLogoSetting(config, via, 'LOGO_PATH', ''),
            getReceiptLogoSetting(config, via, 'LOGO_SIZE', 'large')
        )
        if (processed) logo = `<img alt="" src="${escape(processed.previewDataUrl)}" style="width:${processed.width / 8}mm;max-height:${height - 2 * margin}mm">`
    }
    const bottom = getReceiptLogoSetting(config, via, 'LOGO_POSITION', 'top') === 'bottom'
    return { html: `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
        <title>iMenu — Comanda</title><style>
        @page { size: ${width}mm ${height}mm; margin: ${margin}mm; }
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; color: #000; background: #fff; }
        main { width: ${width - 2 * margin}mm; font: 8pt/1.3 'Courier New', monospace; }
        .line { white-space: pre-wrap; overflow-wrap: anywhere; orphans: 1; widows: 1; }
        .line.large, .line.extra { line-height: 2.6; }
        span.large { display: inline-block; transform: scaleY(2); }
        span.extra { font-size: 2em; line-height: 1.3; }
        .center { text-align: center; }
        .bold { font-weight: bold; }
        img { display: block; max-width: 100%; height: auto; object-fit: contain; margin: 2mm auto; break-inside: avoid; }
        </style></head><body><main>${bottom ? '' : logo}${lines.join('')}${bottom ? logo : ''}</main></body></html>` }
}

async function printWindowsReceipt(receipt, config) {
    validatePrinterConfiguration(config)
    if (!receipt || typeof receipt.html !== 'string') {
        throw createOperationError('Comanda inválida para o Driver do Windows.', false)
    }
    const { width, height, margin } = windowsPaperSettings(config)
    let printWindow = null
    let submitted = false
    try {
        printWindow = new BrowserWindow({
            show: false,
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false },
        })
        await withTimeout(printWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(receipt.html)),
            PRINT_OPERATION_TIMEOUT_MS, 'Não foi possível preparar a comanda para impressão.')
        const printers = await withTimeout(printWindow.webContents.getPrintersAsync(),
            5000, 'Não foi possível consultar as impressoras do Windows.')
        if (!printers.some(printer => printer.name === config.PRINTER_NAME)) {
            throw printerSetupError('A impressora selecionada não foi encontrada no Windows. Confira a conexão e clique em Procurar novamente.')
        }
        await withTimeout(printWindow.webContents.executeJavaScript(`Promise.all([
            document.fonts.ready,
            ...Array.from(document.images, image => image.decode())
        ]).then(() => true)`), 5000, 'Não foi possível preparar o texto e o logo da comanda.')
        await withTimeout(new Promise((resolve, reject) => {
            printWindow.once('closed', () => reject(new Error('Janela de impressão encerrada.')))
            printWindow.webContents.once('render-process-gone', () => reject(new Error('O processo de impressão foi encerrado.')))
            // From this point output may have reached the spooler: never retry automatically.
            submitted = true
            printWindow.webContents.print({
                silent: true,
                deviceName: config.PRINTER_NAME,
                printBackground: true,
                color: false,
                copies: 1,
                duplexMode: 'simplex',
                pageSize: { width: Math.round(width * 1000), height: Math.round(height * 1000) },
                margins: { marginType: 'custom', top: margin * 96 / 25.4, bottom: margin * 96 / 25.4,
                    left: margin * 96 / 25.4, right: margin * 96 / 25.4 },
            }, (success, reason) => success ? resolve() : reject(new Error(reason || 'O Windows não confirmou o envio.')))
        }), PRINT_OPERATION_TIMEOUT_MS, 'O Windows não confirmou o envio a tempo.')
    } catch (error) {
        error.printRetryable = !submitted
        if (submitted) error.message += ' Confira o papel e a fila do Windows antes de reimprimir manualmente.'
        throw error
    } finally {
        if (printWindow && !printWindow.isDestroyed()) printWindow.destroy()
    }
}

function printUsb(bytes, config) {
    return new Promise((resolve, reject) => {
        if (!config.PRINTER_NAME) {
            reject(new Error('Missing PRINTER_NAME'))
            return
        }

        const filePath = path.join(os.tmpdir(), `imenu_raw_print_${Date.now()}.bin`)
        fs.writeFileSync(filePath, bytes)

        const printerName = String(config.PRINTER_NAME).replaceAll("'", "''")
        const safeFilePath = filePath.replaceAll("'", "''")

        const ps = `
$printerName = '${printerName}'
$filePath = '${safeFilePath}'

Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;

public class RawPrinterHelper
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public class DOCINFOA
    {
        [MarshalAs(UnmanagedType.LPStr)]
        public string pDocName;
        [MarshalAs(UnmanagedType.LPStr)]
        public string pOutputFile;
        [MarshalAs(UnmanagedType.LPStr)]
        public string pDataType;
    }

    [DllImport("winspool.Drv", EntryPoint="OpenPrinterW", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true, CallingConvention=CallingConvention.StdCall)]
    public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);

    [DllImport("winspool.Drv", EntryPoint="ClosePrinter", SetLastError=true, ExactSpelling=true, CallingConvention=CallingConvention.StdCall)]
    public static extern bool ClosePrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true, CharSet=CharSet.Ansi, ExactSpelling=true, CallingConvention=CallingConvention.StdCall)]
    public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);

    [DllImport("winspool.Drv", EntryPoint="EndDocPrinter", SetLastError=true, ExactSpelling=true, CallingConvention=CallingConvention.StdCall)]
    public static extern bool EndDocPrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint="StartPagePrinter", SetLastError=true, ExactSpelling=true, CallingConvention=CallingConvention.StdCall)]
    public static extern bool StartPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint="EndPagePrinter", SetLastError=true, ExactSpelling=true, CallingConvention=CallingConvention.StdCall)]
    public static extern bool EndPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint="WritePrinter", SetLastError=true, ExactSpelling=true, CallingConvention=CallingConvention.StdCall)]
    public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);

    public static bool SendBytesToPrinter(string szPrinterName, byte[] bytes, out bool writeStarted)
    {
        writeStarted = false;
        IntPtr hPrinter;
        DOCINFOA di = new DOCINFOA();
        di.pDocName = "iMenu Pedido";
        di.pDataType = "RAW";

        if (!OpenPrinter(szPrinterName, out hPrinter, IntPtr.Zero))
            return false;

        bool success = false;

        if (StartDocPrinter(hPrinter, 1, di))
        {
            if (StartPagePrinter(hPrinter))
            {
                IntPtr pUnmanagedBytes = Marshal.AllocCoTaskMem(bytes.Length);
                Marshal.Copy(bytes, 0, pUnmanagedBytes, bytes.Length);

                int dwWritten;
                writeStarted = true;
                success = WritePrinter(hPrinter, pUnmanagedBytes, bytes.Length, out dwWritten) && dwWritten == bytes.Length;

                Marshal.FreeCoTaskMem(pUnmanagedBytes);
                success = EndPagePrinter(hPrinter) && success;
            }

            success = EndDocPrinter(hPrinter) && success;
        }

        ClosePrinter(hPrinter);
        return success;
    }
}
"@

[byte[]]$bytes = [System.IO.File]::ReadAllBytes($filePath)
$writeStarted = $false
$ok = [RawPrinterHelper]::SendBytesToPrinter($printerName, $bytes, [ref]$writeStarted)

if (-not $ok) {
  if ($writeStarted) {
    throw "IMENU_PRINT_UNCERTAIN: O Windows não confirmou o envio completo para $printerName. Confira o papel antes de reimprimir."
  }
  throw "IMENU_PRINT_NOT_SENT: Não foi possível abrir a fila de $printerName. Confira a impressora nas configurações do Windows."
}
`

        const psPath = path.join(os.tmpdir(), `imenu_raw_print_${Date.now()}.ps1`)
        // Windows PowerShell reads a script without a BOM using the system code page.
        fs.writeFileSync(psPath, '\uFEFF' + ps, 'utf8')

        const startedAt = Date.now()
        exec(
            `powershell -NoProfile -ExecutionPolicy Bypass -File "${psPath}"`,
            { timeout: PRINT_OPERATION_TIMEOUT_MS },
            (err, _stdout, stderr) => {
                const elapsedMs = Math.max(0, Date.now() - startedAt)
                try {
                    fs.unlinkSync(filePath)
                } catch {}

                try {
                    fs.unlinkSync(psPath)
                } catch {}

                if (err) {
                    // A failed/terminated helper may already have written data.
                    // Only an explicit pre-write failure is safe to retry.
                    err.printRetryable = !err.killed && /IMENU_PRINT_NOT_SENT:/.test(String(stderr || err.message))
                    // Even silent or terminated helpers need a useful, bounded diagnostic.
                    const timedOut = err.killed === true && elapsedMs >= PRINT_OPERATION_TIMEOUT_MS &&
                        err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                    const header = `PowerShell: v=${app.getVersion()} code=${err.code ?? '-'} signal=${err.signal ?? '-'} killed=${err.killed === true} timeout=${timedOut} elapsed=${elapsedMs}ms`
                    const clean = value => String(value || '').replaceAll(psPath, '[script]').replaceAll(filePath, '[receipt]').replace(/\s+/g, ' ').trim()
                    const out = clean(_stdout)
                    const errorOut = clean(stderr)
                    const fallback = /^Command failed:/i.test(err.message || '') ? '' : clean(err.message)
                    const details = [['stderr', errorOut], ['stdout', out]]
                    if (!errorOut && !out && fallback) details.push(['error', fallback])
                    const budget = Math.max(0, 400 - header.length - details.reduce((n, [label]) => n + label.length + 3, 0))
                    const nonempty = details.filter(([, value]) => value)
                    const limit = Math.floor((budget - (details.length - nonempty.length) * 1) / Math.max(1, nonempty.length))
                    err.message = (header + details.map(([label, value]) => '; ' + label + '=' + (value.slice(0, Math.max(0, limit)) || '-')).join('')).slice(0, 400)
                    reject(err)
                } else {
                    resolve()
                }
            }
        )
    })
}

function printEthernet(bytes, config) {
    return new Promise((resolve, reject) => {
        if (!config.PRINTER_IP) {
            reject(createOperationError('Missing PRINTER_IP'))
            return
        }

        if (!config.PRINTER_PORT) {
            reject(createOperationError('Missing PRINTER_PORT'))
            return
        }

        const socket = new net.Socket()
        let settled = false
        let writeStarted = false

        const finishError = (error, retryable = !writeStarted) => {
            if (settled) return
            settled = true
            socket.destroy()

            if (error && typeof error === 'object') {
                error.printRetryable = retryable
            }

            reject(error)
        }

        const finishSuccess = () => {
            if (settled) return
            settled = true
            socket.end()
            resolve()
        }

        socket.setTimeout(
            Math.max(Number(config.CONNECT_TIMEOUT_MS || 5000), PRINT_OPERATION_TIMEOUT_MS)
        )

        socket.on('error', error => {
            finishError(error)
        })

        socket.on('timeout', () => {
            finishError(
                createOperationError(
                    'Tempo limite ao comunicar com a impressora.',
                    !writeStarted
                ),
                !writeStarted
            )
        })

        socket.connect(Number(config.PRINTER_PORT), config.PRINTER_IP, () => {
            if (settled) return

            writeStarted = true
            socket.write(bytes, error => {
                if (settled) return

                if (error) {
                    finishError(error, false)
                    return
                }

                finishSuccess()
            })
        })
    })
}

function printBluetooth(bytes, config) {
    return new Promise((resolve, reject) => {
        if (!config.PRINTER_COM_PORT) {
            reject(createOperationError('Missing PRINTER_COM_PORT'))
            return
        }

        const port = new SerialPort({
            path: config.PRINTER_COM_PORT,
            baudRate: Number(config.PRINTER_BAUD_RATE || 9600),
            autoOpen: false,
        })
        let settled = false
        let writeStarted = false

        const closePort = () => {
            if (port.isOpen) {
                port.close(() => {})
            }
        }

        const finishError = (error, retryable = !writeStarted) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            closePort()

            if (error && typeof error === 'object') {
                error.printRetryable = retryable
            }

            reject(error)
        }

        const finishSuccess = () => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            resolve()
            closePort()
        }

        const timeout = setTimeout(() => {
            finishError(
                createOperationError(
                    'Tempo limite ao comunicar com a impressora Bluetooth.',
                    !writeStarted
                ),
                !writeStarted
            )
        }, PRINT_OPERATION_TIMEOUT_MS)

        port.on('error', error => {
            finishError(error)
        })

        port.open(error => {
            if (settled) {
                closePort()
                return
            }

            if (error) {
                finishError(error, true)
                return
            }

            writeStarted = true
            port.write(bytes, error => {
                if (settled) {
                    closePort()
                    return
                }

                if (error) {
                    finishError(error, false)
                    return
                }

                port.drain(error => {
                    if (settled) {
                        closePort()
                        return
                    }

                    if (error) {
                        finishError(error, false)
                        return
                    }

                    finishSuccess()
                })
            })
        })
    })
}

async function getNextJob(restaurantId, orderId) {
    const response = await printerApi('next_job', { order_id: orderId }, restaurantId)
    return response.job
        ? { ...response.job, max_print_attempts: response.max_print_attempts }
        : null
}

async function claimJob(restaurantId, id, attempt, orderId) {
    const response = await printerApi('claim_job', { job_id: id, attempt, order_id: orderId }, restaurantId)
    return response.claimed === true
}

async function updateQueuedJobFailure(restaurantId, id, attempt, patch) {
    await printerApi('queued_failure', {
        job_id: id,
        attempt,
        status: patch.status,
        last_error: patch.last_error,
    }, restaurantId)
}

async function updateJob(restaurantId, id, patch) {
    await printerApi('update_job', {
        job_id: id,
        status: patch.status,
        last_error: patch.last_error,
    }, restaurantId)
}

async function recoverInterruptedJobs(restaurantId) {
    const response = await printerApi('recover', {}, restaurantId)
    if (response.recovered) {
        sendLog(`Fila recuperada: ${response.recovered} pedido(s) interrompido(s) liberado(s).`, restaurantId)
    }
}

function printHistoryPath(restaurantId) {
    return path.join(baseDir, 'print-history-' + createHash('sha256').update(restaurantId).digest('hex') + '.json')
}

function readCopyHistory(restaurantId) {
    try { return JSON.parse(fs.readFileSync(printHistoryPath(restaurantId), 'utf8')) || [] }
    catch { return [] }
}

function recordCopyHistory(restaurantId, orderId, operationId, states, retryable = false) {
    if (!restaurantId || !orderId || !Array.isArray(states)) return
    try {
        const history = readCopyHistory(restaurantId)
        const record = history.find(row => row.orderId === orderId) || { orderId, operations: {} }
        record.operations[operationId] = states.map(state => state === 'sent' ? 'printed' :
            state === 'pending' && retryable ? 'queued' : 'failed')
        const next = [record, ...history.filter(row => row.orderId !== orderId)].slice(0, 200)
        writeJson(printHistoryPath(restaurantId), next)
    } catch (error) {
        console.error('Não foi possível salvar o histórico das vias: ' + error.message)
    }
}

async function getRecentPrintHistory(restaurantId, limit = 50) {
    if (!restaurantId) return { history: [] }
    const result = await printerApi('history', { limit }, restaurantId)
    const copyHistory = readCopyHistory(restaurantId)
    for (const row of result.history || []) {
        const record = copyHistory.find(item => item.orderId === row.order_id)
        if (!record) continue
        const counts = {}
        for (const state of Object.values(record.operations).flat()) {
            const status = state === 'queued' && row.status === 'failed' ? 'failed' : state
            counts[status] = (counts[status] || 0) + 1
        }
        row.copy_counts = counts
    }
    return result
}

async function reprintOrder(orderId, restaurantId = readConfig().RESTAURANT_ID, manual = false) {
    if (!restaurantId) throw new Error('Faça login antes de imprimir um pedido.')
    if (!orderId) throw new Error('Pedido inválido.')
    if (updateInstallScheduled) throw new Error('Aguarde a atualização do iMenu Impressora.')
    if (manualPrints.has(restaurantId)) throw new Error('Aguarde a impressão atual terminar.')

    const config = readConfig(restaurantId)
    const print = (async () => {
        activePrinterCycles++
        try {
            await checkConfiguredPrinters(config)
            if (manual) {
                await printerWorkers.get(restaurantId)?.ready
                const job = await getNextJob(restaurantId, orderId)
                if (!job) throw new Error('Este pedido não está mais aguardando impressão manual.')
                const receipts = await prepareOrderReceipts(job, config)
                if (!await claimJob(restaurantId, job.id, 1, orderId)) {
                    throw new Error('Este pedido não está mais aguardando impressão manual.')
                }
                await sendClaimedJob(job, receipts, config, 1, MAX_PRINT_ATTEMPTS)
            } else {
                const order = await printerApi('reprint_check', { order_id: orderId }, restaurantId)
                const receipts = await buildConfiguredReceipts(null, orderId, config)
                const operation = randomUUID()
                try {
                    const states = await printConfiguredCopies(receipts, config)
                    recordCopyHistory(restaurantId, orderId, operation, states)
                } catch (error) {
                    recordCopyHistory(restaurantId, orderId, operation, error.copyStates)
                    throw error
                }
                sendLog(`Enviado novamente à impressora: #${order.display_id || String(orderId).slice(0, 8)}`, restaurantId)
            }
            return { ok: true }
        } finally {
            activePrinterCycles--
            installUpdateIfIdle()
        }
    })()
    manualPrints.set(restaurantId, print)
    try {
        return await print
    } finally {
        manualPrints.delete(restaurantId)
    }
}

function printerStart() {
    return [
        ESC.init,
        ESC.alignLeft,
        ESC.fontA,
        ESC.normalSize,
        ESC.boldOff,
        ESC.underlineOff,
        ESC.charSpacingNormal,
        ESC.densityStrong1,
        ESC.densityStrong2,
    ].join('')
}

function money(cents) {
    const numeric = Number(cents)

    if (!Number.isFinite(numeric)) {
        return 'R$ 0,00'
    }

    return `R$ ${(numeric / 100)
        .toFixed(2)
        .replace('.', ',')}`
}

function numericCents(value, fallback = 0) {
    const numeric = Number(value)
    return Number.isFinite(numeric) ? Math.round(numeric) : fallback
}

// Only move a complete, unambiguous cash-change instruction. The stored
// item observations remain untouched, including malformed or conflicting notes.
function extractReceiptCashChange(items, totalCents) {
    const amounts = new Set()
    const observations = new Map()

    if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
        return { tenderedCents: null, observations }
    }

    for (const item of items) {
        if (typeof item.observation !== 'string') continue
        const remaining = []
        let found = false
        for (const line of item.observation.split(/\r?\n/)) {
            const match = /^[ \t]*Troco[ \t]+para[ \t]*:[ \t]*(?:R\$[ \t]*)?([^\r\n]+?)[ \t]*$/i.exec(line)
            if (!match) {
                remaining.push(line)
                continue
            }
            const amount = match[1].trim()
            const hasThousands = /^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(amount)
            const isDecimal = /^\d+(?:[,.]\d{1,2})?$/.test(amount)
            if (!hasThousands && !isDecimal) return { tenderedCents: null, observations: new Map() }
            const normalized = hasThousands ? amount.replace(/\./g, '') : amount
            const cents = Math.round(Number(normalized.replace(',', '.')) * 100)
            if (!Number.isSafeInteger(cents) || cents < totalCents || cents <= 0) {
                return { tenderedCents: null, observations: new Map() }
            }
            amounts.add(cents)
            found = true
        }
        if (found) observations.set(item, remaining.join('\n').trim())
    }

    return amounts.size === 1
        ? { tenderedCents: [...amounts][0], observations }
        : { tenderedCents: null, observations: new Map() }
}

function receiptRow(
    left,
    right,
    width = RECEIPT_PAPER_COLUMNS[RECEIPT_DEFAULT_PAPER_WIDTH]
) {
    const leftText = String(left || '').trim()
    const rightText = String(right || '').trim()
    const roomForLeft = width - rightText.length - 1

    if (!rightText) {
        return `${leftText}\n`
    }

    if (roomForLeft < 8 || leftText.length > roomForLeft) {
        return `${leftText}\n${rightText.padStart(width)}\n`
    }

    return `${leftText}${' '.repeat(roomForLeft - leftText.length + 1)}${rightText}\n`
}

function isPickupOrder(order) {
    const value = String(order?.is_delivery ?? '').trim().toLowerCase()

    return value === 'retirada' ||
        value === 'pickup' ||
        value === 'balcao' ||
        value === 'balcão' ||
        value === 'false' ||
        value === '0'
}

function isTableOrder(order) {
    return String(order?.is_delivery ?? '').trim().toLowerCase() === 'mesa'
}

function paymentLabel(method) {
    const paymentMap = {
        dinheiro: 'Dinheiro',
        'pix-entrega': 'Pix na entrega',
        'trazer-maquininha': 'Maquininha',
        pix: 'Pix (pago online)',
        cartao: 'Cartao (pago online)',
    }

    return paymentMap[method] ?? method
}

function normalizeReceiptTextSize(value, fallback = 'normal', allowExtra = false) {
    const normalized = String(value || '').trim().toLowerCase()
    const allowed = allowExtra
        ? new Set(['normal', 'large', 'extra'])
        : new Set(['normal', 'large'])
    return allowed.has(normalized) ? normalized : fallback
}

function receiptTextSizeCommand(size) {
    if (size === 'extra') return ESC.doubleSize
    if (size === 'large') return ESC.doubleHeight
    return ESC.normalSize
}

function normalizeReceiptPaperWidth(value) {
    return String(value || '') === '80' ? '80' : RECEIPT_DEFAULT_PAPER_WIDTH
}

function receiptPaperColumns(value) {
    return RECEIPT_PAPER_COLUMNS[normalizeReceiptPaperWidth(value)]
}

function receiptTextWidth(size, paperColumns) {
    return size === 'extra' ? Math.floor(paperColumns / 2) : paperColumns
}

function receiptDateTimeLabel(value) {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return ''

    const datePart = date.toLocaleDateString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
    })
    const timePart = date.toLocaleTimeString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        minute: '2-digit',
    })

    return `${datePart} às ${timePart}`
}

function receiptPaymentLabel(method) {
    const paymentMap = {
        pix: 'Pix',
        cartao: 'Cartao',
        dinheiro: 'Dinheiro',
        'pix-entrega': 'Pix na entrega',
        'trazer-maquininha': 'Maquininha',
    }

    return paymentMap[method] ?? paymentLabel(method)
}

function normalizeReceiptSpacing(value) {
    const normalized = String(value || '').trim().toLowerCase()
    return ['compact', 'normal', 'spacious'].includes(normalized)
        ? normalized
        : 'normal'
}

function receiptSectionGap(spacing) {
    if (spacing === 'spacious') return '\n\n'
    if (spacing === 'normal') return '\n'
    return ''
}

function renderPortableEscPosReceipt(text, config, via, columns) {
    // The shared receipt layout emits these controls between lines. Translate
    // them to ESC ! styles and center text by column on portable firmware.
    const styleBits = {
        [ESC.normalSize]: 0,
        [ESC.doubleHeight]: 0x10,
        [ESC.doubleSize]: 0x30,
    }
    const controls = /\x1b(?:a[\x00\x01]|E[\x00\x01])|\x1d![\x00\x10\x11]/g
    let bold = 0
    let size = 0
    let centered = false
    let activeStyle = 0
    // Select PC850 after reset and omit device-specific density commands.
    const body = [Buffer.from(ESC.init + '\x1b\x74\x02\x1b\x32', 'ascii')]
    const logo = via && createReceiptLogoBuffer(config, via, columns)
    const logoAtBottom = logo && normalizeReceiptLogoPosition(
        getReceiptLogoSetting(config, via, 'LOGO_POSITION', 'top')
    ) === 'bottom'
    if (logo && !logoAtBottom) body.push(logo)

    const lines = text.slice(printerStart().length).split('\n')
    lines.pop() // The suffix after the last newline contains only style resets.
    const newline = Buffer.from([0x0a])
    for (const line of lines) {
        const value = line.replace(controls, command => {
            if (command === ESC.alignCenter || command === ESC.alignLeft) {
                centered = command === ESC.alignCenter
            } else if (command === ESC.boldOn || command === ESC.boldOff) {
                bold = command === ESC.boldOn ? 0x08 : 0
            } else {
                size = styleBits[command]
            }
            return ''
        }).replace(/[\x00-\x1f\x7f]/g, ' ').normalize('NFC')
        if (value) {
            const style = bold | size
            if (style !== activeStyle) {
                body.push(Buffer.from([0x1b, 0x21, style]))
                activeStyle = style
            }
            const encoded = iconv.encode(value, 'cp850')
            const lineColumns = size === 0x30 ? Math.floor(columns / 2) : columns
            const padding = Math.floor((lineColumns - encoded.length) / 2)
            if (centered && padding > 0) body.push(Buffer.alloc(padding, 0x20))
            body.push(encoded)
        }
        body.push(newline)
    }
    if (activeStyle) body.push(Buffer.from([0x1b, 0x21, 0]))
    if (logoAtBottom) body.push(logo)
    // Feed to the tear bar independently of cutter support.
    body.push(Buffer.from([0x1b, 0x64, 4]))
    return Buffer.concat(body)
}

async function buildReceipt(supabase, orderId, receiptConfig = readConfig(), via = 1, receiptData = null,
    portableEscPos = usesPortableEscPos(viaPrinter(receiptConfig, via))) {
    const receiptSetting = (suffix, fallback) => {
        const primaryKey = `RECEIPT_${suffix}`
        const viaKey = `RECEIPT_2_${suffix}`

        if (
            via === 2 &&
            Object.prototype.hasOwnProperty.call(receiptConfig, viaKey)
        ) {
            return receiptConfig[viaKey]
        }

        if (via === 2 && suffix === 'TITLE') {
            return 'ENTREGA'
        }

        if (Object.prototype.hasOwnProperty.call(receiptConfig, primaryKey)) {
            return receiptConfig[primaryKey]
        }

        return fallback
    }

    const rawReceiptTitle = String(
        receiptSetting('TITLE', receiptConfig.RECEIPT_NAME_1 || 'COZINHA')
    ).trim().slice(0, 24)
    const receiptTitle = rawReceiptTitle
    const footerText = String(receiptSetting('FOOTER_TEXT', '')).trim().slice(0, 120)
    const ownFooterText = via === 2 && Object.hasOwn(receiptConfig, 'RECEIPT_2_FOOTER_TEXT')
    const footerEnabled = via === 2 && ownFooterText && !Object.hasOwn(receiptConfig, 'RECEIPT_2_SHOW_FOOTER')
        ? Boolean(footerText) : receiptSetting('SHOW_FOOTER', Boolean(footerText)) !== false
    const receiptFooter = footerEnabled ? footerText : ''
    const showOrderNumber = receiptSetting('SHOW_ORDER_NUMBER', true) !== false
    const showOrderTime = receiptSetting('SHOW_ORDER_TIME', true) !== false
    const showCustomerName = receiptSetting('SHOW_CUSTOMER_NAME', true) !== false
    const showCustomerPhone = receiptSetting('SHOW_CUSTOMER_PHONE', true) !== false
    const showAddress = receiptSetting('SHOW_ADDRESS', true) !== false
    const showPayment = receiptSetting('SHOW_PAYMENT', true) !== false
    const showItemPrices = receiptSetting('SHOW_ITEM_PRICES', true) !== false
    const showSubitems = receiptSetting('SHOW_SUBITEMS', true) !== false
    const showObservations = receiptSetting('SHOW_OBSERVATIONS', true) !== false
    const showTotals = receiptSetting('SHOW_TOTALS', true) !== false
    const paperWidth = normalizeReceiptPaperWidth(
        receiptSetting('PAPER_WIDTH', RECEIPT_DEFAULT_PAPER_WIDTH)
    )
    const portableColumns = portableEscPos ? receiptPaperColumns(paperWidth) : 0
    const paperColumns = isWindowsDriver(receiptConfig)
        ? windowsPaperColumns(receiptConfig)
        // Keep padded price rows and rules short of the automatic line wrap.
        : portableColumns ? portableColumns - 1 : receiptPaperColumns(paperWidth)
    const textSize = normalizeReceiptTextSize(
        receiptSetting('TEXT_SIZE', 'normal'),
        'normal'
    )
    const orderSize = normalizeReceiptTextSize(
        receiptSetting('ORDER_SIZE', 'extra'),
        'extra',
        true
    )
    const itemSize = normalizeReceiptTextSize(
        receiptSetting('ITEM_SIZE', 'large'),
        'large'
    )
    const totalSize = normalizeReceiptTextSize(
        receiptSetting('TOTAL_SIZE', 'extra'),
        'extra',
        true
    )
    const receiptSpacing = normalizeReceiptSpacing(
        receiptSetting('SPACING', 'normal')
    )
    const sectionGap = receiptSectionGap(receiptSpacing)

    const { order, items, subitems } = receiptData || await printerApi('receipt', { order_id: orderId }, receiptConfig.RESTAURANT_ID)

    const subitemsByOrderItem = {}

    for (const subitem of subitems) {
        if (!subitemsByOrderItem[subitem.order_item_id]) {
            subitemsByOrderItem[subitem.order_item_id] = []
        }

        subitemsByOrderItem[subitem.order_item_id].push(subitem)
    }

    const tableOrder = isTableOrder(order)
    const pickup = isPickupOrder(order)
    // Keep separators and typography on ESC/POS text commands only.
    // This preserves compatibility with the same printers already supported.
    const separator = '_'.repeat(paperColumns)
    const orderDateTime = receiptDateTimeLabel(order.created_at)
    const scheduledDate = order.scheduled_for ? new Date(order.scheduled_for) : null
    const scheduledLabel = scheduledDate && !Number.isNaN(scheduledDate.getTime())
        ? scheduledDate.toLocaleString('pt-BR', {
            timeZone: 'America/Sao_Paulo',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        })
        : null
    const receiptItems = items || []
    const subtotal = numericCents(order.subtotal_cents)
    const delivery = pickup || tableOrder ? 0 : numericCents(order.delivery_cents)
    const storedDiscount = numericCents(order.coupon_discount_cents)
    const discount = storedDiscount > 0
        ? storedDiscount
        : Math.max(subtotal + delivery - numericCents(order.total_cents), 0)
    const total = numericCents(
        order.total_cents,
        subtotal + delivery - discount
    )
    const cashChange = showPayment && !tableOrder && order.payment_method === 'dinheiro'
        ? extractReceiptCashChange(receiptItems, total)
        : { tenderedCents: null, observations: new Map() }
    let text = printerStart()

    if (receiptTitle) {
        text += ESC.alignCenter
        text += ESC.boldOn + ESC.normalSize + `${receiptTitle}\n`
        text += ESC.boldOff + ESC.alignLeft
        text += sectionGap
    }

    const heading = text
    const sections = {}
    text = ''
    if (showOrderNumber) {
        text += ESC.alignCenter
        text += ESC.boldOn + receiptTextSizeCommand(orderSize)
        text += `PEDIDO #${order.display_id}\n`
        text += ESC.normalSize + ESC.boldOff
        text += ESC.alignLeft
    }

    if (scheduledLabel) {
        text += `${separator}\n`
        text += ESC.alignCenter
        text += ESC.boldOn + receiptTextSizeCommand(orderSize) + 'AGENDADO\n'
        text += ESC.normalSize
        text += ESC.boldOn + `${pickup ? 'RETIRADA' : 'ENTREGA'}: ${scheduledLabel}\n` + ESC.boldOff
        text += ESC.alignLeft
        text += `${separator}\n`
        text += sectionGap
    }

    // Scheduling and fulfillment details stay with the order, even if its number is hidden.
    sections.ORDER_NUMBER = text
    text = ''
    if (tableOrder) {
        text += 'Tipo: Mesa\n'
        text += `Mesa: ${order.table_name_snapshot || 'Mesa'}\n`
    } else if (pickup) {
        text += 'Tipo: Retirada\n'
    }

    const orderType = text
    text = ''
    if (showCustomerName && order.customer_name) {
        text += ESC.normalSize
        text += ESC.boldOn + ESC.doubleHeight
        text += `${order.customer_name}\n`
        text += ESC.normalSize + ESC.boldOff
        text += receiptTextSizeCommand(textSize)
    }

    sections.CUSTOMER_NAME = text
    sections.CUSTOMER_PHONE = showCustomerPhone && !tableOrder && order.customer_phone
        ? `${order.customer_phone}\n` : ''
    sections.ADDRESS = showAddress && !tableOrder && !pickup && order.customer_address
        ? `${order.customer_address}\n` : ''

    text = sectionGap
    text += `${separator}\n`
    text += sectionGap

    for (const item of receiptItems) {
        const quantity = Math.max(1, Number(item.quantity) || 1)
        const itemTotal = numericCents(
            item.total_cents,
            numericCents(item.price_cents) * quantity
        )

        text += ESC.boldOn + receiptTextSizeCommand(itemSize)
        text += showItemPrices
            ? receiptRow(
                `${quantity}x ${item.name}`,
                money(itemTotal),
                receiptTextWidth(itemSize, paperColumns)
            )
            : `${quantity}x ${item.name}\n`
        text += ESC.normalSize + ESC.boldOff

        const selectedSubitems = subitemsByOrderItem[item.id] || []

        if (showSubitems) {
            text += receiptTextSizeCommand(textSize)
            for (const selected of selectedSubitems) {
                const selectedQuantity = Math.max(1, Number(selected.quantity) || 1)
                const selectedPrice = numericCents(selected.price_cents)
                const selectedLabel = `   ${selectedQuantity}x ${selected.name}`

                text += showItemPrices && selectedPrice > 0
                    ? receiptRow(
                        selectedLabel,
                        `+${money(selectedPrice * selectedQuantity)}`,
                        receiptTextWidth(textSize, paperColumns)
                    )
                    : `${selectedLabel}\n`
            }
            text += ESC.normalSize
        }

        const observation = cashChange.observations.get(item) ?? item.observation
        if (showObservations && observation) {
            text += ESC.boldOn + receiptTextSizeCommand(textSize)
            text += `   OBS: ${observation}\n`
            text += ESC.normalSize + ESC.boldOff
        }
    }

    text += `${separator}\n`
    text += sectionGap

    sections.ITEMS = text
    text = ''
    if (showTotals) {
        text += receiptTextSizeCommand(textSize)
        text += receiptRow(
            'Subtotal',
            money(subtotal),
            receiptTextWidth(textSize, paperColumns)
        )

        if (delivery > 0) {
            text += receiptRow(
                'Entrega',
                money(delivery),
                receiptTextWidth(textSize, paperColumns)
            )
        }

        if (discount > 0) {
            text += receiptRow(
                'Desconto',
                `-${money(discount)}`,
                receiptTextWidth(textSize, paperColumns)
            )
        }

        text += ESC.normalSize
        text += sectionGap

        const requestedTotalWidth = receiptTextWidth(totalSize, paperColumns)
        const totalText = money(total)
        const resolvedTotalSize =
            totalSize === 'extra' && paperColumns <= 32
                ? 'large'
                : 'TOTAL'.length + totalText.length + 1 > requestedTotalWidth
                  ? 'large'
                  : totalSize

        text += ESC.boldOn + receiptTextSizeCommand(resolvedTotalSize)
        text += receiptRow(
            'TOTAL',
            totalText,
            receiptTextWidth(resolvedTotalSize, paperColumns)
        )
        text += ESC.normalSize + ESC.boldOff
    }

    sections.TOTALS = text
    text = ''
    if (showPayment && !tableOrder && order.payment_method) {
        text += receiptTextSizeCommand(textSize)
        text += receiptRow(
            receiptPaymentLabel(order.payment_method),
            money(total),
            receiptTextWidth(textSize, paperColumns)
        )
        if (cashChange.tenderedCents !== null) {
            const change = money(cashChange.tenderedCents - total).replace('R$ ', 'R$')
            const tendered = money(cashChange.tenderedCents).replace('R$ ', 'R$')
            text += `Troco: ${change} (para ${tendered})\n`
        }
        text += ESC.normalSize
    }

    sections.PAYMENT = text
    sections.FOOTER = receiptFooter ? `${receiptFooter}\n` : ''
    sections.ORDER_TIME = showOrderTime && orderDateTime ? `${orderDateTime}\n` : ''

    // Keep adjacent lines in the same style, restoring printer state at each boundary.
    const orderKeys = receiptSectionOrder(receiptSetting('SECTION_ORDER'))
    const customer = key => ['CUSTOMER_NAME', 'CUSTOMER_PHONE', 'ADDRESS'].includes(key)
    const centered = key => key === 'FOOTER' || key === 'ORDER_TIME'
    text = heading
    for (let i = 0; i < orderKeys.length; i++) {
        const key = orderKeys[i]
        if (key === 'ORDER_NUMBER' || customer(key)) {
            if (key === 'ORDER_NUMBER') text += sections.ORDER_NUMBER
            text += receiptTextSizeCommand(textSize)
            text += key === 'ORDER_NUMBER' ? orderType : sections[key]
            while (customer(orderKeys[i + 1])) text += sections[orderKeys[++i]]
            text += ESC.normalSize
        } else if (centered(key)) {
            let lines = sections[key]
            if (centered(orderKeys[i + 1])) lines += sections[orderKeys[++i]]
            if (!lines) continue
            text += (sectionGap || '\n') + ESC.alignCenter + receiptTextSizeCommand(textSize)
            text += lines + ESC.normalSize + ESC.alignLeft
        } else {
            text += sections[key]
        }
    }

    if (isWindowsDriver(receiptConfig)) return renderWindowsReceipt(text, receiptConfig, via)
    if (portableColumns) return renderPortableEscPosReceipt(text, receiptConfig, via, portableColumns)

    const ending = '\n\n\n' + ESC.cut
    const logoBuffer = createReceiptLogoBuffer(receiptConfig, via)

    if (!logoBuffer) {
        return text + ending
    }

    const logoPosition = normalizeReceiptLogoPosition(
        getReceiptLogoSetting(receiptConfig, via, 'LOGO_POSITION', 'top')
    )

    if (logoPosition === 'bottom') {
        return Buffer.concat([
            encodePrinterData(text + '\n'),
            logoBuffer,
            encodePrinterData(ending),
        ])
    }

    const start = printerStart()
    return Buffer.concat([
        encodePrinterData(start),
        logoBuffer,
        encodePrinterData(text.slice(start.length) + ending),
    ])
}

async function buildConfiguredReceipts(supabase, orderId, config) {
    const receiptData = await printerApi('receipt', { order_id: orderId }, config.RESTAURANT_ID)
    const firstRoute = viaPrinter(config, 1)
    const firstReceipt = await buildReceipt(null, orderId, firstRoute, 1, receiptData, usesPortableEscPos(firstRoute))

    if (getPrintCopies(config) !== 2) {
        return [firstReceipt]
    }

    const secondRoute = viaPrinter(config, 2)
    const secondReceipt = await buildReceipt(null, orderId, secondRoute, 2, receiptData, usesPortableEscPos(secondRoute))
    return [firstReceipt, secondReceipt]
}

function prepareOrderReceipts(job, config) {
    return withTimeout(
        buildConfiguredReceipts(null, job.order_id, config),
        RECEIPT_BUILD_TIMEOUT_MS,
        'Tempo limite ao preparar o pedido para impressão.'
    )
}

async function sendClaimedJob(job, receipts, config, attempt, maxAttempts) {
    const id = config.RESTAURANT_ID
    const copies = getPrintCopies(config) === 2 ? ' (2 vias)' : ''
    sendLog(`Imprimindo pedido: ${job.id} (tentativa ${attempt}/${maxAttempts})${copies}`, id)
    try {
        const states = await printConfiguredCopies(receipts, config, job.id)
        recordCopyHistory(id, job.order_id, job.id, states)
    } catch (error) {
        const retryable = error?.printRetryable !== false && attempt < maxAttempts
        recordCopyHistory(id, job.order_id, job.id, error.copyStates, retryable)
        try {
            await updateJob(id, job.id, { status: retryable ? 'queued' : 'failed', last_error: String(error.message || error) })
            if (!retryable) clearCopyProgress(config, job.id)
        } catch (statusError) {
            sendLog(`Erro ao liberar pedido ${job.id}: ${statusError.message}`, id)
        }
        throw error
    }
    try {
        await updateJob(id, job.id, { status: 'printed', last_error: null })
        clearCopyProgress(config, job.id)
    } catch (error) {
        sendLog(`Enviado à impressora, mas não foi possível confirmar o status do pedido ${job.id}: ${error.message}`, id)
    }
    sendLog(`Enviado à impressora: ${job.id}${copies}`, id)
}

function startPrinterLoop(restaurantId = readConfig().RESTAURANT_ID) {
    if (!restaurantId || expiredAccounts.has(restaurantId)) return Promise.resolve()
    if (printerWorkers.has(restaurantId)) return printerWorkers.get(restaurantId).task

    const worker = { stopped: false, wakePending: false, wake: null }
    worker.ready = new Promise(resolve => { worker.resolveReady = resolve })
    printerWorkers.set(restaurantId, worker)
    worker.task = runPrinterQueue(restaurantId, worker)
        .catch(error => sendLog(`Erro na fila: ${error.message}`, restaurantId))
        .finally(() => {
            worker.resolveReady()
            printerWorkers.delete(restaurantId)
        })
    return worker.task
}

async function runPrinterQueue(restaurantId, worker) {
    const supabase = getSupabase(restaurantId)
    while (!worker.stopped) {
        const { data: { session }, error } = await supabase.auth.getSession()
        if (session) break
        if (!error || (error.status > 0 && error.status < 500)) {
            requireNewLogin(restaurantId)
            return
        }
        await waitForPrinterWake(worker, 60000)
    }
    if (worker.stopped) return

    sendLog('Conectado à fila de pedidos.', restaurantId)
    try {
        await recoverInterruptedJobs(restaurantId)
    } catch (error) {
        sendLog(`Erro ao recuperar fila: ${error.message}`, restaurantId)
    } finally {
        worker.resolveReady()
    }
    if (worker.stopped) return

    const channel = supabase
        .channel(`printer-queue-${restaurantId}`)
        .on('postgres_changes', {
            event: '*',
            schema: 'public',
            table: 'printer_queue_signals',
            filter: `restaurant_id=eq.${restaurantId}`,
        }, () => wakePrinter(worker))
        .subscribe(status => {
            if (status === 'SUBSCRIBED') wakePrinter(worker)
        })

    let lastPrinterProblem = ''
    try {
        while (!worker.stopped) {
            if (updateInstallScheduled) {
                await waitForPrinterWake(worker, 60000)
                continue
            }
            activePrinterCycles++
            let job = null
            let attempt = 0
            let maxAttempts = LEGACY_MAX_PRINT_ATTEMPTS
            let jobClaimed = false
            let retryDelayMs = null

            try {
                const config = readConfig(restaurantId)
                await checkConfiguredPrinters(config)
                if (lastPrinterProblem) {
                    lastPrinterProblem = ''
                    sendLog('Impressora disponível. Retomando a fila.', restaurantId)
                }
                job = await getNextJob(restaurantId)
                if (job && !worker.stopped) {
                    maxAttempts = Number(job.max_print_attempts) === MAX_PRINT_ATTEMPTS
                        ? MAX_PRINT_ATTEMPTS : LEGACY_MAX_PRINT_ATTEMPTS
                    attempt = Number(job.attempts || 0) + 1

                    if (attempt > maxAttempts) {
                        await updateJob(restaurantId, job.id, {
                            status: 'failed',
                            last_error: job.last_error || `Falha após ${maxAttempts} tentativas de impressão.`,
                        })
                    } else {
                        const receipts = await prepareOrderReceipts(job, config)
                        if (!worker.stopped) jobClaimed = await claimJob(restaurantId, job.id, attempt)
                        if (jobClaimed) await sendClaimedJob(job, receipts, config, attempt, maxAttempts)
                    }
                }
            } catch (error) {
                if (error?.printerUnavailable && !job) {
                    retryDelayMs = 5000
                    if (lastPrinterProblem !== error.message) {
                        lastPrinterProblem = error.message
                        sendLog(`Aguardando impressora: ${error.message} Os pedidos permanecem na fila.`, restaurantId)
                    }
                } else {
                    if (job && attempt <= maxAttempts && !worker.stopped) {
                        const exhausted = error?.printRetryable === false || attempt >= maxAttempts
                        if (!jobClaimed) {
                            try {
                                await updateQueuedJobFailure(restaurantId, job.id, attempt, {
                                    status: exhausted ? 'failed' : 'queued', last_error: String(error.message || error),
                                })
                            } catch (statusError) {
                                sendLog(`Erro ao liberar pedido ${job.id}: ${statusError.message}`, restaurantId)
                            }
                        }
                        if (!exhausted) {
                            retryDelayMs = PRINT_RETRY_DELAYS_MS[attempt - 1]
                            sendLog(`Falha ao imprimir ${job.id} (tentativa ${attempt}/${maxAttempts}). Próxima tentativa em ${retryDelayMs / 1000} segundo(s).`, restaurantId)
                        } else {
                            sendLog(`Pedido ${job.id} falhou após ${attempt} tentativa(s). Liberando próximo pedido.`, restaurantId)
                        }
                    }
                    sendLog(`Erro: ${error.message}`, restaurantId)
                }
            } finally {
                activePrinterCycles--
                installUpdateIfIdle()
            }

            if (retryDelayMs !== null) {
                await waitForPrinterWake(worker, retryDelayMs, !lastPrinterProblem)
            } else if (job && !worker.stopped) {
                await waitForPrinterWake(worker, 1000, true)
            } else {
                await waitForPrinterWake(worker, 60000)
            }
        }
    } finally {
        await supabase.removeChannel(channel)
    }
}

function stopWorker(restaurantId) {
    const worker = printerWorkers.get(restaurantId)
    if (!worker) return
    worker.stopped = true
    wakePrinter(worker)
    return worker.task
}

function stopLoop() {
    for (const restaurantId of printerWorkers.keys()) stopWorker(restaurantId)
}

async function testPrint(config) {
    const text =
        printerStart() +
        ESC.boldOn +
        'TESTE IMENU\n' +
        ESC.boldOff +
        `Modo: ${isWindowsDriver(config) ? 'Driver do Windows' : config.PRINTER_MODE}\n` +
        `Hora: ${new Date().toLocaleString('pt-BR')}\n`

    const legacyReceipt = text + '\n\n' + ESC.cut
    let receipt = legacyReceipt
    if (isWindowsDriver(config)) {
        receipt = renderWindowsReceipt(legacyReceipt, config)
    } else {
        // Discovery identifies the firmware when available. The transport
        // still handles errors for printers that cannot be enumerated.
        await checkPrinterAvailability(config).catch(() => {})
        if (usesPortableEscPos(config)) {
            const columns = receiptPaperColumns(config.RECEIPT_PAPER_WIDTH)
            receipt = renderPortableEscPosReceipt(text, config, 1, columns)
        }
    }
    await printConfiguredCopies(receipt, { ...config, PRINT_TWO_COPIES: false, PRINTER_VIA_1: 'primary', PRINTER_SECONDARY: null })
}

async function saveRestaurantForUser(supabase, session, fallbackEmail = '') {
    const user = session?.user
    if (!user?.id) throw new Error('Usuário inválido.')

    const { data: restaurant, error } = await supabase
        .from('restaurants')
        .select('id, name, logo_url')
        .eq('user_id', user.id)
        .limit(1)
        .single()

    if (error) throw error

    const { error: sessionError } = await getSupabase(restaurant.id).auth.setSession({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
    })
    if (sessionError) throw sessionError

    const profiles = readProfiles()
    const previousConfig = profiles.accounts[restaurant.id]?.config
    const config = {
        ...(previousConfig || profiles.initialSettings),
        RESTAURANT_ID: restaurant.id,
        RESTAURANT_NAME: restaurant.name || '',
        RESTAURANT_LOGO_URL: restaurant.logo_url || user.user_metadata?.avatar_url || '',
        RESTAURANT_AVATAR_DATA: previousConfig?.RESTAURANT_AVATAR_SOURCE === (restaurant.logo_url || '') ? previousConfig.RESTAURANT_AVATAR_DATA || '' : '',
        RESTAURANT_AVATAR_CHECKED_AT: 0,
        LOGGED_IN_EMAIL: user.email || fallbackEmail,
    }
    profiles.initialSettings = {}
    profiles.accounts[restaurant.id] = { config, connected: true }
    profiles.activeId = restaurant.id
    saveProfiles(profiles)
    expiredAccounts.delete(restaurant.id)

    return { restaurant_id: restaurant.id, restaurant_name: restaurant.name || '' }
}

async function loginAndGetRestaurant(email, password) {
    const supabase = getSupabase('', {})
    const { data, error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) throw error
    return await saveRestaurantForUser(supabase, data.session, email)
}

function writeGoogleAuthResponse(response, ok) {
    if (!response || response.writableEnded) return

    response.writeHead(ok ? 200 : 400, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
    })
    response.end(`<!doctype html>
<html lang="pt-BR">
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>iMenu Impressora</title>
</head>
<body style="font-family:Arial,sans-serif;padding:40px;color:#111827">
    <h1>${ok ? 'Login concluído' : 'Não foi possível entrar'}</h1>
    <p>${ok
        ? 'Você pode fechar esta aba e voltar ao iMenu Impressora.'
        : 'Volte ao iMenu Impressora e tente novamente.'}</p>
</body>
</html>`)
}

async function loginWithGoogleAndGetRestaurant() {
    if (googleLoginInProgress) {
        throw new Error('Um login com Google já está em andamento.')
    }

    googleLoginInProgress = true
    let callbackServer = null
    let timeout = null
    let callbackResponse = null

    try {
        const supabase = getSupabase('', { flowType: 'pkce' })

        callbackServer = http.createServer()

        await new Promise((resolve, reject) => {
            const handleError = error => {
                callbackServer.off('listening', handleListening)
                reject(error)
            }
            const handleListening = () => {
                callbackServer.off('error', handleError)
                resolve()
            }

            callbackServer.once('error', handleError)
            callbackServer.once('listening', handleListening)
            callbackServer.listen(GOOGLE_AUTH_CALLBACK_PORT, GOOGLE_AUTH_CALLBACK_HOST)
        })

        const callbackPromise = new Promise((resolve, reject) => {
            timeout = setTimeout(() => {
                reject(new Error('Tempo limite do login com Google excedido.'))
            }, GOOGLE_AUTH_TIMEOUT_MS)

            callbackServer.on('request', (request, response) => {
                let requestUrl

                try {
                    requestUrl = new URL(request.url, GOOGLE_AUTH_CALLBACK_URL)
                } catch {
                    response.writeHead(400)
                    response.end()
                    return
                }

                if (requestUrl.pathname !== GOOGLE_AUTH_CALLBACK_PATH) {
                    response.writeHead(404)
                    response.end()
                    return
                }

                const callbackError =
                    requestUrl.searchParams.get('error_description') ||
                    requestUrl.searchParams.get('error')

                if (callbackError) {
                    writeGoogleAuthResponse(response, false)
                    reject(new Error(callbackError))
                    return
                }

                const code = requestUrl.searchParams.get('code')

                if (!code) {
                    writeGoogleAuthResponse(response, false)
                    reject(new Error('O Google não retornou um código de autenticação.'))
                    return
                }

                callbackResponse = response
                resolve(code)
            })
        })

        const { data: oauthData, error: oauthError } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: GOOGLE_AUTH_CALLBACK_URL,
                skipBrowserRedirect: true,
                ...(listAccounts().length ? { queryParams: { prompt: 'select_account' } } : {}),
            },
        })

        if (oauthError) throw oauthError
        if (!oauthData?.url) {
            throw new Error('Não foi possível abrir o login com Google.')
        }

        await shell.openExternal(oauthData.url)

        const code = await callbackPromise
        const { data: sessionData, error: sessionError } =
            await supabase.auth.exchangeCodeForSession(code)

        if (sessionError) throw sessionError
        if (!sessionData?.user) {
            throw new Error('Não foi possível recuperar o usuário do Google.')
        }

        const result = await saveRestaurantForUser(supabase, sessionData.session)

        writeGoogleAuthResponse(callbackResponse, true)
        return result
    } catch (error) {
        writeGoogleAuthResponse(callbackResponse, false)

        if (error?.code === 'EADDRINUSE') {
            throw new Error('A porta local usada pelo login com Google está ocupada. Feche outro iMenu Impressora e tente novamente.')
        }

        throw error
    } finally {
        if (timeout) clearTimeout(timeout)

        if (callbackServer?.listening) {
            await new Promise(resolve => callbackServer.close(resolve))
        }

        googleLoginInProgress = false
    }
}

function addVersionToHelpMenu() {
    const menu = Menu.getApplicationMenu()
    if (!menu) return

    const helpItem = menu.items.find(item =>
        item.role === 'help' || String(item.label || '').toLowerCase() === 'help'
    )

    if (!helpItem?.submenu) return

    const versionLabel = `Versão ${app.getVersion()}`
    const alreadyAdded = helpItem.submenu.items.some(item => item.label === versionLabel)

    if (!alreadyAdded) {
        helpItem.submenu.append(new MenuItem({
            label: versionLabel,
            enabled: false,
        }))
        Menu.setApplicationMenu(menu)
    }
}

function showMainWindow() {
    if (!win || win.isDestroyed()) return

    win.show()
    if (win.isMinimized()) win.restore()
    win.focus()
}

async function createTray() {
    if (tray) return tray

    const appIconPath = path.join(__dirname, 'favicon.png')
    let trayIcon = appIconPath

    if (!fs.existsSync(appIconPath)) {
        trayIcon = await app.getFileIcon(process.execPath)
    }

    tray = new Tray(trayIcon)
    tray.setToolTip('iMenu Impressora')
    tray.setContextMenu(Menu.buildFromTemplate([
        {
            label: 'Abrir iMenu Impressora',
            click: showMainWindow,
        },
        { type: 'separator' },
        {
            label: 'Fechar Aplicativo',
            click: quitApplication,
        },
    ]))
    tray.on('click', showMainWindow)
    tray.on('double-click', showMainWindow)

    return tray
}

function quitApplication() {
    if (forceQuit) return

    forceQuit = true
    app.quit()
}

function createWindow() {
    const appIconPath = path.join(__dirname, 'favicon.png')

    win = new BrowserWindow({
        width: 1080,
        height: 760,
        minWidth: 820,
        minHeight: 620,
        backgroundColor: '#f7f8fa',
        icon: fs.existsSync(appIconPath) ? appIconPath : undefined,
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
        },
    })

    win.loadFile('index.html')

    win.on('close', event => {
        if (forceQuit || !tray) return

        event.preventDefault()
        win.hide()
    })

    win.webContents.once('did-finish-load', () => {
        publishUpdateStatus()
        for (const account of listAccounts()) void startPrinterLoop(account.id)
    })
}

app.whenReady().then(async () => {
    if (!hasSingleInstanceLock) return
    if (process.platform === 'win32' && app.isPackaged) {
        try {
            app.setLoginItemSettings({ openAtLogin: true, path: process.execPath })
        } catch (error) {
            sendLog(`Não foi possível ativar a inicialização com o Windows: ${error.message}`)
        }
    }

    getPrinterOnboardingState()
    if (!await initializePrinterConnection()) {
        app.quit()
        return
    }

    if (isLegacyBuild() && requiredPrinterUpdate()) {
        await dialog.showMessageBox({
            type: 'warning',
            title: 'Atualização obrigatória',
            message: 'Atualize o iMenu Impressora Legacy para continuar imprimindo.',
            detail: 'Baixe e instale a versão compatível com Windows 7/8.',
            buttons: ['Baixar instalador'],
        })
        const url = remoteUpdatePolicy?.downloadUrl
        if (typeof url === 'string' && url.startsWith('https://www.imenuapp.com.br/downloads/')) {
            await shell.openExternal(url).catch(() => {})
        }
        app.quit()
        return
    }

    await createTray()
    createWindow()
    addVersionToHelpMenu()
    scheduleUpdateChecks()
})

app.on('second-instance', showMainWindow)

app.on('before-quit', () => {
    forceQuit = true
})

app.on('will-quit', () => {
    if (tray) {
        tray.destroy()
        tray = null
    }
})

ipcMain.handle('onboarding:status', () => getPrinterOnboardingState())
ipcMain.handle('onboarding:finish', () => {
    writeJson(onboardingPath, { state: 'finished' })
    return { ok: true }
})

ipcMain.handle('config:get', () => {
    return readConfig()
})

ipcMain.handle('auth:status', async () => {
    return await isAuthenticated()
})

ipcMain.handle('receipt-logo:select', async () => {
    const result = await dialog.showOpenDialog(win, {
        title: 'Selecionar logo da comanda',
        properties: ['openFile'],
        filters: [
            { name: 'Imagens', extensions: ['png', 'jpg', 'jpeg'] },
        ],
    })

    if (result.canceled || !result.filePaths[0]) {
        return { canceled: true }
    }

    const selectedPath = result.filePaths[0]
    const preview = getReceiptLogoPreviewPayload(selectedPath)
    if (!preview.exists) {
        throw new Error('Não foi possível abrir esta imagem.')
    }

    return {
        canceled: false,
        path: selectedPath,
        fileName: preview.fileName,
        previewDataUrl: preview.previewDataUrl,
    }
})

ipcMain.handle('receipt-logo:preview', (_, imagePath) => {
    return getReceiptLogoPreviewPayload(imagePath)
})

ipcMain.handle('update:get-status', () => {
    return updateState
})

ipcMain.handle('update:check', async () => {
    return await checkForAppUpdate()
})

ipcMain.handle('update:install', () => {
    if (updateCheckInProgress) return { ok: false, status: updateState }
    return downloadAndInstallUpdate()
})

ipcMain.handle('support:open', async () => {
    await shell.openExternal(SUPPORT_WHATSAPP_URL)
    return { ok: true }
})

ipcMain.handle('app:quit', () => {
    quitApplication()
    return { ok: true }
})

ipcMain.handle('config:save', async (_, config, restaurantId = readConfig().RESTAURANT_ID) => {
    const currentConfig = readConfig(restaurantId)
    if (!restaurantId || currentConfig.RESTAURANT_ID !== restaurantId ||
        !readProfiles().accounts[restaurantId]?.connected) throw new Error('Conta desconectada.')

    const newConfig = {
        ...currentConfig,
        ...Object.fromEntries(Object.entries(config).filter(([key]) => /^(PRINTER_|WINDOWS_|PRINT_TWO_COPIES$|RECEIPT_|POLL_EVERY_MS$|CONNECT_TIMEOUT_MS$)/.test(key))),
    }

    if (isWindowsDriver(newConfig)) windowsPaperSettings(newConfig)
    if (newConfig.PRINTER_SECONDARY) {
        newConfig.PRINTER_SECONDARY = Object.fromEntries(PRINTER_ROUTE_FIELDS.map(key => [key, newConfig.PRINTER_SECONDARY[key]]))
        if (isWindowsDriver(newConfig.PRINTER_SECONDARY)) windowsPaperSettings(newConfig.PRINTER_SECONDARY)
    }
    for (const via of [1, 2]) {
        if (!newConfig.PRINTER_SECONDARY || newConfig[`PRINTER_VIA_${via}`] !== 'secondary') newConfig[`PRINTER_VIA_${via}`] = 'primary'
    }
    saveConfig(newConfig)

    wakePrinter(printerWorkers.get(restaurantId))
    void startPrinterLoop(restaurantId)

    return { ok: true }
})

ipcMain.handle('printers:detect', async () => {
    return await detectPrinters()
})

ipcMain.handle('printers:bluetooth-settings', async () => {
    if (process.platform !== 'win32') throw new Error('Bluetooth settings require Windows')
    if (isLegacyBuild()) {
        const child = spawn('control.exe', ['bthprops.cpl'], { detached: true, stdio: 'ignore' })
        child.unref()
    } else {
        await shell.openExternal('ms-settings:bluetooth')
    }
    return { ok: true }
})

ipcMain.handle('printer:test', async (_, config, restaurantId = readConfig().RESTAURANT_ID) => {
    const currentConfig = readConfig(restaurantId)
    if (restaurantId !== currentConfig.RESTAURANT_ID ||
        !readProfiles().accounts[restaurantId]?.connected) throw new Error('Conta desconectada.')

    const testConfig = {
        ...currentConfig,
        ...config,
    }

    await testPrint(testConfig)
    return { ok: true }
})

ipcMain.handle('orders:history', async () => {
    return await getRecentPrintHistory(readConfig().RESTAURANT_ID)
})

ipcMain.handle('orders:reprint', async (_, orderId, restaurantId, manual) => {
    if (!listAccounts().some(account => account.id === restaurantId && !account.expired)) {
        throw new Error('Conta desconectada.')
    }
    return await reprintOrder(orderId, restaurantId, manual === true)
})

ipcMain.handle('accounts:list', async () => {
    await Promise.all(listAccounts().map(account => loadAccountAvatar(account.id).catch(() => {})))
    return listAccounts()
})

ipcMain.handle('accounts:switch', async (_, restaurantId) => {
    const profiles = readProfiles()
    if (!Object.hasOwn(profiles.accounts, restaurantId) || !profiles.accounts[restaurantId].connected) {
        throw new Error('Conta desconectada.')
    }
    profiles.activeId = restaurantId
    saveProfiles(profiles)
    void startPrinterLoop(restaurantId)
    return readConfig(restaurantId)
})

async function loginAccount(signIn) {
    if (loginInProgress) throw new Error('Um login já está em andamento.')
    loginInProgress = true
    try {
        const result = await signIn()
        const worker = printerWorkers.get(result.restaurant_id)
        if (worker?.stopped) await worker.task
        void startPrinterLoop(result.restaurant_id)
        return result
    } finally {
        loginInProgress = false
    }
}

ipcMain.handle('auth:login', (_, { email, password }) =>
    loginAccount(() => loginAndGetRestaurant(email, password)))

ipcMain.handle('auth:google', () => loginAccount(loginWithGoogleAndGetRestaurant))

ipcMain.handle('auth:logout', async () => {
    const restaurantId = readProfiles().activeId
    if (!restaurantId) return
    await stopWorker(restaurantId)
    await manualPrints.get(restaurantId)?.catch(() => {})
    const client = getSupabase(restaurantId)
    const { error } = await client.auth.signOut({ scope: 'local' })
    if (error) {
        void startPrinterLoop(restaurantId)
        throw error
    }
    await client.auth.stopAutoRefresh()
    authClients.delete(restaurantId)
    expiredAccounts.delete(restaurantId)
    const profiles = readProfiles()
    profiles.accounts[restaurantId].connected = false
    profiles.activeId = listAccounts().find(account => account.id !== restaurantId && !account.expired)?.id || ''
    saveProfiles(profiles)
})
