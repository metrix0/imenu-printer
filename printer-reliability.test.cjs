const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { test } = require('node:test')
const { EventEmitter } = require('node:events')
const iconv = require('iconv-lite')

const mainSource = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8')
const rendererSource = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')

function updateFixture(t) {
    const fixture = main(t)
    const installer = path.join(fixture.dir, 'installer.exe')
    fs.writeFileSync(installer, 'test installer')
    fixture.context.installerPath = installer
    fixture.run("app.isPackaged = true; pendingUpdate = { version: '1.4.6', installerPath };")
    return fixture
}

test('update requests NSIS restart and waits for successful installer spawn before stopping', async t => {
    const { context, run } = updateFixture(t)
    const child = new EventEmitter()
    let stopped = false
    let detached = false
    child.unref = () => { detached = true }
    context.stopLoop = () => { stopped = true }
    context.mockSpawn = (_file, args, options) => {
        assert.deepEqual(Array.from(args), ['--updated', '/S', '--force-run'])
        assert.equal(options.detached, true)
        return child
    }
    const update = context.installPendingUpdate()
    assert.equal(stopped, false)
    assert.equal(run('forceQuit'), false)
    // Do not actually schedule an app quit in this isolated process test.
    context.setTimeout = () => {}
    child.emit('spawn')
    assert.equal((await update).ok, true)
    assert.equal(stopped, true)
    assert.equal(detached, true)
    assert.equal(run('forceQuit'), true)
})

test('failed installer spawn keeps the app running and permits another attempt', async t => {
    const { context, run } = updateFixture(t)
    context.mockSpawn = () => {
        const child = new EventEmitter()
        queueMicrotask(() => child.emit('error', new Error('ENOENT')))
        return child
    }
    context.stopLoop = () => assert.fail('printing must continue after a failed spawn')
    const result = await context.installPendingUpdate()
    assert.equal(result.ok, false)
    assert.equal(run('forceQuit'), false)
    assert.equal(run('updateInstallScheduled'), false)
})

test('updater waits for printing and prevents duplicate installer launches', async t => {
    const { context, run } = updateFixture(t)
    context.mockSpawn = () => assert.fail('installer must not launch')
    run('activePrintOperations = 1')
    assert.equal((await context.installPendingUpdate()).ok, false)
    run('activePrintOperations = 0; updateInstallScheduled = true')
    assert.equal((await context.installPendingUpdate()).ok, false)
})

function updateReleaseFixture(t) {
    const fixture = main(t)
    const { context, run } = fixture
    const installer = Buffer.alloc(1000001, 1)
    const digest = require('node:crypto').createHash('sha256').update(installer).digest('hex')
    const events = []
    run('app.isPackaged = true')
    context.refreshPrinterConnection = async () => {}
    context.requestJson = async () => {
        events.push('check')
        return { tag_name: 'v1.5.0', assets: [{
            name: 'iMenu-Impressora-Setup-1.5.0.exe', size: installer.length,
            browser_download_url: 'https://example.test/installer.exe', digest: 'sha256:' + digest,
        }] }
    }
    context.downloadUpdateFile = async (_url, file) => {
        events.push('download')
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, installer)
    }
    context.mockSpawn = () => {
        events.push('install')
        const child = new EventEmitter()
        child.unref = () => {}
        queueMicrotask(() => child.emit('spawn'))
        return child
    }
    context.setTimeout = () => {}
    return { ...fixture, events }
}

test('manual check discovers the update and the second action downloads and installs once', async t => {
    const { handlers, events } = updateReleaseFixture(t)
    const available = await handlers['update:check']()
    assert.equal(available.status, 'available')
    assert.equal(available.availableVersion, '1.5.0')
    assert.deepEqual(events, ['check'])

    const installing = handlers['update:install']()
    assert.equal((await handlers['update:install']()).ok, false)
    assert.equal((await installing).status.status, 'installing')
    assert.deepEqual(events, ['check', 'download', 'install'])
})

test('confirmed updates install automatically after current printing finishes', async t => {
    const { context, handlers, events } = updateReleaseFixture(t)
    let finishPrinting
    context.printRaw = () => new Promise(resolve => { finishPrinting = resolve })
    const printing = context.printConfiguredCopies('receipt', {})

    await handlers['update:check']()
    assert.equal((await handlers['update:install']()).status.status, 'waiting')
    assert.deepEqual(events, ['check', 'download'])
    assert.equal((await handlers['update:check']()).status, 'waiting')

    finishPrinting()
    await printing
    assert.deepEqual(events, ['check', 'download', 'install'])
})

test('a failed download leaves the update available for a retry', async t => {
    const { context, handlers, events } = updateReleaseFixture(t)
    const download = context.downloadUpdateFile
    context.downloadUpdateFile = async () => { throw new Error('Offline') }
    await handlers['update:check']()
    assert.equal((await handlers['update:install']()).status.status, 'available')
    assert.deepEqual(events, ['check'])

    context.downloadUpdateFile = download
    assert.equal((await handlers['update:install']()).status.status, 'installing')
    assert.deepEqual(events, ['check', 'download', 'install'])
})

test('a scheduled check still installs updates required by policy', async t => {
    const { context, handlers, run, events } = updateReleaseFixture(t)
    run("remoteUpdatePolicy = { forceUpdate: true, minimumVersion: '1.5.0' }")
    assert.equal((await handlers['update:check']()).status, 'available')
    assert.deepEqual(events, ['check'])

    assert.equal((await context.checkForAppUpdate({ installRequired: true })).status, 'installing')
    assert.deepEqual(events, ['check', 'check', 'download', 'install'])
})

test('installer never terminates its own process tree during an update', () => {
    const installer = fs.readFileSync(path.join(__dirname, 'build/installer.nsh'), 'utf8')
    assert.doesNotMatch(installer, /ExecToStack[^\n]*taskkill[^\n]*\s\/T\b/i)
})

function main(t, overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imenu-printer-test-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const handlers = {}
    const electron = {
        net: overrides.electronNet, dialog: overrides.dialog, clipboard: overrides.clipboard,
        BrowserWindow: overrides.BrowserWindow,
        safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: value => Buffer.from(value),
            decryptString: value => value.toString(),
        },
        app: { getPath: () => dir, getVersion: () => '1.4.4', getName: () => 'iMenu Impressora',
            requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), on() {} },
        ipcMain: { handle: (name, fn) => { handlers[name] = fn } },
    }
    const context = vm.createContext({
        Buffer, URL, AbortSignal, process, console: { log() {} }, setTimeout, clearTimeout, setInterval,
        clearInterval, __dirname,
        require: name => {
            if (name === 'electron') return electron
            if (name === 'ws') return class {}
            if (name === 'serialport') return { SerialPort: overrides.SerialPort || { list: async () => [] } }
            if (name === '@supabase/supabase-js') return { createClient() {} }
            if (name === 'iconv-lite') return iconv
            if (name === 'child_process') return { ...require(name),
                exec: (...args) => context.mockExec(...args),
                execFile: (...args) => context.mockExecFile(...args),
                spawn: (...args) => context.mockSpawn(...args) }
            if (name === 'fs' && overrides.fs) return overrides.fs
            return require(name)
        },
    })
    vm.runInContext(mainSource, context, { filename: 'main.cjs' })
    Object.assign(context, overrides)
    return { context, handlers, dir, run: code => vm.runInContext(code, context) }
}

function select(values = []) {
    let selected = ''
    const el = { type: 'select-one', options: values.map(value => ({ value })),
        appendChild(option) { this.options.push(option) } }
    Object.defineProperty(el, 'value', {
        get: () => selected,
        set: value => { selected = el.options.some(option => option.value === String(value)) ? String(value) : '' },
    })
    return el
}

function renderer(functions, extras = {}) {
    const elements = {
        PRINTER_MODE: select(['usb', 'bluetooth', 'ethernet']),
        PRINTER_NAME: select(), PRINTER_COM_PORT: select(),
        PRINTER_IP: { value: '' }, PRINTER_PORT: { value: '' },
        PRINT_TWO_COPIES: { type: 'checkbox', checked: false },
    }
    const context = vm.createContext({
        document: { getElementById: id => elements[id], createElement: () => ({}) },
        updateModeVisibility() {}, updatePrinterStatus() {},
        window: { dispatchEvent() {} }, CustomEvent: class {},
        ...extras,
    })
    vm.runInContext("let currentConfig = {}; let printerUi = { primary: {devices: [], revision: 0}, secondary: {devices: [], revision: 0} }; let printerRoutes = { primary: {}, secondary: null }; let viaPrinters = ['primary', 'primary']; const fields = ['PRINTER_MODE', 'PRINTER_NAME', 'PRINTER_COM_PORT', 'PRINTER_IP', 'PRINTER_PORT', 'PRINT_TWO_COPIES'];", context)
    for (const name of functions) {
        const start = rendererSource.indexOf('    function ' + name + '(')
        const rest = rendererSource.slice(start)
        const end = rest.slice(1).search(/\n    (?:async )?function /)
        vm.runInContext(end < 0 ? rest : rest.slice(0, end + 1), context)
    }
    return { context, elements }
}

test('saved USB and COM selections survive hydration before discovery and an unrelated save', () => {
    const { context, elements } = renderer(['printerField', 'extractPrinterRoute', 'hydratePrinter', 'setPrinterOption', 'setFormConfig', 'getFormConfig'])
    context.setFormConfig({ PRINTER_MODE: 'usb', PRINTER_NAME: 'Cozinha á', PRINTER_COM_PORT: 'COM7',
        PRINTER_BAUD_RATE: 115200, CONNECT_TIMEOUT_MS: 9000 })
    elements.PRINT_TWO_COPIES.checked = true
    const saved = context.getFormConfig()
    assert.equal(saved.PRINTER_NAME, 'Cozinha á')
    assert.equal(saved.PRINTER_COM_PORT, 'COM7')
    assert.equal(saved.PRINTER_BAUD_RATE, 115200)
    assert.equal(saved.CONNECT_TIMEOUT_MS, 9000)
})

test('native Windows discovery still finds a new printer when PowerShell is blocked', async t => {
    const { context, run } = main(t)
    context.nativePrinters = [{ name: 'Cozinha Çafé', displayName: 'Friendly name' }]
    run('win = { webContents: { getPrintersAsync: async () => nativePrinters } }')
    context.mockExec = (_cmd, _options, cb) => cb(new Error('blocked'), '')
    context.mockExecFile = (_file, _args, _options, cb) => cb(new Error('blocked'), '')
    const printers = await context.listWindowsPrinters()
    assert.equal(printers[0]?.name, 'Cozinha Çafé')
})

test('discovery suggests receipt printers without automatically selecting document printers', t => {
    const { context } = main(t)
    const devices = context.buildDiscoveredPrinters([{ name: 'EPSON L3250 Series' }, { name: 'POS-80' }], [], [])
    assert.equal(devices.find(item => item.name === 'EPSON L3250 Series').autoSelect, false)
    assert.equal(devices.find(item => item.name === 'POS-80').autoSelect, true)
    assert.equal(devices.length, 2, 'document printers remain available for explicit selection')
})

test('Bluetooth pairing alone and generic serial devices cannot be automatically selected', t => {
    const { context } = main(t)
    const devices = context.buildDiscoveredPrinters([], [{ path: 'COM7', friendlyName: 'Standard Serial over Bluetooth link' }], ['My phone'])
    assert.equal(devices.some(item => item.autoSelect), false)
})

test('a Windows queue and its COM port appear as one selectable printer', t => {
    const { context } = main(t)
    const devices = context.buildDiscoveredPrinters([{ name: 'POS-80', portName: 'COM7:' }],
        [{ path: 'COM7', friendlyName: 'POS-80' }], ['POS-80'])
    assert.equal(devices.length, 1)
    assert.equal(devices[0].mode, 'usb')
    assert.equal(devices[0].printerName, 'POS-80')
})

test('paired Bluetooth printers with no print route stay visible but cannot print', t => {
    const { context } = main(t)
    const devices = context.buildDiscoveredPrinters([], [], ['RP Printer'])
    assert.equal(devices.length, 1)
    assert.equal(devices[0].ready, false)
    assert.equal(devices[0].mode, null)
})

test('new USB and Bluetooth devices appear on refresh without overwriting saved selections', async t => {
    const { context } = main(t)
    context.saveConfig({ PRINTER_MODE: 'usb', PRINTER_NAME: 'Saved printer' })
    context.listWindowsPrinters = async () => [{ name: 'New POS-80', portName: 'USB001' }]
    context.listComPorts = async () => [{ path: 'COM8', friendlyName: 'RP Printer' }]
    context.listPairedBluetoothDevices = async () => ['RP Printer']
    const result = await context.detectPrinters()
    assert.equal(result.devices.some(item => item.printerName === 'New POS-80'), true)
    assert.equal(result.devices.some(item => item.comPort === 'COM8'), true)
    assert.equal(result.windowsPrinters[0].name, 'Saved printer')
    assert.equal(context.readConfig().PRINTER_NAME, 'Saved printer')
})

test('Bluetooth writes and drains the exact receipt, then closes the port', async t => {
    let opened, closed = false
    let written
    class Serial extends EventEmitter {
        constructor(options) { super(); opened = options }
        open(cb) { this.isOpen = true; cb() }
        write(bytes, cb) { written = bytes; cb() }
        drain(cb) { cb() }
        close(cb) { this.isOpen = false; closed = true; cb() }
    }
    const { context } = main(t, { SerialPort: Serial })
    const bytes = Buffer.from([27, 64, 65, 10])
    await context.printBluetooth(bytes, { PRINTER_COM_PORT: 'COM8', PRINTER_BAUD_RATE: 115200 })
    assert.equal(opened.path, 'COM8')
    assert.equal(opened.baudRate, 115200)
    assert.deepEqual(written, bytes)
    assert.equal(closed, true)
})

for (const stage of ['open', 'write', 'drain']) {
    test(`Bluetooth ${stage} failure is retryable only before any data was sent`, async t => {
        let closed = false
        class Serial extends EventEmitter {
            open(cb) { this.isOpen = stage !== 'open'; cb(stage === 'open' ? new Error('busy') : null) }
            write(_bytes, cb) { cb(stage === 'write' ? new Error('write failed') : null) }
            drain(cb) { cb(new Error('drain failed')) }
            close(cb) { this.isOpen = false; closed = true; cb() }
        }
        const { context } = main(t, { SerialPort: Serial })
        await assert.rejects(context.printBluetooth(Buffer.from('receipt'), { PRINTER_COM_PORT: 'COM8' }),
            error => error.printRetryable === (stage === 'open'))
        assert.equal(closed, stage !== 'open')
    })
}

test('network printing sends exact bytes over a real loopback TCP connection', async t => {
    const net = require('node:net')
    const chunks = []
    let finished
    const received = new Promise(resolve => { finished = resolve })
    const server = net.createServer(socket => {
        socket.on('data', bytes => chunks.push(bytes))
        socket.on('end', finished)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const { context } = main(t)
    const bytes = Buffer.from([27, 64, 84, 69, 83, 84, 10])
    await context.printEthernet(bytes, { PRINTER_IP: '127.0.0.1', PRINTER_PORT: server.address().port })
    await received
    assert.deepEqual(Buffer.concat(chunks), bytes)
})

test('an unreachable network printer fails safely before sending bytes', async t => {
    const net = require('node:net')
    const server = net.createServer()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    await new Promise(resolve => server.close(resolve))
    const { context } = main(t)
    await assert.rejects(context.printEthernet(Buffer.from('receipt'), { PRINTER_IP: '127.0.0.1', PRINTER_PORT: port }),
        error => error.code === 'ECONNREFUSED' && error.printRetryable === true)
})

test('native discovery errors fall through to legacy discovery without losing saved routes', async t => {
    const { context, run } = main(t)
    run('win = { webContents: { getPrintersAsync: async () => { throw new Error("unavailable") } } }')
    context.listWindowsPrintersPrimary = async () => []
    context.runPrinterDiscoveryCommand = async () => [Buffer.from('POS-80').toString('base64') + '|' + Buffer.from('USB001').toString('base64')]
    const printers = await context.listWindowsPrinters()
    assert.equal(printers[0].name, 'POS-80')
    assert.equal(printers[0].portName, 'USB001')
})

test('PowerShell queue discovery accepts both single-object and multi-object JSON', async t => {
    const { context } = main(t)
    for (const output of [{ Name: 'Cozinha Çafé', PortName: 'USB001' }, [{ Name: 'POS-80', PortName: 'COM7:' }, { Name: 'Other', PortName: 'IP_192.168.1.20' }]]) {
        context.mockExec = (_cmd, _options, cb) => cb(null, JSON.stringify(output))
        const printers = await context.listWindowsPrintersPrimary()
        assert.deepEqual(Array.from(printers, item => item.name), [].concat(output).map(item => item.Name))
    }
})

test('saved virtual queues are retained without being suggested for new setups', async t => {
    const { context } = main(t)
    context.saveConfig({ PRINTER_MODE: 'usb', PRINTER_NAME: 'AnyDesk Printer' })
    context.listWindowsPrinters = async () => [{ name: 'AnyDesk Printer' }]
    context.listComPorts = async () => []
    context.listPairedBluetoothDevices = async () => []
    const result = await context.detectPrinters()
    assert.equal(result.devices.length, 0)
    assert.equal(result.windowsPrinters[0].name, 'AnyDesk Printer')
    assert.equal(context.readConfig().PRINTER_NAME, 'AnyDesk Printer')
})

test('ESC/POS preserves exact Windows queue names and receipt bytes', async t => {
    const { context } = main(t)
    const receipt = Buffer.from([0x1b, 0x40, 0x82, 0x0a, 0x1d, 0x56, 0x00])
    const names = ['POS-80', 'Knup TÉRMICA', "\\\\servidor\\Cafe\u0301 d'Avó – 打印"]

    for (const name of names) {
        let calls = 0
        context.mockExec = (command, _options, callback) => {
            calls++
            const [, scriptPath] = command.match(/-File "([^"]+)"/)
            const contents = fs.readFileSync(scriptPath)
            assert.deepEqual(contents.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]))
            const script = contents.toString('utf8').slice(1)
            const [, queueLiteral] = script.match(/^\$printerName = '(.*)'$/m)
            assert.equal(queueLiteral.replaceAll("''", "'"), name)
            assert.match(script, /EntryPoint="OpenPrinterW".*CharSet=CharSet.Unicode/)
            assert.match(script, /OpenPrinter\(szPrinterName, out hPrinter,/)
            const [, fileLiteral] = script.match(/^\$filePath = '(.*)'$/m)
            assert.deepEqual(fs.readFileSync(fileLiteral.replaceAll("''", "'")), receipt)

            if (process.platform === 'win32') {
                const parse = [
                    '$errors = $null',
                    '$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:IMENU_TEST_SCRIPT_PATH, [ref]$null, [ref]$errors)',
                    'if ($errors) { throw $errors[0].Message }',
                    '$name = $ast.EndBlock.Statements[0].Find({ param($node) $node -is [System.Management.Automation.Language.StringConstantExpressionAst] }, $false).Value',
                    '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($name))',
                ].join('; ')
                const encoded = Buffer.from(parse, 'utf16le').toString('base64')
                const parsed = require('node:child_process').execFileSync('powershell.exe',
                    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                    { env: { ...process.env, IMENU_TEST_SCRIPT_PATH: scriptPath }, encoding: 'utf8', timeout: 10000 })
                assert.equal(Buffer.from(parsed.trim(), 'base64').toString('utf8'), name)
            }

            callback(null)
        }
        await context.printRaw(receipt, { PRINTER_MODE: 'usb', PRINTER_RENDER_MODE: 'escpos', PRINTER_NAME: name })
        assert.equal(calls, 1)
    }
})

test('Windows RAW helper rejects a nonexistent queue before sending anything', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const { context } = main(t)
    context.mockExec = require('node:child_process').exec
    await assert.rejects(context.printUsb(Buffer.from('IMENU TEST\n'), {
        PRINTER_NAME: 'iMenu-nonexistent-QA-' + process.pid + '-' + Date.now(),
    }), error => error.printRetryable === true && /IMENU_PRINT_NOT_SENT/.test(error.message))
})

test('virtual printer suggestions exclude AnyDesk and OneNote variants', t => {
    const { context } = main(t)
    const devices = context.buildDiscoveredPrinters([
        { name: 'AnyDesk Printer' }, { name: 'OneNote for Windows 10' },
        { name: 'OneNote (Desktop)' }, { name: 'POS-80' },
    ], [], [])
    assert.deepEqual(Array.from(devices, item => item.name), ['POS-80'])
})

test('a missing printer configuration leaves queued orders untouched', async t => {
    let nextCalls = 0
    const { context } = main(t)
    context.readConfig = () => ({ RESTAURANT_ID: 'r1', PRINTER_MODE: 'usb', PRINTER_NAME: '' })
    const channel = { on() { return this }, subscribe() { return this } }
    context.getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: {} } }) },
        channel: () => channel, removeChannel: async () => {} })
    context.recoverInterruptedJobs = async () => {}
    context.getNextJob = async () => { nextCalls++; return null }
    context.waitForPrinterWake = async worker => { worker.stopped = true }
    await context.startPrinterLoop()
    assert.equal(nextCalls, 0)
})

test('missing configuration gives an actionable error before manual reprint API calls', async t => {
    let calls = 0
    const { context } = main(t)
    context.readConfig = () => ({ RESTAURANT_ID: 'r1', PRINTER_MODE: 'usb', PRINTER_NAME: '' })
    context.printerApi = async () => { calls++; return {} }
    await assert.rejects(context.reprintOrder('order1'), /selecione.*impressora/i)
    assert.equal(calls, 0)
})

test('USB errors with uncertain output are never retried automatically', async t => {
    const { context } = main(t)
    context.mockExec = (_command, _options, callback) => callback(new Error('Spooler connection lost'))
    await assert.rejects(context.printUsb(Buffer.from('receipt'), { PRINTER_NAME: 'POS-80' }),
        error => error.printRetryable === false)
})

test('confirmed USB pre-send failures remain retryable', async t => {
    const { context } = main(t)
    context.mockExec = (_command, _options, callback) => callback(new Error('IMENU_PRINT_NOT_SENT: OpenPrinter failed'))
    await assert.rejects(context.printUsb(Buffer.from('receipt'), { PRINTER_NAME: 'POS-80' }),
        error => error.printRetryable === true)
})

test('USB failures capture bounded PowerShell details without changing retry safety', async t => {
    const { context, run } = main(t)
    const config = { PRINTER_NAME: 'POS-80' }
    context.mockExec = (_command, _options, callback) =>
        callback(Object.assign(new Error('Command failed: powershell'), { code: 1 }), 'spooler output', 'IMENU_PRINT_NOT_SENT: fila indisponível ' + 'x'.repeat(500))
    await assert.rejects(context.printUsb(Buffer.from('receipt'), config),
        error => error.printRetryable === true &&
            error.message.startsWith('PowerShell: v=1.4.4 code=1 signal=- killed=false timeout=false elapsed=') &&
            error.message.includes('stderr=IMENU_PRINT_NOT_SENT:') &&
            error.message.includes('stdout=spooler output') && error.message.length <= 400)

    context.mockExec = (_command, _options, callback) =>
        callback(Object.assign(new Error('Command failed: powershell'), { code: 1 }), '', 'WritePrinter failed')
    await assert.rejects(context.printUsb(Buffer.from('receipt'), config),
        error => error.printRetryable === false && error.message.includes('stderr=WritePrinter failed'))

    context.mockExec = (_command, _options, callback) =>
        callback(Object.assign(new Error('Command failed: powershell'), { code: 3221225477 }), '', '')
    await assert.rejects(context.printUsb(Buffer.from('receipt'), config),
        error => error.printRetryable === false && error.message.includes('code=3221225477') &&
            error.message.includes('stderr=-; stdout=-') && !error.message.includes('Command failed:'))

    // Simulate the configured exec timeout, without sleeping or killing a real process.
    run('Date.now = () => 0')
    context.mockExec = (_command, _options, callback) => {
        run('Date.now = () => 20000')
        callback(Object.assign(new Error('Command failed: powershell'), { killed: true, signal: 'SIGTERM' }), '', '')
    }
    await assert.rejects(context.printUsb(Buffer.from('receipt'), config),
        error => error.printRetryable === false && error.message.includes('signal=SIGTERM killed=true timeout=true elapsed=20000ms'))
})

test('printer configuration persists without changing receipt preferences or login', async t => {
    const { context, handlers } = main(t)
    context.saveConfig({ RESTAURANT_ID: 'r1', PRINTER_MODE: 'usb', PRINTER_NAME: 'POS-80',
        RECEIPT_PAPER_WIDTH: '80', RECEIPT_TITLE: 'Minha cozinha', PRINT_TWO_COPIES: true })
    context.startPrinterLoop = async () => {}
    await handlers['config:save'](null, { PRINTER_NAME: 'Outra impressora' })
    const config = context.readConfig()
    assert.equal(config.RESTAURANT_ID, 'r1')
    assert.equal(config.RECEIPT_PAPER_WIDTH, '80')
    assert.equal(config.RECEIPT_TITLE, 'Minha cozinha')
    assert.equal(config.PRINT_TWO_COPIES, true)
    assert.equal(config.PRINTER_NAME, 'Outra impressora')
})

test('interrupted configuration replacement keeps the previous valid file', t => {
    let failRename = false
    const { context } = main(t, { fs: { ...fs, renameSync: (...args) => {
        if (failRename) throw new Error('Replacement blocked')
        return fs.renameSync(...args)
    } } })
    context.saveConfig({ PRINTER_MODE: 'usb', PRINTER_NAME: 'POS-80' })
    failRename = true
    assert.throws(() => context.saveConfig({ PRINTER_NAME: 'Other' }), /Replacement blocked/)
    assert.equal(context.readConfig().PRINTER_NAME, 'POS-80')
})

test('the previous store keeps its receipt, printer and encrypted session after a second login', async t => {
    const { context, handlers, dir } = main(t)
    const primary = { RESTAURANT_ID: 'store-a', PRINTER_NAME: 'Cozinha', PRINT_TWO_COPIES: true, RECEIPT_TITLE: 'A' }
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(primary))
    const legacyPath = path.join(dir, 'auth-session.json')
    fs.writeFileSync(legacyPath, JSON.stringify({
        key: 'sb-mjogdsnxbwhbqcoijrwt-auth-token', encrypted: true, value: Buffer.from('session A').toString('base64'),
    }))
    context.getSupabase = id => ({ auth: { setSession: async ({ access_token }) => {
        context.createAuthStorage(id).setItem('key B', access_token)
        return { error: null }
    } } })
    const lookup = {
        select() { return this }, eq() { return this }, limit() { return this },
        single: async () => ({ data: { id: 'store-b', name: 'Loja B' } }),
    }
    await context.saveRestaurantForUser({ from: () => lookup }, {
        user: { id: 'user-b' }, access_token: 'session B', refresh_token: 'token B',
    })
    context.startPrinterLoop = async () => {}
    assert.equal(context.readConfig().RESTAURANT_ID, 'store-b')
    assert.equal(context.readConfig().PRINTER_NAME, '')
    assert.equal(context.readConfig().PRINT_TWO_COPIES, false)
    await handlers['config:save'](null, { PRINTER_NAME: 'Balcão' }, 'store-b')
    await handlers['accounts:switch'](null, 'store-a')
    assert.equal(context.readConfig().PRINTER_NAME, 'Cozinha')
    assert.equal(context.readConfig().RECEIPT_TITLE, 'A')
    assert.equal(context.readConfig('store-b').PRINTER_NAME, 'Balcão')
    assert.equal(context.createAuthStorage('store-a').getItem('sb-mjogdsnxbwhbqcoijrwt-auth-token-store-a'), 'session A')
    assert.equal(context.createAuthStorage('store-b').getItem('key B'), 'session B')
    assert.equal(fs.existsSync(legacyPath), false)
})

test('switching the sidebar account keeps both queues bound to their own printers', async t => {
    const { context, handlers } = main(t)
    context.saveConfig({ RESTAURANT_ID: 'store-a', PRINTER_NAME: 'Cozinha' })
    context.saveConfig({ RESTAURANT_ID: 'store-b', PRINTER_NAME: 'Balcão' })
    const channel = { on() { return this }, subscribe() { return this } }
    context.getSupabase = () => ({
        auth: { getSession: async () => ({ data: { session: {} } }) },
        channel: () => channel, removeChannel: async () => {},
    })
    const routes = []
    const claims = []
    context.recoverInterruptedJobs = async () => {}
    context.checkPrinterAvailability = async () => {}
    context.getNextJob = async id => ({ id: 'job-' + id, order_id: 'order-' + id })
    context.buildConfiguredReceipts = async () => ['receipt']
    context.claimJob = async (id, job) => { claims.push([id, job]); return true }
    context.printConfiguredCopies = async (_receipt, config) => routes.push(config.PRINTER_NAME)
    context.updateJob = async () => {}
    context.waitForPrinterWake = async worker => { worker.stopped = true }
    const first = context.startPrinterLoop('store-a')
    await handlers['accounts:switch'](null, 'store-b')
    await Promise.all([first, context.startPrinterLoop('store-b')])
    assert.deepEqual(claims.sort(), [['store-a', 'job-store-a'], ['store-b', 'job-store-b']])
    assert.deepEqual(routes.sort(), ['Balcão', 'Cozinha'])
})

test('account avatars resolve storage filenames, persist per account and refresh only changed images', async t => {
    const { context, handlers } = main(t)
    context.saveConfig({ RESTAURANT_ID: 'store-a', RESTAURANT_LOGO_URL: 'a.webp' })
    context.saveConfig({ RESTAURANT_ID: 'store-b', RESTAURANT_LOGO_URL: '' })
    const sources = { 'store-a': 'a.webp', 'store-b': 'b.webp' }
    let queries = 0
    const downloads = []
    context.getSupabase = id => ({
        from: () => ({ select: () => ({ eq: () => ({ single: async () => {
            queries++
            return { data: { logo_url: sources[id] } }
        } }) }) }),
        storage: { from: bucket => ({ download: async source => {
            assert.equal(bucket, 'restaurant-logos')
            downloads.push(source)
            return { data: new Blob([source], { type: 'image/webp' }) }
        } }) },
    })
    const accounts = await handlers['accounts:list']()
    assert.equal(accounts.find(account => account.id === 'store-a').avatar, 'data:image/webp;base64,' + Buffer.from('a.webp').toString('base64'))
    assert.equal(accounts.find(account => account.id === 'store-b').avatar, 'data:image/webp;base64,' + Buffer.from('b.webp').toString('base64'))
    await handlers['accounts:list']()
    assert.equal(queries, 2)
    assert.deepEqual(downloads.sort(), ['a.webp', 'b.webp'])
    context.saveConfig({ ...context.readConfig('store-a'), RESTAURANT_AVATAR_CHECKED_AT: 0 })
    await handlers['accounts:list']()
    assert.equal(queries, 3)
    assert.equal(downloads.length, 2)
    sources['store-a'] = 'new.webp'
    context.saveConfig({ ...context.readConfig('store-a'), RESTAURANT_AVATAR_CHECKED_AT: 0 })
    await handlers['accounts:list']()
    assert.equal(downloads.at(-1), 'new.webp')
    assert.equal(context.readConfig('store-a').RESTAURANT_AVATAR_SOURCE, 'new.webp')
    assert.equal(context.readConfig('store-b').RESTAURANT_AVATAR_SOURCE, 'b.webp')
})

test('manual printing requires claiming the selected order and marks uncertain output failed', async t => {
    const { context } = main(t)
    context.saveConfig({ RESTAURANT_ID: 'store-a', PRINTER_NAME: 'Cozinha' })
    context.checkPrinterAvailability = async () => {}
    context.getNextJob = async (id, order) => {
        assert.equal(id, 'store-a')
        assert.equal(order, 'selected-order')
        return { id: 'job', order_id: order }
    }
    context.buildConfiguredReceipts = async () => ['receipt']
    context.claimJob = async () => false
    context.printConfiguredCopies = async () => assert.fail('an unclaimed job cannot send output')
    await assert.rejects(context.reprintOrder('selected-order', 'store-a', true), /não está mais aguardando/)

    context.claimJob = async (id, job, attempt, order) => {
        assert.deepEqual([id, job, attempt, order], ['store-a', 'job', 1, 'selected-order'])
        return true
    }
    context.printConfiguredCopies = async () => { throw context.createOperationError('Conexão interrompida', false) }
    context.updateJob = async (id, job, patch) => {
        assert.deepEqual([id, job, patch.status], ['store-a', 'job', 'failed'])
    }
    await assert.rejects(context.reprintOrder('selected-order', 'store-a', true), /interrompida/)
})

test('a disconnected saved USB route resumes unchanged when the device returns', async t => {
    let nextCalls = 0
    let scans = 0
    let pauses = 0
    const config = { RESTAURANT_ID: 'r1', PRINTER_MODE: 'usb', PRINTER_NAME: 'Minha POS-80' }
    const { context } = main(t)
    context.readConfig = () => config
    context.listWindowsPrinters = async () => ++scans === 1
        ? [{ name: 'Other printer' }] : [{ name: config.PRINTER_NAME }]
    const channel = { on() { return this }, subscribe() { return this } }
    context.getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: {} } }) },
        channel: () => channel, removeChannel: async () => {} })
    context.recoverInterruptedJobs = async () => {}
    context.waitForPrinterWake = async worker => { if (++pauses > 1) worker.stopped = true }
    context.getNextJob = async () => { nextCalls++; return null }
    await context.startPrinterLoop()
    assert.equal(scans, 2)
    assert.equal(nextCalls, 1)
    assert.equal(config.PRINTER_NAME, 'Minha POS-80')
})

test('saved routes remain usable when Windows enumeration is unavailable', async t => {
    const { context } = main(t)
    context.listWindowsPrinters = async () => []
    await context.checkPrinterAvailability({ PRINTER_MODE: 'usb', PRINTER_NAME: 'Existing printer' })
})

test('missing Bluetooth port is detected without substituting a different port', async t => {
    const { context } = main(t)
    context.listComPorts = async () => [{ path: 'COM9' }]
    await assert.rejects(context.checkPrinterAvailability({ PRINTER_MODE: 'bluetooth', PRINTER_COM_PORT: 'COM7' }),
        error => error.printerUnavailable === true)
})

test('a second-copy failure never retries a receipt that may already have printed', async t => {
    const { context } = main(t)
    let copies = 0
    context.sleep = async () => {}
    context.printRaw = async () => { if (++copies === 2) throw context.createOperationError('Connection lost', true) }
    await assert.rejects(context.printConfiguredCopies(['receipt 1', 'receipt 2'], { PRINT_TWO_COPIES: true }),
        error => error.printRetryable === false)
    assert.equal(copies, 2)
})

test('availability checks reuse a recent scan and rescan a changed route', async t => {
    const { context } = main(t)
    let scans = 0
    context.listWindowsPrinters = async () => { scans++; return [{ name: 'POS-80' }, { name: 'Other' }] }
    await context.checkPrinterAvailability({ PRINTER_MODE: 'usb', PRINTER_NAME: 'POS-80' })
    await context.checkPrinterAvailability({ PRINTER_MODE: 'usb', PRINTER_NAME: 'POS-80' })
    assert.equal(scans, 1)
    await context.checkPrinterAvailability({ PRINTER_MODE: 'usb', PRINTER_NAME: 'Other' })
    assert.equal(scans, 2)
})

const driverConfig = {
    PRINTER_MODE: 'usb', PRINTER_RENDER_MODE: 'windows', PRINTER_NAME: 'LABEL',
    WINDOWS_PAPER_WIDTH_MM: 100, WINDOWS_PAPER_HEIGHT_MM: 50, WINDOWS_MARGIN_MM: 2,
}

function windowsDriver(t, options = {}) {
    const windows = []
    const outputs = []
    class PrintWindow extends EventEmitter {
        constructor(settings) {
            super()
            this.settings = settings
            this.destroyed = false
            this.webContents = new EventEmitter()
            this.webContents.getPrintersAsync = async () => options.printers || [{ name: 'LABEL' }]
            this.webContents.executeJavaScript = async () => true
            this.webContents.print = (settings, callback) => {
                outputs.push({ settings, html: this.html })
                if (options.print) options.print(this, callback)
                else callback(true)
            }
            windows.push(this)
        }
        async loadURL(url) {
            this.html = decodeURIComponent(url.split(',').slice(1).join(','))
            if (options.loadError) throw new Error('Loading failed')
        }
        isDestroyed() { return this.destroyed }
        destroy() { this.destroyed = true; this.emit('closed') }
    }
    const fixture = main(t, { BrowserWindow: PrintWindow })
    fixture.context.sleep = async () => {}
    fixture.context.printRaw = () => assert.fail('Driver mode must never send RAW output')
    return { ...fixture, windows, outputs }
}

test('driver settings default to ESC/POS without changing saved printers', t => {
    const { context } = main(t)
    context.saveConfig({ PRINTER_MODE: 'usb', PRINTER_NAME: 'POS-80', RECEIPT_TITLE: 'Cozinha' })
    const config = context.readConfig()
    assert.equal(config.PRINTER_RENDER_MODE, 'escpos')
    assert.equal(config.PRINTER_NAME, 'POS-80')
    assert.equal(config.RECEIPT_TITLE, 'Cozinha')
})

test('driver mode validates paper geometry and requires a named Windows queue', t => {
    const { context } = main(t)
    for (const patch of [{ WINDOWS_PAPER_WIDTH_MM: 0 }, { WINDOWS_PAPER_HEIGHT_MM: NaN },
        { WINDOWS_MARGIN_MM: -1 }, { WINDOWS_PAPER_WIDTH_MM: 20, WINDOWS_MARGIN_MM: 10 },
        { PRINTER_MODE: 'bluetooth' }, { PRINTER_NAME: '' }]) {
        assert.throws(() => context.validatePrinterConfiguration({ ...driverConfig, ...patch }),
            error => error.printerUnavailable === true)
    }
})

test('driver test renders Unicode safely and submits once to the exact Windows queue', async t => {
    const { context, windows, outputs } = windowsDriver(t)
    const receipt = context.renderWindowsReceipt(context.printerStart() + 'Açaí <img src=x onerror=alert(1)>\n', driverConfig)
    await context.printConfiguredCopies(receipt, driverConfig)
    assert.equal(outputs.length, 1)
    const { settings, html } = outputs[0]
    assert.equal(settings.silent, true)
    assert.equal(settings.deviceName, 'LABEL')
    assert.equal(settings.copies, 1)
    assert.equal(settings.pageSize.width, 100000)
    assert.equal(settings.pageSize.height, 50000)
    assert.match(html, /Açaí &lt;img src=x onerror=alert\(1\)&gt;/)
    assert.doesNotMatch(html, /<script|\x1b|\x1d/)
    assert.equal(windows[0].settings.show, false)
    assert.equal(windows[0].settings.webPreferences.nodeIntegration, false)
    assert.equal(windows[0].destroyed, true)
})

test('driver mode never falls back to the default printer when the selected queue is missing', async t => {
    const { context, windows, outputs } = windowsDriver(t, { printers: [{ name: 'Other' }] })
    await assert.rejects(context.testPrint(driverConfig), error => error.printRetryable === true)
    assert.equal(outputs.length, 0)
    assert.equal(windows[0].destroyed, true)
})

test('driver rendering failures are retryable before submission and clean up the hidden window', async t => {
    const { context, windows, outputs } = windowsDriver(t, { loadError: true })
    await assert.rejects(context.testPrint(driverConfig), error => error.printRetryable === true)
    assert.equal(outputs.length, 0)
    assert.equal(windows[0].destroyed, true)
})

for (const failure of ['callback', 'timeout', 'crash']) {
    test(`driver ${failure} after submission never causes an automatic retry`, async t => {
        const { context, windows, outputs, run } = windowsDriver(t, {
            print(window, callback) {
                if (failure === 'callback') callback(false, 'Print job failed')
                if (failure === 'crash') window.webContents.emit('render-process-gone')
            },
        })
        if (failure === 'timeout') {
            context.setTimeout = (fn, ms) => setTimeout(fn, Math.min(ms, 15))
        }
        await assert.rejects(context.testPrint(driverConfig), error =>
            error.printRetryable === false && /Confira o papel/.test(error.message))
        assert.equal(outputs.length, 1)
        assert.equal(windows[0].destroyed, true)
        assert.equal(run('activePrintOperations'), 0)
    })
}

test('driver two-copy printing preserves separate receipt settings and never retries a partial pair', async t => {
    const { context, outputs } = windowsDriver(t, {
        print(_window, callback) { callback(outputs.length === 1, 'Second copy failed') },
    })
    const first = context.renderWindowsReceipt('COZINHA\n', driverConfig, 1)
    const second = context.renderWindowsReceipt('ENTREGA\n', driverConfig, 2)
    await assert.rejects(context.printConfiguredCopies([first, second], { ...driverConfig, PRINT_TWO_COPIES: true }),
        error => error.printRetryable === false)
    assert.equal(outputs.length, 2)
    assert.match(outputs[0].html, /COZINHA/)
    assert.match(outputs[1].html, /ENTREGA/)
})

test('actual order rendering preserves totals, observations, accents and per-copy visibility in both modes', async t => {
    const { context } = main(t)
    const data = {
        order: { display_id: 123, customer_name: 'João', customer_address: 'Rua Açúcar, 20',
            created_at: '2026-11-06T12:00:00Z', subtotal_cents: 2500, total_cents: 2500, payment_method: 'pix' },
        items: [{ id: 'i1', quantity: 1, name: 'Açaí', total_cents: 2500, observation: 'Sem açúcar' }],
        subitems: [{ order_item_id: 'i1', name: 'Morango', quantity: 1, price_cents: 0 }],
    }
    const config = { ...driverConfig, RECEIPT_TITLE: 'COZINHA', RECEIPT_2_TITLE: 'ENTREGA', RECEIPT_2_SHOW_OBSERVATIONS: false }
    const first = await context.buildReceipt(null, 'o1', config, 1, data)
    const second = await context.buildReceipt(null, 'o1', config, 2, data)
    for (const text of ['PEDIDO #123', 'João', 'Açaí', 'Morango', 'Sem açúcar', 'R$ 25,00', 'TOTAL']) {
        assert.ok(first.html.includes(text), text)
    }
    assert.match(second.html, /ENTREGA/)
    assert.doesNotMatch(second.html, /Sem açúcar/)
    const raw = await context.buildReceipt(null, 'o1', { ...config, PRINTER_RENDER_MODE: 'escpos' }, 1, data)
    assert.equal(typeof raw, 'string')
    assert.ok(raw.startsWith(context.printerStart()))
    assert.ok(raw.includes('Açaí'))
})

test('driver receipts reuse each copy’s configured logo without exposing local file paths', t => {
    const { context } = main(t)
    context.loadMonochromeReceiptLogo = (imagePath, size) => ({
        width: size === 'small' ? 80 : 160,
        previewDataUrl: 'data:image/png;base64,' + Buffer.from(imagePath).toString('base64'),
    })
    const config = { ...driverConfig, RECEIPT_SHOW_LOGO: true, RECEIPT_LOGO_PATH: 'C:\\logo.png',
        RECEIPT_2_LOGO_PATH: 'C:\\logo2.png', RECEIPT_2_LOGO_POSITION: 'bottom', RECEIPT_2_LOGO_SIZE: 'small' }
    const first = context.renderWindowsReceipt('FIRST\n', config, 1).html
    const second = context.renderWindowsReceipt('SECOND\n', config, 2).html
    assert.ok(first.indexOf('<img') < first.indexOf('FIRST'))
    assert.ok(second.indexOf('<img') > second.indexOf('SECOND'))
    assert.match(second, /width:10mm/)
    assert.doesNotMatch(first + second, /C:\\/)
})

function decodePortableReceipt(bytes) {
    const lines = []
    const logoBands = []
    const currentLine = []
    let style = 0
    let spacing = null
    for (let offset = 0; offset < bytes.length;) {
        const byte = bytes[offset++]
        if (byte === 0x0a) {
            lines.push({ text: iconv.decode(Buffer.from(currentLine), 'cp850'), style })
            currentLine.length = 0
        } else if (byte === 0x1b) {
            const command = bytes[offset++]
            switch (command) {
                case 0x40: break
                case 0x74: assert.equal(bytes[offset++], 2); break
                case 0x21: style = bytes[offset++]; break
                case 0x32: spacing = null; break
                case 0x33: spacing = bytes[offset++]; break
                case 0x2a: {
                    assert.equal(spacing, 24)
                    assert.equal(bytes[offset++], 33)
                    const columns = bytes.readUInt16LE(offset)
                    offset += 2
                    logoBands.push(bytes.subarray(offset, offset + columns * 3))
                    offset += columns * 3
                    assert.equal(bytes[offset++], 0x0a)
                    break
                }
                case 0x64:
                    assert.equal(currentLine.length, 0)
                    assert.equal(bytes[offset++], 4)
                    assert.equal(offset, bytes.length)
                    return { lines, logoBands }
                default: assert.fail('Unexpected ESC/POS command: ' + command)
            }
        } else {
            currentLine.push(byte)
        }
    }
    assert.fail('Receipt must end with paper feed')
}

const portableOrder = {
    order: {
        display_id: 9, is_delivery: 'retirada', customer_name: 'João',
        created_at: '2026-11-27T14:51:00Z', subtotal_cents: 2000, total_cents: 2000,
        payment_method: 'Débito (Na retirada)',
    },
    items: [{ id: 'i1', quantity: 1, name: 'Pão de Alho com Linguiça', total_cents: 2000 }],
    subitems: [],
}

test('portable ESC/POS renders two accented and formatted copies on 58 mm', async t => {
    const columns = 32
    const { context } = main(t)
    context.loadMonochromeReceiptLogo = () => {
        const bitmap = Buffer.alloc(9 * 25 * 4, 255)
        bitmap[0] = 0
        bitmap[((24 * 9) + 8) * 4] = 0
        return { width: 9, height: 25, bitmap }
    }
    const config = {
        PRINTER_MODE: 'usb', PRINTER_NAME: 'Lintian LT8350', PRINTER_RENDER_MODE: 'escpos',
        RECEIPT_PAPER_WIDTH: '58', RECEIPT_FOOTER_TEXT: 'Pão & Alho',
        PRINT_TWO_COPIES: true, RECEIPT_TITLE: 'COZINHA', RECEIPT_2_TITLE: 'ENTREGA',
        RECEIPT_SHOW_LOGO: true, RECEIPT_LOGO_PATH: 'receipt-logo.png',
        RECEIPT_2_LOGO_POSITION: 'bottom',
    }
    context.printerApi = async () => portableOrder
    context.sleep = async () => {}
    const sent = []
    context.printUsb = async bytes => { sent.push(bytes) }
    await context.printConfiguredCopies(await context.buildConfiguredReceipts(null, 'o1', config), config)
    assert.equal(sent.length, 2)

    for (const [index, bytes] of sent.entries()) {
        const logoOffset = bytes.indexOf(Buffer.from([0x1b, 0x2a, 33]))
        assert.ok(index === 0 ? logoOffset < bytes.indexOf('COZINHA') : logoOffset > bytes.indexOf('11:51'))
        const { lines, logoBands } = decodePortableReceipt(bytes)
        const title = index === 0 ? 'COZINHA' : 'ENTREGA'
        assert.deepEqual(lines[0], { text: ' '.repeat(Math.floor((columns - title.length) / 2)) + title, style: 0x08 })
        assert.deepEqual(lines[1], { text: '', style: 0x08 })
        assert.deepEqual(lines[2], { text: ' '.repeat(Math.floor((columns / 2 - 9) / 2)) + 'PEDIDO #9', style: 0x38 })
        assert.ok(lines.some(line => line.text === 'João' && line.style === 0x18))
        assert.ok(lines.some(line => line.text.startsWith('1x Pão de Alho com Linguiça') && line.style === 0x18))
        assert.ok(lines.some(line => line.text.trimStart() === '27/11/2026 às 11:51'))
        for (const label of ['Subtotal', 'Débito (Na retirada)']) {
            const line = lines.find(line => line.text.startsWith(label))
            assert.equal(line.text.length, columns - 1)
            assert.ok(line.text.endsWith('R$ 20,00'))
        }
        const left = Math.floor((columns * 12 - 9) / 2)
        assert.equal(logoBands.length, 2)
        assert.equal(logoBands[0][left * 3], 0x80)
        assert.equal(logoBands[1][(left + 8) * 3], 0x80)
    }
})

test('portable ESC/POS is limited to the selected printer’s reported identity', async t => {
    const { context } = main(t)
    context.listWindowsPrinters = async () => [
        { name: 'Receipt 58', driverName: 'Lintian LT-8350' },
        { name: 'Receipt 80', driverName: 'Generic Thermal' },
    ]
    const config = { PRINTER_MODE: 'usb', PRINTER_NAME: 'Receipt 58', PRINTER_RENDER_MODE: 'escpos' }
    await context.checkPrinterAvailability(config)
    assert.ok(Buffer.isBuffer(await context.buildReceipt(null, 'o1', config, 1, portableOrder)))

    const other = { ...config, PRINTER_NAME: 'Receipt 80' }
    const receipt = await context.buildReceipt(null, 'o1', other, 1, portableOrder)
    assert.equal(typeof receipt, 'string')
    assert.ok(receipt.startsWith(context.printerStart()))
    assert.ok(context.encodePrinterData(receipt).includes('Pao de Alho com Linguica'))
    assert.ok(context.encodePrinterData(receipt).includes(Buffer.from([0x1d, 0x56, 0x41, 0x10])))

    const paper80 = { ...config, RECEIPT_PAPER_WIDTH: '80' }
    assert.equal(
        await context.buildReceipt(null, 'o1', paper80, 1, portableOrder),
        await context.buildReceipt(null, 'o1', { ...paper80, PRINTER_NAME: other.PRINTER_NAME }, 1, portableOrder)
    )

    context.listComPorts = async () => [{ path: 'COM7', friendlyName: 'LT8350' }, { path: 'COM8' }]
    const bluetooth = { PRINTER_MODE: 'bluetooth', PRINTER_COM_PORT: 'COM7' }
    await context.checkPrinterAvailability(bluetooth)
    assert.ok(context.usesPortableEscPos(bluetooth))
    assert.ok(!context.usesPortableEscPos({ ...bluetooth, PRINTER_COM_PORT: 'COM8' }))
})

test('portable ESC/POS preserves the configured gaps between sections', async t => {
    const { context } = main(t)
    const config = { PRINTER_MODE: 'usb', PRINTER_NAME: 'Lintian', RECEIPT_TITLE: 'COZINHA' }
    for (const [spacing, blankLines] of [['compact', 0], ['normal', 1], ['spacious', 2]]) {
        const receipt = await context.buildReceipt(null, 'o1', { ...config, RECEIPT_SPACING: spacing }, 1, portableOrder)
        const { lines } = decodePortableReceipt(receipt)
        assert.equal(lines.findIndex(line => line.text.includes('PEDIDO')), blankLines + 1)
    }
})




function cashChangeOrder(observations, payment_method = 'dinheiro') {
    return {
        order: { display_id: 122, created_at: '2026-12-03T20:28:00Z', subtotal_cents: 8940,
            total_cents: 8940, payment_method, is_delivery: 'entrega' },
        items: observations.map((observation, index) => ({ id: 'item-' + index,
            quantity: 1, name: 'Lanche', total_cents: 8940, observation })),
        subitems: [],
    }
}

test('custom section order keeps item details and cash change together on all transports', async t => {
    const { context } = main(t)
    const data = cashChangeOrder(['Sem cebola\nTroco para: R$ 100', 'Sem gelo'])
    Object.assign(data.order, { customer_name: 'Maria', customer_address: 'Rua Azul', customer_phone: '99999' })
    data.subitems.push({ order_item_id: 'item-0', name: 'Bacon', quantity: 1 })
    const config = {
        ...driverConfig, RECEIPT_FOOTER_TEXT: 'Obrigado',
        RECEIPT_SECTION_ORDER: ['ORDER_TIME', 'ADDRESS', 'PAYMENT', 'ITEMS', 'FOOTER',
            'CUSTOMER_PHONE', 'ORDER_NUMBER', 'TOTALS', 'CUSTOMER_NAME'],
    }
    const raw = { ...config, PRINTER_RENDER_MODE: 'escpos' }
    const windows = await context.buildReceipt(null, 'o1', config, 1, data)
    const generic = await context.buildReceipt(null, 'o1', raw, 1, data, false)
    const portable = await context.buildReceipt(null, 'o1', raw, 1, data, true)
    for (const output of [windows.html, generic, decodePortableReceipt(portable).lines.map(line => line.text).join('\n')]) {
        let offset = 0
        for (const label of ['03/12/2026', 'Rua Azul', 'Dinheiro', 'Troco:', 'Lanche', 'Bacon',
            'Sem cebola', 'Lanche', 'Sem gelo', 'Obrigado', '99999', 'PEDIDO #122', 'TOTAL', 'Maria']) {
            const index = output.indexOf(label, offset)
            assert.ok(index >= offset, `missing or misplaced ${label}`)
            offset = index + label.length
        }
        assert.equal(output.match(/Troco:/g).length, 1)
    }
})

test('each copy respects its own order, visibility and scheduled table details', async t => {
    const { context } = main(t)
    const data = { ...portableOrder, order: { ...portableOrder.order, is_delivery: 'mesa',
        table_name_snapshot: 'Mesa Azul', scheduled_for: '2026-11-27T17:00:00Z' } }
    const order = require('./receipt-order.js')()
    const config = { RECEIPT_SECTION_ORDER: order, RECEIPT_2_SECTION_ORDER: [...order].reverse(),
        RECEIPT_2_SHOW_ORDER_NUMBER: false, RECEIPT_2_SHOW_TOTALS: false }
    const first = await context.buildReceipt(null, 'o1', config, 1, data, false)
    const second = await context.buildReceipt(null, 'o1', config, 2, data, false)
    assert.match(first, /PEDIDO #9.*AGENDADO.*Mesa Azul.*João.*Linguiça.*TOTAL.*11:51/s)
    assert.match(second, /11:51.*Linguiça.*João.*AGENDADO.*Mesa Azul/s)
    assert.doesNotMatch(second, /PEDIDO|TOTAL|Débito/)
})

test('invalid section orders fall back to the complete legacy layout', async t => {
    const { context } = main(t)
    const build = config => context.buildReceipt(null, 'o1', config, 1, portableOrder, false)
    const legacy = await build({})
    const keys = require('./receipt-order.js')()
    for (const order of [null, 'ITEMS', [], keys.slice(1), [...keys.slice(1), 'ITEMS'],
        [...keys.slice(1), 'unknown'], [...keys, 'ITEMS']]) {
        assert.equal(await build({ RECEIPT_SECTION_ORDER: order }), legacy)
    }
})

test('cash change moves to the payment footer in Windows, ESC/POS and portable output', async t => {
    const { context } = main(t)
    const data = cashChangeOrder(['Sem cebola\nTroco para: R$ 100', 'Troco para: R$ 100,00\nSem gelo'])
    const before = JSON.stringify(data)
    const config = { ...driverConfig, RECEIPT_PAPER_WIDTH: '58' }
    const windows = await context.buildReceipt(null, 'o1', config, 1, data)
    const raw = await context.buildReceipt(null, 'o1', { ...config, PRINTER_RENDER_MODE: 'escpos', PRINTER_NAME: 'Generic' }, 1, data, false)
    const portable = await context.buildReceipt(null, 'o1', { ...config, PRINTER_RENDER_MODE: 'escpos', PRINTER_NAME: 'Lintian' }, 1, data, true)
    for (const output of [windows.html, raw, decodePortableReceipt(portable).lines.map(line => line.text).join('\n')]) {
        assert.match(output, /Sem cebola/)
        assert.match(output, /Sem gelo/)
        assert.doesNotMatch(output, /OBS: Troco/)
        const changeLine = 'Troco: R$10,60 (para R$100,00)'
        assert.equal((output.match(/Troco:/g) || []).length, 1)
        assert.doesNotMatch(output, /Troco para:|Troco a devolver:/)
        assert.ok(output.indexOf('TOTAL') < output.indexOf(changeLine))
        assert.ok(output.indexOf('Dinheiro') < output.indexOf(changeLine))
        assert.ok(output.includes(changeLine))
        assert.ok(changeLine.length <= 31, 'fits the standard 58 mm portable receipt')
    }
    assert.equal(JSON.stringify(data), before)
})

test('cash change follows each copy payment visibility independently of observations', async t => {
    const { context } = main(t)
    const data = cashChangeOrder(['Sem cebola\nTroco para: R$ 100'])
    const config = { ...driverConfig, RECEIPT_SHOW_OBSERVATIONS: false,
        RECEIPT_2_SHOW_PAYMENT: false, RECEIPT_2_SHOW_OBSERVATIONS: true }
    const first = (await context.buildReceipt(null, 'o1', config, 1, data)).html
    const second = (await context.buildReceipt(null, 'o1', config, 2, data)).html
    assert.ok(first.includes('Troco: R$10,60 (para R$100,00)'))
    assert.doesNotMatch(first, /Sem cebola/)
    assert.match(second, /Sem cebola/)
    assert.match(second, /Troco para: R\$ 100/)
    assert.doesNotMatch(second, /Troco:/)
})

test('noncash, malformed, insufficient and conflicting change notes remain observations', async t => {
    const { context } = main(t)
    for (const [notes, method] of [
        [['Troco para: R$ 100'], 'pix'],
        [['Troco para: R$ .'], 'dinheiro'],
        [['Troco para: R$ 50'], 'dinheiro'],
        [['Troco para: R$ 100', 'Troco para: R$ 200'], 'dinheiro'],
        [['Sem cebola; Troco para: R$ 100'], 'dinheiro'],
    ]) {
        const data = cashChangeOrder(notes, method)
        const { html } = await context.buildReceipt(null, 'o1', driverConfig, 1, data)
        for (const note of notes) assert.ok(html.includes(note), note)
        assert.doesNotMatch(html, /Troco:/)
    }
})

test('cash change handles Brazilian thousands, decimal dots and exact cash amounts', t => {
    const { context } = main(t)
    for (const [amount, expected] of [['1.000,50', 100050], ['100.25', 10025], ['89,40', 8940]]) {
        const item = { observation: 'Troco para: R$ ' + amount }
        const result = context.extractReceiptCashChange([item], 8940)
        assert.equal(result.tenderedCents, expected)
        assert.equal(result.observations.get(item), '')
    }
})

const publicConnection = { supabaseUrl: 'https://example.org', supabaseAnonKey: 'sb_publishable_test' }

test('first launch recovers after the initial timeout and caches only validated settings', async t => {
    const { context, dir, run } = main(t, {
        requestJson: () => new Promise(() => {}),
        setTimeout: fn => setTimeout(fn, 1),
        electronNet: { fetch: async (url, options) => {
            assert.equal(url, run('PRINTER_CONFIG_URL'))
            assert.equal(options.credentials, 'omit')
            assert.ok(options.signal instanceof AbortSignal)
            return { status: 200, json: async () => ({ ...publicConnection,
                updates: { forceUpdate: true, minimumVersion: '2.0.0', latestVersion: '2.0.0' } }) }
        } },
    })
    assert.equal(await context.initializePrinterConnection(), true)
    assert.equal(context.requiredPrinterUpdate(), true)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'connection-config.json'))), publicConnection)
})

test('offline launch preserves valid cached configuration without waiting for another request', async t => {
    const { context, dir, run } = main(t, {
        requestJson: async () => { throw new Error('ENOTFOUND') },
    })
    fs.writeFileSync(path.join(dir, 'connection-config.json'), JSON.stringify(publicConnection))
    assert.equal(await context.initializePrinterConnection(), true)
    assert.equal(run('connectionConfig.supabaseUrl'), publicConnection.supabaseUrl)
})

test('bad cache and HTTP failure allow retry without restarting', async t => {
    let requests = 0
    let prompts = 0
    const { context, dir } = main(t, {
        requestJson: async () => ++requests === 1 ? null : publicConnection,
        electronNet: { fetch: async () => ({ status: 503 }) },
        dialog: { showMessageBox: async options => {
            assert.match(options.detail, /HTTP 503/)
            assert.equal(options.cancelId, 1)
            assert.equal(++prompts, 1)
            return { response: 0 }
        } },
    })
    fs.writeFileSync(path.join(dir, 'connection-config.json'), '{')
    assert.equal(await context.initializePrinterConnection(), true)
    assert.equal(requests, 2)
    assert.equal(prompts, 1)
})

test('invalid fallback cannot start the app or write cache and Exit stops retrying', async t => {
    const { context, dir, run } = main(t, {
        requestJson: async () => { throw new Error('ECONNRESET') },
        electronNet: { fetch: async () => ({ status: 200, json: async () => ({
            ...publicConnection, supabaseAnonKey: 'invalid',
        }) }) },
        dialog: { showMessageBox: async () => ({ response: 1 }) },
    })
    assert.equal(await context.initializePrinterConnection(), false)
    assert.equal(run('connectionConfig'), null)
    assert.equal(fs.existsSync(path.join(dir, 'connection-config.json')), false)
})

test('copy includes both startup failures and version without secrets or an automatic retry', async t => {
    let copied
    let requests = 0
    const dialogs = []
    const { context } = main(t, {
        requestJson: async () => {
            if (++requests > 1) return publicConnection
            throw Object.assign(new Error('getaddrinfo ENOTFOUND private.host'), { code: 'ENOTFOUND' })
        },
        electronNet: { fetch: async () => { throw Error('net::ERR_CERT_DATE_INVALID at https://private.host/?key=secret') } },
        clipboard: { writeText: text => { copied = text } },
        dialog: { showMessageBox: async options => {
            dialogs.push(options)
            assert.equal(requests, 1)
            return { response: dialogs.length === 1 ? options.buttons.indexOf('Copiar diagnóstico') : 0 }
        } },
    })
    assert.equal(await context.initializePrinterConnection(), true)
    assert.equal(requests, 2)
    assert.equal(dialogs.length, 2)
    assert.match(dialogs[1].detail, /Diagnóstico copiado/)
    for (const text of [dialogs[0].detail, copied]) {
        assert.match(text, /iMenu Impressora 1\.4\.4/)
        assert.match(text, /DNS \(ENOTFOUND\)\n.*TLS \(ERR_CERT_DATE_INVALID\)/)
        assert.doesNotMatch(text, /private|secret|https:/)
    }
})

test('diagnostics distinguish timeout, HTTP, invalid configuration, JSON and unknown errors', t => {
    const { context } = main(t)
    const describe = context.describeConfigFailure
    assert.match(describe(Error('Tempo limite ao buscar configuração da impressora.')), /ETIMEDOUT/)
    assert.match(describe({ name: 'TimeoutError' }), /ETIMEDOUT/)
    assert.match(describe(Error('Falha ao verificar atualização (HTTP 502).')), /HTTP 502/)
    assert.match(describe(Error('Configuração pública inválida.')), /INVALID_CONFIG/)
    assert.match(describe(SyntaxError('private response')), /JSON inválido/)
    assert.match(describe({ cause: { code: 'ECONNRESET' } }), /ECONNRESET/)
    assert.equal(describe(Error('private response')), 'Falha sem código informado')
})

test('clipboard failure leaves the same diagnosis available and allows exit', async t => {
    let prompts = 0
    const { context } = main(t, {
        clipboard: { writeText: () => { throw Error('busy') } },
        dialog: { showMessageBox: async options => {
            if (++prompts === 1) return { response: 2 }
            assert.match(options.detail, /ENOTFOUND/)
            assert.match(options.detail, /Não foi possível copiar/)
            return { response: options.cancelId }
        } },
    })
    assert.equal(await context.retryPrinterConnection('ENOTFOUND', 'HTTP 503'), false)
    assert.equal(prompts, 2)
})

test('different printer routes send independently and resume only a known unsent copy', async t => {
    const { context } = main(t)
    const config = { RESTAURANT_ID: 'store', PRINTER_MODE: 'usb', PRINTER_NAME: 'Caixa',
        PRINT_TWO_COPIES: true, PRINTER_VIA_2: 'secondary',
        PRINTER_SECONDARY: { PRINTER_MODE: 'usb', PRINTER_NAME: 'Cozinha' } }
    const sent = []
    let fail = true
    context.checkPrinterAvailability = async () => {}
    context.printRaw = async (receipt, route) => {
        sent.push([receipt, route.PRINTER_NAME])
        if (fail && route.PRINTER_NAME === 'Caixa') throw context.createOperationError('offline', true)
    }
    await assert.rejects(context.printConfiguredCopies(['one', 'two'], config, 'job'),
        error => error.printRetryable === true && /Via 2 enviada/.test(error.message))
    fail = false
    await context.printConfiguredCopies(['one', 'two'], config, 'job')
    assert.deepEqual(sent, [['one', 'Caixa'], ['two', 'Cozinha'], ['one', 'Caixa']])
})

test('uncertain output is not resubmitted when the other printer needs a safe retry', async t => {
    const { context } = main(t)
    const config = { RESTAURANT_ID: 'store', PRINTER_MODE: 'usb', PRINTER_NAME: 'Caixa',
        PRINT_TWO_COPIES: true, PRINTER_VIA_2: 'secondary',
        PRINTER_SECONDARY: { PRINTER_MODE: 'usb', PRINTER_NAME: 'Cozinha' } }
    const sent = []
    let fail = true
    context.checkPrinterAvailability = async () => {}
    context.printRaw = async (_, route) => {
        sent.push(route.PRINTER_NAME)
        if (route.PRINTER_NAME === 'Caixa') throw context.createOperationError('uncertain', false)
        if (fail) throw context.createOperationError('offline', true)
    }
    await assert.rejects(context.printConfiguredCopies(['one', 'two'], config, 'job'), error => error.printRetryable === true)
    fail = false
    await assert.rejects(context.printConfiguredCopies(['one', 'two'], config, 'job'), error => error.printRetryable === false)
    assert.deepEqual(sent, ['Caixa', 'Cozinha', 'Cozinha'])
})

test('per-copy printer selection uses the same destination for both when selected', async t => {
    const { context } = main(t)
    const config = { PRINTER_MODE: 'usb', PRINTER_NAME: 'Caixa', PRINT_TWO_COPIES: true,
        PRINTER_VIA_1: 'secondary', PRINTER_VIA_2: 'secondary',
        PRINTER_SECONDARY: { PRINTER_MODE: 'usb', PRINTER_NAME: 'Cozinha' } }
    const sent = []
    context.sleep = async () => {}
    context.printRaw = async (receipt, route) => sent.push([receipt, route.PRINTER_NAME])
    await context.printConfiguredCopies(['one', 'two'], config)
    assert.deepEqual(sent, [['one', 'Cozinha'], ['two', 'Cozinha']])
})

test('separate printer availability does not block a healthy destination', async t => {
    const { context } = main(t)
    const config = { PRINTER_MODE: 'usb', PRINTER_NAME: 'Caixa', PRINT_TWO_COPIES: true,
        PRINTER_VIA_2: 'secondary', PRINTER_SECONDARY: { PRINTER_MODE: 'usb', PRINTER_NAME: 'Cozinha' } }
    context.checkPrinterAvailability = async route => {
        if (route.PRINTER_NAME === 'Caixa') throw context.createOperationError('offline', true)
    }
    await context.checkConfiguredPrinters(config)
    context.checkPrinterAvailability = async () => { throw context.createOperationError('offline', true) }
    await assert.rejects(context.checkConfiguredPrinters(config), /offline/)
})

test('receipt construction uses each selected transport and its own paper settings', async t => {
    const { context } = main(t)
    const config = { RESTAURANT_ID: 'store', PRINTER_MODE: 'usb', PRINTER_NAME: 'Caixa',
        PRINTER_RENDER_MODE: 'escpos', PRINT_TWO_COPIES: true, PRINTER_VIA_2: 'secondary',
        PRINTER_SECONDARY: { PRINTER_MODE: 'usb', PRINTER_NAME: 'Cozinha',
            PRINTER_RENDER_MODE: 'windows', WINDOWS_PAPER_WIDTH_MM: 80 } }
    const builds = []
    context.printerApi = async () => ({})
    context.buildReceipt = async (_, order, route, via) => {
        builds.push([order, route.PRINTER_NAME, route.PRINTER_RENDER_MODE, route.WINDOWS_PAPER_WIDTH_MM, via])
        return 'via ' + via
    }
    assert.deepEqual(Array.from(await context.buildConfiguredReceipts(null, 'order', config)), ['via 1', 'via 2'])
    assert.deepEqual(builds, [['order', 'Caixa', 'escpos', undefined, 1], ['order', 'Cozinha', 'windows', 80, 2]])
})


test('copy history counts actual outputs, preserves partial failures and replaces retry outcomes', async t => {
    const { context } = main(t)
    context.printerApi = async () => ({ history: [{order_id: 'order', status: 'failed'}, {order_id: 'old', status: 'printed'}] })
    context.recordCopyHistory('store', 'order', 'job', ['sent', 'pending'], true)
    context.recordCopyHistory('store', 'order', 'job', ['sent', 'uncertain'])
    context.recordCopyHistory('store', 'order', 'reprint', ['sent'])
    const result = await context.getRecentPrintHistory('store')
    assert.equal(result.history[0].copy_counts.printed, 2)
    assert.equal(result.history[0].copy_counts.failed, 1)
    assert.equal(result.history[1].copy_counts, undefined)
})


test('per-via ESC/POS paper width and footer preserve legacy behavior', async t => {
    const { context } = main(t)
    context.printerApi = async () => portableOrder
    const config = { PRINTER_MODE:'usb', PRINTER_NAME:'Lintian LT8350', PRINTER_RENDER_MODE:'escpos', PRINT_TWO_COPIES:true,
        RECEIPT_PAPER_WIDTH:'58', RECEIPT_2_PAPER_WIDTH:'80', RECEIPT_FOOTER_TEXT:'Legacy footer', RECEIPT_2_FOOTER_TEXT:'Second footer', RECEIPT_2_SHOW_FOOTER:false }
    const [first,second] = await context.buildConfiguredReceipts(null,'o1',config)
    assert.ok(Buffer.isBuffer(first))
    assert.equal(typeof second,'string')
    assert.ok(decodePortableReceipt(first).lines.some(line=>line.text.includes('Legacy footer')))
    assert.ok(!second.includes('Second footer'))
    assert.equal(context.viaPrinter(config,1).RECEIPT_PAPER_WIDTH,'58')
    assert.equal(context.viaPrinter(config,2).RECEIPT_PAPER_WIDTH,'80')
    const legacy = {...config}; delete legacy.RECEIPT_2_PAPER_WIDTH; delete legacy.RECEIPT_2_SHOW_FOOTER
    const copies = await context.buildConfiguredReceipts(null,'o1',legacy)
    assert.ok(Buffer.isBuffer(copies[1]))
    assert.ok(decodePortableReceipt(copies[1]).lines.some(line=>line.text.includes('Second footer')))
    const hidden = await context.buildReceipt(null,'o1',{...config,RECEIPT_SHOW_FOOTER:false},1,portableOrder)
    assert.ok(!decodePortableReceipt(hidden).lines.some(line=>line.text.includes('Legacy footer')))
})


test('printer onboarding is installation-scoped and survives login, restart and skip', t => {
    const { handlers, dir } = main(t)
    assert.equal(handlers['onboarding:status'](), 'pending')
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ accounts: { first: { config: {} } } }))
    fs.writeFileSync(path.join(dir, 'connection-config.json'), '{}')
    assert.equal(handlers['onboarding:status'](), 'pending')
    assert.equal(handlers['onboarding:finish']().ok, true)
    fs.unlinkSync(path.join(dir, 'config.json'))
    assert.equal(handlers['onboarding:status'](), 'finished')
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'printer-onboarding.json'))).state, 'finished')
})
test('existing installs never get the new setup automatically, even without an active account', t => {
    for (const filename of ['config.json', 'connection-config.json', 'auth-session.json']) {
        const { handlers, dir } = main(t)
        fs.writeFileSync(path.join(dir, filename), '{}')
        assert.equal(handlers['onboarding:status'](), 'finished')
        fs.unlinkSync(path.join(dir, filename))
        assert.equal(handlers['onboarding:status'](), 'finished')
    }
})
test('invalid onboarding marker suppresses automatic setup', t => {
    const { handlers, dir } = main(t)
    fs.writeFileSync(path.join(dir, 'printer-onboarding.json'), 'invalid')
    assert.equal(handlers['onboarding:status'](), 'finished')
})
