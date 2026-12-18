(() => {
    const SAVE_DELAY_MS = 350
    const DEFAULT_PAPER_WIDTH = '58'
    const PAPER_COLUMNS = {
        '58': 32,
        '80': 48,
    }
    const VIA_SUFFIXES = [
        'SECTION_ORDER',
        'TITLE',
        'FOOTER_TEXT',
        'SHOW_FOOTER',
        'SHOW_ORDER_NUMBER',
        'SHOW_ORDER_TIME',
        'SHOW_CUSTOMER_NAME',
        'SHOW_CUSTOMER_PHONE',
        'SHOW_ADDRESS',
        'SHOW_PAYMENT',
        'SHOW_ITEM_PRICES',
        'SHOW_SUBITEMS',
        'SHOW_OBSERVATIONS',
        'SHOW_TOTALS',
        'TEXT_SIZE',
        'ORDER_SIZE',
        'ITEM_SIZE',
        'TOTAL_SIZE',
        'SPACING',
        'SHOW_LOGO',
        'LOGO_PATH',
        'LOGO_POSITION',
        'LOGO_SIZE',
    ]
    const DEFAULTS = {
        SECTION_ORDER: receiptSectionOrder(),
        TITLE: 'COZINHA',
        FOOTER_TEXT: '',
        SHOW_FOOTER: false,
        SHOW_ORDER_NUMBER: true,
        SHOW_ORDER_TIME: true,
        SHOW_CUSTOMER_NAME: true,
        SHOW_CUSTOMER_PHONE: true,
        SHOW_ADDRESS: true,
        SHOW_PAYMENT: true,
        SHOW_ITEM_PRICES: true,
        SHOW_SUBITEMS: true,
        SHOW_OBSERVATIONS: true,
        SHOW_TOTALS: true,
        TEXT_SIZE: 'normal',
        ORDER_SIZE: 'extra',
        ITEM_SIZE: 'large',
        TOTAL_SIZE: 'extra',
        SPACING: 'normal',
        SHOW_LOGO: false,
        LOGO_PATH: '',
        LOGO_POSITION: 'top',
        LOGO_SIZE: 'large',
    }

    let saveTimer = null
    let restaurantId = ''
    let configRevision = 0
    let activeVia = 1
    let via2Customized = false
    let paperWidths = { 1: DEFAULT_PAPER_WIDTH, 2: DEFAULT_PAPER_WIDTH }
    let twoCopies = false
    let hasSecondPaperWidth = false
    const logoPreviewByVia = { 1: null, 2: null }

    function configKey(via, suffix) {
        return via === 2 ? `RECEIPT_2_${suffix}` : `RECEIPT_${suffix}`
    }

    function fieldId(via, suffix) {
        return `RECEIPT_V${via}_${suffix}`
    }

    function checked(id) {
        return document.getElementById(id)?.checked === true
    }

    function value(id) {
        return document.getElementById(id)?.value || ''
    }

    function normalizedChoice(id, allowed, fallback) {
        const candidate = value(id).trim().toLowerCase()
        return allowed.includes(candidate) ? candidate : fallback
    }

    function normalizePaperWidth(value) {
        return String(value) === '80' ? '80' : DEFAULT_PAPER_WIDTH
    }

    function getPaperWidth(via = activeVia) {
        return paperWidths[via]
    }

    function paperColumns() {
        const paper = windowsPreviewPaper()
        if (paper) return Math.max(5, Math.floor((paper.width - 2 * paper.margin) / 1.7))
        return PAPER_COLUMNS[getPaperWidth()]
    }

    function windowsPreviewPaper() {
        const route = window.getViaPrinterConfig?.(activeVia)
        if ((route?.PRINTER_RENDER_MODE ?? value('PRINTER_RENDER_MODE')) !== 'windows') return null
        const width = Number(route?.WINDOWS_PAPER_WIDTH_MM ?? value('WINDOWS_PAPER_WIDTH_MM'))
        const margin = Number(route?.WINDOWS_MARGIN_MM ?? value('WINDOWS_MARGIN_MM'))
        return width >= 20 && width <= 216 && margin >= 0 && margin <= 10 && width - 2 * margin >= 10
            ? { width, margin } : null
    }

    function localFileName(filePath) {
        return String(filePath || '').split(/[\\/]/).pop() || ''
    }

    function updateLogoControls(via) {
        const enabled = checked(fieldId(via, 'SHOW_LOGO'))
        const controls = document.getElementById(fieldId(via, 'LOGO_CONTROLS'))
        const fileName = document.getElementById(fieldId(via, 'LOGO_FILE_NAME'))
        const filePath = value(fieldId(via, 'LOGO_PATH')).trim()

        controls?.classList.toggle('hidden', !enabled)
        if (fileName) {
            fileName.textContent = filePath
                ? localFileName(filePath)
                : 'Nenhuma imagem selecionada'
        }
    }

    async function loadLogoPreview(via) {
        const revision = configRevision
        const filePath = value(fieldId(via, 'LOGO_PATH')).trim()
        if (!filePath) {
            logoPreviewByVia[via] = null
            renderPreview()
            return
        }

        try {
            const result = await window.api.getReceiptLogoPreview(filePath)
            if (revision !== configRevision || filePath !== value(fieldId(via, 'LOGO_PATH')).trim()) return
            logoPreviewByVia[via] = result?.exists ? result.previewDataUrl : null
        } catch {
            if (revision !== configRevision || filePath !== value(fieldId(via, 'LOGO_PATH')).trim()) return
            logoPreviewByVia[via] = null
        }

        renderPreview()
    }

    async function selectLogo(via) {
        const revision = configRevision
        const result = await window.api.selectReceiptLogo()
        if (!result || result.canceled || revision !== configRevision) return

        const pathField = document.getElementById(fieldId(via, 'LOGO_PATH'))
        if (pathField) pathField.value = result.path || ''
        logoPreviewByVia[via] = result.previewDataUrl || null

        if (via === 2) via2Customized = true
        updateLogoControls(via)
        scheduleSave()
    }

    function getViaSettings(via) {
        const title = value(fieldId(via, 'TITLE')).trim().slice(0, 24)

        return {
            SECTION_ORDER: Array.from(sectionList(via).children, row => row.dataset.section),
            TITLE: title,
            FOOTER_TEXT: value(fieldId(via, 'FOOTER_TEXT')).trim().slice(0, 120),
            SHOW_FOOTER: checked(fieldId(via, 'SHOW_FOOTER')),
            SHOW_ORDER_NUMBER: checked(fieldId(via, 'SHOW_ORDER_NUMBER')),
            SHOW_ORDER_TIME: checked(fieldId(via, 'SHOW_ORDER_TIME')),
            SHOW_CUSTOMER_NAME: checked(fieldId(via, 'SHOW_CUSTOMER_NAME')),
            SHOW_CUSTOMER_PHONE: checked(fieldId(via, 'SHOW_CUSTOMER_PHONE')),
            SHOW_ADDRESS: checked(fieldId(via, 'SHOW_ADDRESS')),
            SHOW_PAYMENT: checked(fieldId(via, 'SHOW_PAYMENT')),
            SHOW_ITEM_PRICES: checked(fieldId(via, 'SHOW_ITEM_PRICES')),
            SHOW_SUBITEMS: checked(fieldId(via, 'SHOW_SUBITEMS')),
            SHOW_OBSERVATIONS: checked(fieldId(via, 'SHOW_OBSERVATIONS')),
            SHOW_TOTALS: checked(fieldId(via, 'SHOW_TOTALS')),
            TEXT_SIZE: normalizedChoice(
                fieldId(via, 'TEXT_SIZE'),
                ['normal', 'large'],
                'normal'
            ),
            ORDER_SIZE: normalizedChoice(
                fieldId(via, 'ORDER_SIZE'),
                ['normal', 'large', 'extra'],
                'extra'
            ),
            ITEM_SIZE: normalizedChoice(
                fieldId(via, 'ITEM_SIZE'),
                ['normal', 'large'],
                'large'
            ),
            TOTAL_SIZE: normalizedChoice(
                fieldId(via, 'TOTAL_SIZE'),
                ['normal', 'large', 'extra'],
                'extra'
            ),
            SPACING: normalizedChoice(
                fieldId(via, 'SPACING'),
                ['compact', 'normal', 'spacious'],
                'normal'
            ),
            SHOW_LOGO: checked(fieldId(via, 'SHOW_LOGO')),
            LOGO_PATH: value(fieldId(via, 'LOGO_PATH')).trim(),
            LOGO_POSITION: value(fieldId(via, 'LOGO_POSITION')) === 'bottom' ? 'bottom' : 'top',
            LOGO_SIZE: normalizedChoice(
                fieldId(via, 'LOGO_SIZE'),
                ['small', 'medium', 'large'],
                'large'
            ),
        }
    }

    function getSettings() {
        const settings = {
            RECEIPT_PAPER_WIDTH: getPaperWidth(1),
            ...(twoCopies || hasSecondPaperWidth ? { RECEIPT_2_PAPER_WIDTH: getPaperWidth(2) } : {}),
        }
        const via1Settings = getViaSettings(1)

        for (const suffix of VIA_SUFFIXES) {
            settings[configKey(1, suffix)] = via1Settings[suffix]
        }

        if (via2Customized) {
            const via2Settings = getViaSettings(2)
            for (const suffix of VIA_SUFFIXES) {
                settings[configKey(2, suffix)] = via2Settings[suffix]
            }
        }

        return settings
    }

    function receiptRow(left, right, width = 40) {
        const room = Math.max(1, width - left.length - right.length)
        if (left.length + right.length + 1 > width) {
            return `${left}\n${right.padStart(width)}`
        }
        return `${left}${' '.repeat(room)}${right}`
    }

    function escapeHtml(value) {
        return String(value ?? '')
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll("'", '&#039;')
    }

    function previewSizeClass(size) {
        if (size === 'extra') return 'receiptPreviewSizeExtra'
        if (size === 'large') return 'receiptPreviewSizeLarge'
        return ''
    }

    function previewGapClass(spacing) {
        if (spacing === 'spacious') return 'receiptPreviewGapSpacious'
        if (spacing === 'normal') return 'receiptPreviewGapNormal'
        return ''
    }

    function previewRowWidth(size, width = paperColumns()) {
        return size === 'extra' ? Math.floor(width / 2) : width
    }

    function renderPreview() {
        const preview = document.getElementById('receiptPreviewText')
        const label = document.getElementById('receiptPreviewLabel')
        const logoTop = document.getElementById('receiptPreviewLogoTop')
        const logoBottom = document.getElementById('receiptPreviewLogoBottom')
        if (!preview) return

        const routeOptions = window.getReceiptPrinterOptions?.(activeVia)
        const printerField = document.getElementById('receiptPrinterField')
        const printerSelect = document.getElementById('receiptPrinter')
        if (routeOptions && printerField && printerSelect) {
            printerField.classList.toggle('hidden', !routeOptions.multiple)
            printerSelect.replaceChildren(...['primary', 'secondary'].map((id, index) => {
                const option = new Option('Impressora ' + (index + 1), id)
                option.disabled = id !== routeOptions.selected && !(id === 'primary' ? routeOptions.primaryConfigured : routeOptions.secondaryConfigured)
                return option
            }))
            printerSelect.value = routeOptions.selected
        }
        const settings = getViaSettings(activeVia)
        const driverPaper = windowsPreviewPaper()
        const selectedPaperWidth = driverPaper?.width || getPaperWidth()
        document.querySelector('.receiptPaperWidthField')?.classList.toggle('hidden', Boolean(driverPaper))
        const paperRow = document.getElementById('receiptPaperPrinterRow')
        if (paperRow) {
            paperRow.classList.toggle('hasPrinter', Boolean(routeOptions?.multiple))
            paperRow.style.gridTemplateColumns = routeOptions?.multiple && !driverPaper ? '' : '1fr'
        }
        const selectedPaperColumns = paperColumns()
        const logoPreview = logoPreviewByVia[activeVia]
        const showLogo = settings.SHOW_LOGO && Boolean(settings.LOGO_PATH) && Boolean(logoPreview)
        const logoAtBottom = settings.LOGO_POSITION === 'bottom'
        const logoWidths = { small: '42%', medium: '62%', large: '80%' }
        const logoMaxHeights = { small: '70px', medium: '95px', large: '120px' }

        if (label) {
            label.textContent =
                `Prévia aproximada — Via ${activeVia} · ${selectedPaperWidth} mm`
        }

        for (const [element, visible] of [
            [logoTop, showLogo && !logoAtBottom],
            [logoBottom, showLogo && logoAtBottom],
        ]) {
            if (!element) continue
            element.src = visible ? logoPreview : ''
            element.classList.toggle('hidden', !visible)
            element.style.maxWidth = logoWidths[settings.LOGO_SIZE] || logoWidths.large
            element.style.maxHeight = logoMaxHeights[settings.LOGO_SIZE] || logoMaxHeights.large
        }

        const chunks = []
        const line = (text, classes = '') => {
            chunks.push(
                `<span class="receiptPreviewLine ${classes}">${escapeHtml(text)}</span>`
            )
        }
        const gap = () => {
            const className = previewGapClass(settings.SPACING)
            if (className) chunks.push(`<span class="${className}"></span>`)
        }
        const textClass = previewSizeClass(settings.TEXT_SIZE)
        const itemClass = previewSizeClass(settings.ITEM_SIZE)
        const orderClass = previewSizeClass(settings.ORDER_SIZE)
        const totalClass = previewSizeClass(settings.TOTAL_SIZE)
        const separatorLine = () => {
            chunks.push('<span class="receiptPreviewSeparator" aria-hidden="true"></span>')
        }

        if (settings.TITLE) {
            line(settings.TITLE.toUpperCase(), 'receiptPreviewBold receiptPreviewCenter')
            gap()
        }

        const heading = chunks.splice(0)
        const sections = {}
        if (settings.SHOW_ORDER_NUMBER) {
            line('PEDIDO #42', `receiptPreviewBold receiptPreviewCenter ${orderClass}`)
        }
        sections.ORDER_NUMBER = chunks.splice(0)

        if (settings.SHOW_CUSTOMER_NAME) {
            line('Maria', 'receiptPreviewBold receiptPreviewSizeLarge')
        }
        sections.CUSTOMER_NAME = chunks.splice(0)
        if (settings.SHOW_CUSTOMER_PHONE) {
            line('(11) 99999-9999', textClass)
        }
        sections.CUSTOMER_PHONE = chunks.splice(0)
        if (settings.SHOW_ADDRESS) {
            line('Rua Exemplo, 123 - Centro', textClass)
        }
        sections.ADDRESS = chunks.splice(0)

        gap()
        separatorLine()
        gap()

        line(
            settings.SHOW_ITEM_PRICES
                ? receiptRow(
                    '2x X-Burger',
                    'R$ 38,00',
                    previewRowWidth(settings.ITEM_SIZE, selectedPaperColumns)
                )
                : '2x X-Burger',
            `receiptPreviewBold ${itemClass}`
        )

        if (settings.SHOW_SUBITEMS) {
            line(
                settings.SHOW_ITEM_PRICES
                    ? receiptRow(
                        '   1x Bacon',
                        '+R$ 3,00',
                        previewRowWidth(settings.TEXT_SIZE, selectedPaperColumns)
                    )
                    : '   1x Bacon',
                textClass
            )
        }

        if (settings.SHOW_OBSERVATIONS) {
            line('   OBS: Sem cebola', `receiptPreviewBold ${textClass}`)
        }

        separatorLine()
        gap()

        sections.ITEMS = chunks.splice(0)
        if (settings.SHOW_TOTALS) {
            line(
                receiptRow(
                    'Subtotal',
                    'R$ 41,00',
                    previewRowWidth(settings.TEXT_SIZE, selectedPaperColumns)
                ),
                textClass
            )
            line(
                receiptRow(
                    'Entrega',
                    'R$ 5,00',
                    previewRowWidth(settings.TEXT_SIZE, selectedPaperColumns)
                ),
                textClass
            )
            gap()

            const totalText = 'R$ 46,00'
            const requestedTotalWidth = previewRowWidth(
                settings.TOTAL_SIZE,
                selectedPaperColumns
            )
            const resolvedTotalSize =
                settings.TOTAL_SIZE === 'extra' && selectedPaperColumns <= 32
                    ? 'large'
                    : 'TOTAL'.length + totalText.length + 1 > requestedTotalWidth
                      ? 'large'
                      : settings.TOTAL_SIZE

            line(
                receiptRow(
                    'TOTAL',
                    totalText,
                    previewRowWidth(resolvedTotalSize, selectedPaperColumns)
                ),
                `receiptPreviewBold ${previewSizeClass(resolvedTotalSize)}`
            )
        }

        sections.TOTALS = chunks.splice(0)
        if (settings.SHOW_PAYMENT) {
            line(
                receiptRow(
                    'Dinheiro',
                    'R$ 46,00',
                    previewRowWidth(settings.TEXT_SIZE, selectedPaperColumns)
                ),
                textClass
            )
            line('Troco: R$4,00 (para R$50,00)', textClass)
        }

        sections.PAYMENT = chunks.splice(0)
        if (settings.SHOW_FOOTER && settings.FOOTER_TEXT) {
            line(settings.FOOTER_TEXT, `receiptPreviewCenter ${textClass}`)
        }
        sections.FOOTER = chunks.splice(0)
        if (settings.SHOW_ORDER_TIME) {
            line('26/09/2026 às 12:30', `receiptPreviewCenter ${textClass}`)
        }
        sections.ORDER_TIME = chunks.splice(0)

        chunks.push(...heading)
        let previousCentered = false
        for (const key of settings.SECTION_ORDER) {
            if (!sections[key].length) continue
            const centered = key === 'FOOTER' || key === 'ORDER_TIME'
            if (centered && !previousCentered) gap()
            chunks.push(...sections[key])
            previousCentered = centered
        }

        preview.innerHTML = chunks.join('')
        // Fit the rendered monospaced columns to the available preview width.
        const requiredColumns = Math.max(selectedPaperColumns, ...Array.from(preview.querySelectorAll('.receiptPreviewLine')).flatMap(line => {
            const scale = line.classList.contains('receiptPreviewSizeExtra') ? 1.48 : line.classList.contains('receiptPreviewSizeLarge') ? 1.22 : 1
            return line.textContent.split('\n').map(text => text.length * scale)
        }))
        preview.style.setProperty('--receipt-preview-fit', String(requiredColumns * .61))
    }

    async function saveSettings() {
        clearTimeout(saveTimer)
        saveTimer = null
        await window.api.saveConfig(getSettings(), restaurantId)
    }

    function scheduleSave() {
        renderPreview()
        clearTimeout(saveTimer)
        saveTimer = setTimeout(() => {
            saveSettings().catch(() => {})
        }, SAVE_DELAY_MS)
    }

    function sectionList(via) {
        return document.getElementById(fieldId(via, 'SECTION_ORDER'))
    }

    function setSectionOrder(via, order) {
        const list = sectionList(via)
        for (const key of receiptSectionOrder(order)) {
            list.append(list.querySelector(`[data-section="${key}"]`))
        }
    }

    function enableReordering(via) {
        const list = sectionList(via)
        const move = (row, target, after) => {
            if (!target || row === target) return
            list.insertBefore(row, after ? target.nextElementSibling : target)
            if (twoCopies) via2Customized = true
            scheduleSave()
        }

        list.addEventListener('keydown', event => {
            const handle = event.target.closest('.receiptGrip')
            if (!handle || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
            event.preventDefault()
            const row = handle.closest('.receiptOption')
            const down = event.key === 'ArrowDown'
            move(row, down ? row.nextElementSibling : row.previousElementSibling, down)
            handle.focus()
        })

        list.addEventListener('pointerdown', event => {
            const handle = event.target.closest('.receiptGrip')
            if (!handle || !event.isPrimary || event.button !== 0) return
            event.preventDefault()
            const row = handle.closest('.receiptOption')
            const revision = configRevision
            const pointer = event.pointerId
            const drag = new AbortController()
            let target = null
            let after = false
            let scrollFrame
            const clearTarget = () => target?.classList.remove('dropBefore', 'dropAfter')
            const track = e => {
                if (e.pointerId !== pointer) return
                cancelAnimationFrame(scrollFrame)
                clearTarget()
                target = null
                const bounds = list.getBoundingClientRect()
                if (e.clientX < bounds.left || e.clientX > bounds.right ||
                    e.clientY < bounds.top - 6 || e.clientY > bounds.bottom + 6) return
                const delta = e.clientY < 32 && bounds.top < 0 ? -8 :
                    e.clientY > innerHeight - 32 && bounds.bottom > innerHeight ? 8 : 0
                if (delta) scrollFrame = requestAnimationFrame(() => {
                    window.scrollBy(0, delta)
                    track(e)
                })
                // Include the gaps so dropping directly on the insertion line works.
                const source = row.getBoundingClientRect()
                after = e.clientY > source.bottom
                if (!after && e.clientY >= source.top) return
                const candidates = Array.from(list.children)
                if (after) candidates.reverse()
                target = candidates.find(candidate => {
                    const rect = candidate.getBoundingClientRect()
                    return after ? rect.top <= e.clientY : rect.bottom >= e.clientY
                })
                if (target !== row) target?.classList.add(after ? 'dropAfter' : 'dropBefore')
            }
            const finish = () => {
                drag.abort()
                cancelAnimationFrame(scrollFrame)
                if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer)
                row.classList.remove('dragging')
                clearTarget()
            }
            handle.setPointerCapture(pointer)
            row.classList.add('dragging')
            const options = { signal: drag.signal }
            window.addEventListener('keydown', e => { if (e.key === 'Escape') finish() }, options)
            window.addEventListener('blur', finish, options)
            handle.addEventListener('lostpointercapture', finish, options)
            handle.addEventListener('pointermove', track, options)
            handle.addEventListener('pointerup', e => {
                if (e.pointerId !== pointer) return
                finish()
                if (revision === configRevision && activeVia === via) move(row, target, after)
            }, options)
        })
    }

    function grip(title) {
        return `<button type="button" class="receiptGrip" aria-label="Mover ${title}" title="Arraste ou use as setas para cima e para baixo" aria-keyshortcuts="ArrowUp ArrowDown">
            <svg class="panelIcon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="9" cy="5" r="1.75"/><circle cx="15" cy="5" r="1.75"/>
                <circle cx="9" cy="12" r="1.75"/><circle cx="15" cy="12" r="1.75"/>
                <circle cx="9" cy="19" r="1.75"/><circle cx="15" cy="19" r="1.75"/>
            </svg>
        </button>`
    }

    function checkbox(via, suffix, title) {
        const id = fieldId(via, suffix)
        return `<label class="receiptOptionLabel" for="${id}">
            <input id="${id}" type="checkbox" class="receiptCheck" />
            <span>${title}</span>
        </label>`
    }

    function toggle(via, suffix, title, content = '', sizes = '') {
        const id = fieldId(via, suffix)
        const key = suffix.slice('SHOW_'.length)
        const sortable = DEFAULTS.SECTION_ORDER.includes(key)
        return `
            <div class="receiptOption${content ? ' receiptOptionExpandable' : ''}" ${sortable ? `data-section="${key}"` : ''}>
                ${sortable ? grip(title) : ''}
                <div class="receiptOptionRow">
                    ${checkbox(via, suffix, title)}
                    ${sizes}
                </div>
                ${content ? `<div id="${id}_CONTENT" class="receiptOptionContent" aria-hidden="true" inert><div class="receiptOptionInner"><div class="receiptOptionField">${content}</div></div></div>` : ''}
            </div>
        `
    }

    function syncOption(via, suffix) {
        const id = fieldId(via, suffix)
        const content = document.getElementById(id + '_CONTENT')
        const enabled = checked(id)
        const control = document.getElementById(id)
        if (control?.type !== 'checkbox') return
        const option = control.closest('.receiptOptionRow')
        option?.querySelectorAll('.receiptSizeButton').forEach(button => { button.disabled = !enabled })
        if (!content) return
        content.classList.toggle('isOpen', enabled)
        content.setAttribute('aria-hidden', String(!enabled))
        content.inert = !enabled
    }

    function syncOptions(via) {
        for (const suffix of VIA_SUFFIXES) syncOption(via, suffix)
        for (const suffix of ['TEXT_SIZE', 'ORDER_SIZE', 'ITEM_SIZE', 'TOTAL_SIZE', 'LOGO_SIZE']) syncSize(via, suffix)
    }

    function sizeControl(via, suffix, label, options) {
        const id = fieldId(via, suffix)
        return `<div class="receiptSizeControl" role="group" aria-label="${label}" data-size-field="${id}">
            <input type="hidden" id="${id}" value="${DEFAULTS[suffix]}" />
            ${options.map((option, index) => `<button type="button" class="receiptSizeButton" data-size="${option.value}" aria-label="${label}: ${option.label}" title="${option.label}" aria-pressed="${option.value === DEFAULTS[suffix]}"><span style="font-size:${options.length === 2 && index === 1 ? 17 : 11 + index * 3}px">A</span></button>`).join('')}
        </div>`
    }

    function syncSize(via, suffix) {
        const field = document.getElementById(fieldId(via, suffix))
        if (!field) return
        field.parentElement.querySelectorAll('.receiptSizeButton').forEach(button => {
            button.setAttribute('aria-pressed', String(button.dataset.size === field.value))
        })
    }

    function selectField(via, suffix, label, options) {
        const id = fieldId(via, suffix)
        const optionMarkup = options
            .map(option => `<option value="${option.value}">${option.label}</option>`)
            .join('')

        return `
            <div class="field" style="margin-top:0">
                <label for="${id}">${label}</label>
                <select id="${id}">${optionMarkup}</select>
            </div>
        `
    }

    function logoControls(via) {
        return `
            <div id="${fieldId(via, 'LOGO_CONTROLS')}" class="receiptLogoControls hidden">
                <input id="${fieldId(via, 'LOGO_PATH')}" type="hidden" />
                <div class="field" style="margin-top:0">
                    <div class="receiptLogoFileRow">
                        <button class="ghost" id="${fieldId(via, 'LOGO_SELECT')}" type="button">Selecionar imagem</button>
                        <span id="${fieldId(via, 'LOGO_FILE_NAME')}" class="receiptLogoFileName">Nenhuma imagem selecionada</span>
                    </div>
                    <p class="localOnly">PNG ou JPG. O arquivo fica somente neste computador.</p>
                </div>
                <div class="field" style="margin-top:12px">
                        <label for="${fieldId(via, 'LOGO_POSITION')}">Posição do logo</label>
                        <select id="${fieldId(via, 'LOGO_POSITION')}">
                            <option value="top">No topo</option>
                            <option value="bottom">No final</option>
                        </select>
                </div>
            </div>
        `
    }

    function viaPanel(via) {
        const sizes = [
            { value: 'normal', label: 'Normal' },
            { value: 'large', label: 'Grande' },
            { value: 'extra', label: 'Extra grande' },
        ]
        return `
            <div id="receiptViaPanel${via}" class="${via === 1 ? '' : 'hidden'}">
                <div class="field" style="margin-top:0">
                    <input id="${fieldId(via, 'TITLE')}" aria-label="Título da Via ${via}" maxlength="24" placeholder="Título da Via ${via}" />
                </div>
                <div class="receiptFieldsGrid receiptAppearanceFields">
                    <div class="receiptTextSize"><span>Tamanho do texto</span>${sizeControl(via, 'TEXT_SIZE', 'Tamanho do texto', sizes.slice(0,2))}</div>
                    ${selectField(via, 'SPACING', 'Espaçamento', [
                        { value: 'compact', label: 'Compacto' },
                        { value: 'normal', label: 'Normal' },
                        { value: 'spacious', label: 'Espaçoso' },
                    ])}
                </div>
                <div class="receiptOptionGroup">
                    <h3 class="receiptOptionHeading">Conteúdo da comanda</h3>
                    <div class="receiptOptionList" id="${fieldId(via, 'SECTION_ORDER')}">
                        ${toggle(via, 'SHOW_ORDER_NUMBER', 'Número do pedido', '', sizeControl(via, 'ORDER_SIZE', 'Tamanho do número do pedido', sizes))}
                        ${toggle(via, 'SHOW_CUSTOMER_NAME', 'Nome do cliente')}
                        ${toggle(via, 'SHOW_CUSTOMER_PHONE', 'Telefone')}
                        ${toggle(via, 'SHOW_ADDRESS', 'Endereço')}
                        <div class="receiptOption" data-section="ITEMS">
                            ${grip('Itens')}
                            <div class="receiptOptionRow"><span class="receiptOptionLabel">Itens</span>${sizeControl(via, 'ITEM_SIZE', 'Tamanho dos itens', sizes.slice(0,2))}</div>
                            <div class="receiptItemOptions">
                                ${checkbox(via, 'SHOW_ITEM_PRICES', 'Preços')}
                                ${checkbox(via, 'SHOW_SUBITEMS', 'Complementos')}
                                ${checkbox(via, 'SHOW_OBSERVATIONS', 'Observações')}
                            </div>
                        </div>
                        ${toggle(via, 'SHOW_TOTALS', 'Totais', '', sizeControl(via, 'TOTAL_SIZE', 'Tamanho dos totais', sizes))}
                        ${toggle(via, 'SHOW_PAYMENT', 'Pagamento')}
                        ${toggle(via, 'SHOW_FOOTER', 'Texto personalizado', `<input id="${fieldId(via, 'FOOTER_TEXT')}" aria-label="Texto personalizado" maxlength="120" placeholder="Ex.: Obrigado!" />`)}
                        ${toggle(via, 'SHOW_ORDER_TIME', 'Horário do pedido')}
                    </div>
                    ${toggle(via, 'SHOW_LOGO', 'Logo na comanda', logoControls(via), sizeControl(via, 'LOGO_SIZE', 'Tamanho do logo', [
                        { value: 'small', label: 'Pequeno' }, { value: 'medium', label: 'Médio' }, { value: 'large', label: 'Grande' },
                    ]))}
                </div>
            </div>
        `
    }

    function resolvedConfigValue(config, via, suffix) {
        const key = configKey(via, suffix)
        if (suffix === 'SHOW_FOOTER' && !Object.hasOwn(config, key)) {
            if (via === 2 && !Object.hasOwn(config, configKey(2, 'FOOTER_TEXT')) && Object.hasOwn(config, configKey(1, suffix))) return config[configKey(1, suffix)]
            return Boolean(String(resolvedConfigValue(config, via, 'FOOTER_TEXT') || '').trim())
        }

        if (via === 2 && Object.prototype.hasOwnProperty.call(config, key)) {
            return config[key]
        }

        if (via === 2 && suffix === 'TITLE') {
            return 'ENTREGA'
        }

        const primaryKey = configKey(1, suffix)
        if (Object.prototype.hasOwnProperty.call(config, primaryKey)) {
            return config[primaryKey]
        }

        if (suffix === 'TITLE' && config.RECEIPT_NAME_1) {
            return config.RECEIPT_NAME_1
        }

        return DEFAULTS[suffix]
    }

    function setViaFields(config, via) {
        setSectionOrder(via, resolvedConfigValue(config, via, 'SECTION_ORDER'))
        const resolvedTitle = resolvedConfigValue(config, via, 'TITLE')
        document.getElementById(fieldId(via, 'TITLE')).value =
            String(resolvedTitle ?? '')
        document.getElementById(fieldId(via, 'FOOTER_TEXT')).value =
            String(resolvedConfigValue(config, via, 'FOOTER_TEXT') || '')
        document.getElementById(fieldId(via, 'LOGO_PATH')).value =
            String(resolvedConfigValue(config, via, 'LOGO_PATH') || '')
        document.getElementById(fieldId(via, 'LOGO_POSITION')).value =
            resolvedConfigValue(config, via, 'LOGO_POSITION') === 'bottom' ? 'bottom' : 'top'
        document.getElementById(fieldId(via, 'TEXT_SIZE')).value =
            String(resolvedConfigValue(config, via, 'TEXT_SIZE') || 'normal')
        document.getElementById(fieldId(via, 'ORDER_SIZE')).value =
            String(resolvedConfigValue(config, via, 'ORDER_SIZE') || 'extra')
        document.getElementById(fieldId(via, 'ITEM_SIZE')).value =
            String(resolvedConfigValue(config, via, 'ITEM_SIZE') || 'large')
        document.getElementById(fieldId(via, 'TOTAL_SIZE')).value =
            String(resolvedConfigValue(config, via, 'TOTAL_SIZE') || 'extra')
        document.getElementById(fieldId(via, 'SPACING')).value =
            String(resolvedConfigValue(config, via, 'SPACING') || 'normal')
        document.getElementById(fieldId(via, 'LOGO_SIZE')).value =
            String(resolvedConfigValue(config, via, 'LOGO_SIZE') || 'large')

        for (const suffix of VIA_SUFFIXES) {
            if (typeof DEFAULTS[suffix] !== 'boolean') continue
            const element = document.getElementById(fieldId(via, suffix))
            if (element) element.checked = resolvedConfigValue(config, via, suffix) !== false
        }
        syncOptions(via)
    }

    function copyVia1ToVia2() {
        const via1 = getViaSettings(1)
        setSectionOrder(2, via1.SECTION_ORDER)

        for (const suffix of VIA_SUFFIXES) {
            if (suffix === 'SECTION_ORDER') continue
            const element = document.getElementById(fieldId(2, suffix))
            if (!element) continue

            if (typeof DEFAULTS[suffix] === 'boolean') {
                element.checked = via1[suffix] === true
            } else if (suffix === 'TITLE') {
                element.value = 'ENTREGA'
            } else {
                element.value = via1[suffix]
            }
        }

        logoPreviewByVia[2] = logoPreviewByVia[1]
        updateLogoControls(2)
        syncOptions(2)
        via2Customized = true
        scheduleSave()
    }

    function selectVia(via) {
        activeVia = via
        document.getElementById('RECEIPT_PAPER_WIDTH').value = getPaperWidth(via)

        for (const candidate of [1, 2]) {
            document.getElementById(`receiptViaPanel${candidate}`)?.classList.toggle(
                'hidden',
                candidate !== via
            )
            document.getElementById(`receiptViaTab${candidate}`)?.classList.toggle(
                'active',
                candidate === via
            )
        }

        renderPreview()
    }

    function setTwoCopies(enabled, initialize = true) {
        if (enabled && !twoCopies && !hasSecondPaperWidth) paperWidths[2] = paperWidths[1]
        twoCopies = enabled
        if (enabled) hasSecondPaperWidth = true
        const tabs = document.getElementById('receiptViaTabs')
        if (tabs) tabs.classList.toggle('hidden', !enabled)

        if (enabled && !via2Customized && initialize) {
            copyVia1ToVia2()
        }

        if (!enabled && activeVia === 2) {
            selectVia(1)
        }
    }

    async function resetSettings() {
        const resetConfig = {
            RECEIPT_PAPER_WIDTH: DEFAULT_PAPER_WIDTH,
            RECEIPT_2_PAPER_WIDTH: DEFAULT_PAPER_WIDTH,
        }

        for (const via of [1, 2]) {
            for (const suffix of VIA_SUFFIXES) {
                resetConfig[configKey(via, suffix)] =
                    via === 2 && suffix === 'TITLE' ? 'ENTREGA' : DEFAULTS[suffix]
            }
        }

        clearTimeout(saveTimer)
        saveTimer = null
        paperWidths = { 1: DEFAULT_PAPER_WIDTH, 2: DEFAULT_PAPER_WIDTH }
        hasSecondPaperWidth = true
        const paperWidthField = document.getElementById('RECEIPT_PAPER_WIDTH')
        if (paperWidthField) paperWidthField.value = DEFAULT_PAPER_WIDTH

        setViaFields(resetConfig, 1)
        setViaFields(resetConfig, 2)
        logoPreviewByVia[1] = null
        logoPreviewByVia[2] = null
        updateLogoControls(1)
        updateLogoControls(2)
        via2Customized = true
        renderPreview()
        await window.api.saveConfig(resetConfig, restaurantId)
    }

    async function mount() {
        const mount = document.getElementById('receiptSettingsMount')
        if (!mount || mount.dataset.mounted === 'true') return
        mount.dataset.mounted = 'true'

        mount.innerHTML = `
                    <div id="receiptViaTabs" class="receiptViaTabs hidden">
                        <button id="receiptViaTab1" class="receiptViaTab active" type="button">Via 1</button>
                        <button id="receiptViaTab2" class="receiptViaTab" type="button">Via 2</button>
                    </div>

            <div class="receiptSettingsGrid">
                <div>
                    <div id="receiptPaperPrinterRow" class="receiptFieldsGrid">
                        <div class="field receiptPaperWidthField" style="margin-top:0">
                            <label for="RECEIPT_PAPER_WIDTH">Largura do papel</label>
                            <select id="RECEIPT_PAPER_WIDTH">
                                <option value="58">58 mm</option>
                                <option value="80">80 mm</option>
                            </select>
                        </div>
                        <div id="receiptPrinterField" class="field hidden" style="margin-top:0">
                            <label for="receiptPrinter">Impressora</label>
                            <select id="receiptPrinter"></select>
                        </div>
                    </div>


                    ${viaPanel(1)}
                    ${viaPanel(2)}

                    <div class="buttonRow">
                        <button class="ghost" id="receiptResetButton" type="button">Restaurar padrão</button>
                    </div>
                </div>

                <div class="receiptPreviewWrap">
                    <p id="receiptPreviewLabel" class="receiptPreviewLabel">Prévia aproximada — Via 1</p>
                    <div id="receiptPreview" class="receiptPreview">
                        <img id="receiptPreviewLogoTop" class="receiptPreviewLogo receiptPreviewLogoTop hidden" alt="" />
                        <pre id="receiptPreviewText" class="receiptPreviewText"></pre>
                        <img id="receiptPreviewLogoBottom" class="receiptPreviewLogo receiptPreviewLogoBottom hidden" alt="" />
                    </div>
                </div>
            </div>
        `

        document.getElementById('receiptPrinter')?.addEventListener('change', event => {
            window.changeReceiptPrinter?.(activeVia, event.target.value)
            renderPreview()
        })

        document.getElementById('RECEIPT_PAPER_WIDTH')?.addEventListener(
            'change',
            event => {
                paperWidths[activeVia] = normalizePaperWidth(event.target.value)
                if (activeVia === 2) hasSecondPaperWidth = true
                scheduleSave()
            }
        )

        for (const via of [1, 2]) {
            enableReordering(via)
            document.getElementById(fieldId(via, 'TITLE'))?.addEventListener('input', () => {
                if (via === 2) via2Customized = true
                scheduleSave()
            })
            document.getElementById(fieldId(via, 'FOOTER_TEXT'))?.addEventListener('input', () => {
                if (via === 2) via2Customized = true
                scheduleSave()
            })

            for (const suffix of VIA_SUFFIXES) {
                if (typeof DEFAULTS[suffix] !== 'boolean') continue
                document.getElementById(fieldId(via, suffix))?.addEventListener('change', () => {
                    if (via === 2) via2Customized = true
                    if (suffix === 'SHOW_LOGO') updateLogoControls(via)
                    syncOption(via, suffix)
                    scheduleSave()
                })
            }

            for (const suffix of [
                'TEXT_SIZE',
                'ORDER_SIZE',
                'ITEM_SIZE',
                'TOTAL_SIZE',
                'SPACING',
                'LOGO_POSITION',
                'LOGO_SIZE',
            ]) {
                document.getElementById(fieldId(via, suffix))?.addEventListener('change', () => {
                    if (via === 2) via2Customized = true
                    syncSize(via, suffix)
                    scheduleSave()
                })
            }

            document.getElementById(`receiptViaPanel${via}`).addEventListener('click', event => {
                const button = event.target.closest('.receiptSizeButton')
                if (!button || button.disabled) return
                const field = document.getElementById(button.closest('[data-size-field]').dataset.sizeField)
                if (!field || field.value === button.dataset.size) return
                field.value = button.dataset.size
                field.dispatchEvent(new Event('change', { bubbles: true }))
            })

            document.getElementById(fieldId(via, 'LOGO_SELECT'))?.addEventListener('click', () => {
                selectLogo(via).catch(() => {})
            })
        }

        document.getElementById('receiptViaTab1').addEventListener('click', () => selectVia(1))
        document.getElementById('receiptViaTab2').addEventListener('click', () => selectVia(2))
        document.getElementById('receiptResetButton').addEventListener('click', () => {
            resetSettings().catch(() => {})
        })

        window.flushReceiptSettings = () => saveTimer !== null ? saveSettings() : undefined
        const applyConfig = config => {
            configRevision++
            clearTimeout(saveTimer)
            saveTimer = null
            restaurantId = config.RESTAURANT_ID
            paperWidths = { 1: normalizePaperWidth(config.RECEIPT_PAPER_WIDTH), 2: normalizePaperWidth(config.RECEIPT_2_PAPER_WIDTH ?? config.RECEIPT_PAPER_WIDTH) }
            hasSecondPaperWidth = Object.hasOwn(config, 'RECEIPT_2_PAPER_WIDTH')
            twoCopies = false
            via2Customized = VIA_SUFFIXES.some(suffix =>
                Object.hasOwn(config, configKey(2, suffix))
            )
            for (const via of [1, 2]) {
                logoPreviewByVia[via] = null
                setViaFields(config, via)
                updateLogoControls(via)
                void loadLogoPreview(via)
            }
            setTwoCopies(config.PRINT_TWO_COPIES === true, false)
            selectVia(1)
        }
        window.addEventListener('imenu:account-changed', event => applyConfig(event.detail))
        const initialConfig = await window.api.getConfig()
        if (configRevision === 0) applyConfig(initialConfig)

        window.addEventListener('imenu:copies-changed', event => {
            setTwoCopies(event.detail?.enabled === true)
        })
        window.addEventListener('imenu:print-mode-changed', renderPreview)
    }

    mount().catch(() => {})
})()
