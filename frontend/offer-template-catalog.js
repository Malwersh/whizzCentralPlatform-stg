'use strict';

(() => {
    const root = document.getElementById('offer-template-catalog');
    if (!root) return;

    const list = root.querySelector('.offer-template-list');
    const search = root.querySelector('input');
    const filter = root.querySelector('select');
    const status = root.querySelector('[role="status"]');
    const refresh = root.querySelector('[data-template-refresh]');
    const create = root.querySelector('[data-template-create]');
    const seed = root.querySelector('[data-template-seed]');
    const editor = root.querySelector('dialog');
    const form = editor.querySelector('form');
    const definitionPanel = form.querySelector('[data-template-definition]');
    const editorError = form.querySelector('[data-template-error]');
    const stepCaption = form.querySelector('[data-template-step-caption]');
    const previousStep = form.querySelector('[data-template-previous]');
    const nextStep = form.querySelector('[data-template-next]');
    const save = form.querySelector('[type="submit"]');
    const reason = form.querySelector('[data-template-reason]');
    const lifecycle = root.querySelector('[data-template-lifecycle]');
    const lifecycleForm = lifecycle.querySelector('form');
    const lifecycleSubmit = lifecycleForm.querySelector('[type="submit"]');
    const lifecycleError = lifecycleForm.querySelector('[role="alert"]');
    const lifecycleLabels = { publish: 'نشر إصدار', pause: 'إيقاف', archive: 'أرشفة' };
    let lifecycleEdit;
    let lifecycleAttempt;
    const stepNames = ['الهوية', 'المنفعة', 'الجمهور والجدولة', 'الحقول والإتاحة', 'المراجعة'];
    const states = { draft: 'مسودة', published: 'منشور', paused: 'متوقف', archived: 'مؤرشف' };
    const benefits = {
        percentage: 'خصم نسبي',
        fixed: 'خصم ثابت',
        buyGet: 'اشترِ واحصل',
        gift: 'هدية',
        mealBundle: 'باقة',
        cappedUnit: 'خصم على القطعة',
        delivery: 'دعم التوصيل',
    };
    const numbers = new Intl.NumberFormat('ar-IQ-u-nu-arab');
    let rows = [];
    let loaded = false;
    let actions = {};
    let edit;
    let attempt;
    const goals = { acquisition: 'استقطاب الزبائن', sales: 'زيادة المبيعات', delivery: 'التوصيل' };
    const fields = {
        value: 'قيمة الخصم', minimumOrder: 'الحد الأدنى للطلب', discountCap: 'سقف الخصم',
        customerUses: 'حد الاستخدام للزبون', repetitions: 'حد التكرار في الطلب',
        buyQuantity: 'كمية الشراء', freeQuantity: 'الكمية المجانية', bundlePrice: 'سعر الباقة',
        startMinute: 'دقيقة البداية', endMinute: 'دقيقة النهاية', days: 'أيام الأسبوع',
        audience: 'الجمهور', privateCodeRequired: 'يتطلب كودًا خاصًا',
        items: 'الأصناف', categories: 'الفئات', giftItem: 'صنف الهدية', bundleItems: 'مكونات الباقة',
    };
    const selections = ['items', 'categories', 'giftItem', 'bundleItems'];
    const audiences = { all: 'جميع الزبائن', firstOrder: 'أول طلب', lapsed_v1: 'المنقطعون', frequent_v1: 'المتكررون' };
    const element = (name, value) => {
        const node = document.createElement(name);
        node.textContent = value;
        return node;
    };
    function select(options, value) {
        const control = document.createElement('select');
        for (const [key, label] of Object.entries(options)) control.add(new Option(label, key));
        control.value = value;
        return control;
    }

    function input(value, type = 'text') {
        const control = document.createElement('input');
        control.type = type;
        control.value = value ?? '';
        return control;
    }

    function labeled(title, control) {
        const label = element('label', title);
        label.append(control);
        return label;
    }

    const goalFilter = select({ '': 'جميع الأهداف', ...goals }, '');
    const benefitFilter = select({ '': 'جميع المنافع', ...benefits }, '');
    filter.closest('label').after(labeled('الهدف', goalFilter), labeled('المنفعة', benefitFilter));

    function coverImage(url) {
        const image = document.createElement('img');
        image.className = 'offer-template-cover';
        image.alt = '';
        image.src = url;
        image.addEventListener('error', () => { image.hidden = true; });
        return image;
    }

    function coverEditor(current, initialUrl) {
        const section = document.createElement('fieldset');
        const preview = document.createElement('div');
        const picker = input('', 'file');
        picker.accept = 'image/jpeg,image/png,image/webp';
        const remove = element('button', 'حذف الغلاف');
        const apply = element('button', 'حفظ القص');
        remove.type = apply.type = 'button';
        const error = element('p', '');
        error.setAttribute('role', 'status');
        const crop = document.createElement('div');
        const offset = input(50, 'range');
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 512;
        canvas.className = 'offer-template-cover';
        canvas.setAttribute('aria-label', 'معاينة قص غلاف القالب');
        canvas.setAttribute('role', 'img');
        crop.append(canvas, labeled('موضع القص', offset), apply);
        section.append(element('legend', 'غلاف القالب'), preview,
            labeled('اختيار صورة الغلاف', picker), crop, remove, error);
        current.coverUrl = initialUrl;
        let fileToCrop;
        let selection = 0;
        let decoding = false;
        function draw() {
            const { width, height } = fileToCrop;
            const side = Math.min(width, height);
            const shift = Number(offset.value) / 100;
            const ctx = canvas.getContext('2d', { alpha: false });
            ctx.fillStyle = 'white';
            ctx.fillRect(0, 0, 512, 512);
            ctx.drawImage(fileToCrop, (width - side) * shift, (height - side) * shift, side, side, 0, 0, 512, 512);
        }
        function renderCover() {
            crop.hidden = !fileToCrop;
            remove.hidden = !current.coverKey && !fileToCrop;
            preview.replaceChildren(...(!fileToCrop && current.coverUrl ? [coverImage(current.coverUrl)] : []));
        }
        function discardCrop() {
            fileToCrop?.close();
            fileToCrop = undefined;
            picker.value = '';
            renderCover();
        }
        current.disposeCover = () => {
            selection++;
            fileToCrop?.close();
            fileToCrop = undefined;
        };
        current.checkCover = () => {
            if (!fileToCrop && !current.coverBusy && !decoding) return true;
            error.textContent = 'احفظ قص الغلاف أو احذفه للمتابعة.';
            return false;
        };
        picker.addEventListener('change', async () => {
            const file = picker.files?.[0];
            if (!file) return;
            const choice = ++selection;
            error.textContent = '';
            discardCrop();
            decoding = true;
            try {
                if (file.size > 15 * 1024 * 1024) throw new Error();
                const bitmap = await createImageBitmap(file);
                if (choice !== selection || current !== edit || !editor.open) {
                    bitmap.close();
                    return;
                }
                fileToCrop = bitmap;
                offset.value = '50';
                draw();
                renderCover();
            } catch {
                if (choice === selection) error.textContent = 'تعذّر فتح الصورة. اختر صورة JPEG أو PNG أو WebP.';
            } finally {
                if (choice === selection) decoding = false;
            }
        });
        offset.addEventListener('input', draw);
        remove.addEventListener('click', () => {
            if (current.coverBusy) return;
            selection++;
            decoding = false;
            if (!fileToCrop) current.coverKey = current.coverUrl = undefined;
            error.textContent = '';
            discardCrop();
        });
        apply.addEventListener('click', async () => {
            if (!fileToCrop || current.coverBusy) return;
            current.coverBusy = picker.disabled = remove.disabled = apply.disabled = nextStep.disabled = true;
            error.textContent = '';
            try {
                const image = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
                const response = await fetch(await apiUrl(), { method: 'POST', headers: {
                    Authorization: 'Bearer ' + window.Auth.getToken('accessToken'), 'Content-Type': 'application/json',
                }, body: JSON.stringify({ view: 'offer-templates', action: 'uploadCover',
                    templateId: current.templateId, expectedRevision: current.revision, image }),
                    signal: AbortSignal.timeout(15000) });
                const result = await response.json();
                if (current !== edit || !editor.open) return;
                if (!response.ok) throw new Error(result.error);
                current.coverKey = result.coverKey;
                current.coverUrl = result.coverUrl;
                discardCrop();
            } catch (failure) {
                if (current === edit && editor.open) error.textContent = failure.message === 'VERSION_OR_STATE_CONFLICT'
                    ? 'عُدّل القالب في جلسة أخرى. أغلق المحرّر وأعد تحميله.'
                    : 'تعذّر رفع غلاف القالب. أعد المحاولة.';
            } finally {
                current.coverBusy = picker.disabled = remove.disabled = apply.disabled = false;
                if (current === edit) nextStep.disabled = false;
            }
        });
        renderCover();
        return section;
    }

    function openEditor(row, copy = false) {
        form.reset();
        editorError.textContent = '';
        editor.querySelector('h2').textContent = copy ? 'نسخ القالب' : row ? 'تعديل مسودة القالب' : 'إنشاء قالب';
        edit = {
            templateId: copy ? crypto.randomUUID() : (row?.templateId ?? crypto.randomUUID()),
            revision: copy ? 0 : (row?.revision ?? 0),
            publishedVersion: copy ? 0 : (row?.publishedVersion ?? 0),
            coverKey: copy ? undefined : row?.draft?.coverKey,
        };
        nextStep.disabled = false;
        attempt = null;
        const draft = { ...(row?.draft ?? { goalId: 'sales', benefitKind: 'percentage', fields: {} }) };
        if (copy) delete draft.legacyKey;
        const title = input(draft.title);
        title.required = true;
        title.maxLength = 150;
        const description = element('textarea', draft.description ?? '');
        description.required = true;
        description.maxLength = 600;
        const goal = select(goals, draft.goalId);
        const benefit = select(benefits, draft.benefitKind);
        const panels = stepNames.map(() => document.createElement('section'));
        definitionPanel.replaceChildren(...panels);
        panels[0].append(labeled('اسم القالب', title), labeled('الوصف', description), labeled('الهدف', goal),
            coverEditor(edit, copy ? undefined : row?.coverUrl));
        panels[1].append(labeled('نوع المنفعة', benefit));
        const audienceFields = new Set(['audience', 'days', 'startMinute', 'endMinute']);
        const availabilityFields = new Set(['customerUses', 'privateCodeRequired', ...selections]);

        const policies = Object.entries(fields).map(([key, label]) => {
            const policy = draft.fields[key];
            const selection = selections.includes(key);
            const numeric = !selection && !['audience', 'days', 'privateCodeRequired'].includes(key);
            const modes = selection ? { requiredSelection: 'اختيار إلزامي من الفرع' }
                : { editable: 'قابل للتعديل', fixed: 'ثابت', ...(numeric ? { bounded: 'ضمن حدود' } : {}) };
            const mode = select({ '': 'بلا إعداد', ...modes }, policy?.mode ?? '');
            const value = key === 'audience' ? select(audiences, policy?.default ?? 'all')
                : key === 'privateCodeRequired' ? select({ true: 'نعم', false: 'لا' }, String(policy?.default ?? true))
                : input(policy?.default, numeric ? 'number' : 'text');
            if (key === 'days') value.placeholder = '١، ٢، ٣';
            const minimum = input(policy?.min, 'number');
            const maximum = input(policy?.max, 'number');
            const box = document.createElement('fieldset');
            box.append(element('legend', label), labeled('سياسة الحقل', mode));
            const options = document.createElement('div');
            if (!selection) {
                options.append(labeled('القيمة الافتراضية', value), labeled('الحد الأدنى', minimum), labeled('الحد الأعلى', maximum));
                box.append(options);
            }
            function setVisibility() {
                options.hidden = !mode.value || selection;
                value.required = !options.hidden;
                for (const limit of [minimum, maximum]) {
                    limit.parentElement && (limit.parentElement.hidden = mode.value !== 'bounded');
                    limit.required = mode.value === 'bounded';
                }
            }
            mode.addEventListener('change', setVisibility);
            setVisibility();
            panels[audienceFields.has(key) ? 2 : availabilityFields.has(key) ? 3 : 1].append(box);
            return { key, mode, value, minimum, maximum, numeric };
        });

        edit.definition = () => {
            const definition = { title: title.value.trim(), description: description.value.trim(),
                goalId: goal.value, benefitKind: benefit.value, fields: {} };
            if (edit.coverKey) definition.coverKey = edit.coverKey;
            if (draft.legacyKey) definition.legacyKey = draft.legacyKey;
            for (const { key, mode, value, minimum, maximum, numeric } of policies) {
                if (!mode.value) continue;
                const policy = { mode: mode.value };
                if (mode.value !== 'requiredSelection') {
                    policy.default = numeric ? Number(value.value) : value.value;
                    if (key === 'privateCodeRequired') policy.default = value.value === 'true';
                    if (key === 'days') policy.default = value.value.split(/[,،]/).map(day =>
                        Number(day.trim().replace(/[٠-٩۰-۹]/g, digit => '٠١٢٣٤٥٦٧٨٩'.includes(digit)
                            ? '٠١٢٣٤٥٦٧٨٩'.indexOf(digit) : '۰۱۲۳۴۵۶۷۸۹'.indexOf(digit))));
                }
                if (mode.value === 'bounded') {
                    policy.min = Number(minimum.value);
                    policy.max = Number(maximum.value);
                }
                definition.fields[key] = policy;
            }
            return definition;
        };
        edit.panels = panels;
        showStep(0);
        editor.showModal();
    }

    function showStep(index) {
        edit.step = index;
        const reviewing = index === stepNames.length - 1;
        edit.panels.forEach((panel, position) => { panel.hidden = position !== index; });
        stepCaption.textContent = numbers.format(index + 1) + ' · ' + stepNames[index];
        reason.hidden = save.hidden = !reviewing;
        reason.querySelector('input').required = reviewing;
        nextStep.hidden = reviewing;
        previousStep.hidden = index === 0;
        if (reviewing) {
            const definition = edit.definition();
            edit.panels[index].replaceChildren(...(edit.coverUrl ? [coverImage(edit.coverUrl)] : []),
                element('h3', definition.title),
                element('p', definition.description),
                element('p', benefits[definition.benefitKind] + ' · ' + goals[definition.goalId]));
            if (edit.publishedVersion) {
                const comparison = element('p', 'جارٍ تحميل الإصدار المنشور للمقارنة…');
                comparison.setAttribute('role', 'status');
                edit.panels[index].append(comparison);
                void comparePublished(edit, definition, comparison);
            }
        }
    }

    async function comparePublished(current, definition, comparison) {
        try {
            const url = await apiUrl();
            url.searchParams.set('view', 'offer-templates');
            url.searchParams.set('templateId', current.templateId);
            const response = await fetch(url, {
                headers: { Authorization: 'Bearer ' + window.Auth.getToken('accessToken') },
                cache: 'no-store',
                signal: AbortSignal.timeout(15000),
            });
            const { template } = await response.json();
            if (!response.ok || !template?.published) throw new Error('Template version unavailable');
            if (template.revision !== current.revision || template.publishedVersion !== current.publishedVersion) {
                comparison.textContent = 'تغيّر القالب أثناء التحرير. أعد فتحه لمقارنته بالإصدار الحالي.';
                return;
            }
            const published = template.published;
            const changes = Object.entries({
                title: 'الاسم', description: 'الوصف', goalId: 'الهدف', benefitKind: 'المنفعة', coverKey: 'الغلاف',
            }).filter(([key]) => definition[key] !== published[key]).map(([, label]) => label);
            for (const [key, label] of Object.entries(fields)) {
                const draftPolicy = definition.fields[key];
                const publishedPolicy = published.fields?.[key];
                if (['mode', 'default', 'min', 'max'].some(property =>
                    JSON.stringify(draftPolicy?.[property]) !== JSON.stringify(publishedPolicy?.[property]))) {
                    changes.push(label);
                }
            }
            comparison.textContent = changes.length
                ? 'التغييرات عن الإصدار ' + numbers.format(current.publishedVersion) + ' · ' + changes.join('، ')
                : 'لا تغييرات عن الإصدار المنشور.';
        } catch {
            comparison.textContent = 'تعذّرت المقارنة بالإصدار المنشور.';
        }
    }

    nextStep.addEventListener('click', () => {
        if (!edit.checkCover()) return;
        for (const control of edit.panels[edit.step].querySelectorAll('input, select, textarea')) {
            if (!control.reportValidity()) return;
        }
        showStep(edit.step + 1);
        (nextStep.hidden ? reason.querySelector('input') : nextStep).focus();
    });
    previousStep.addEventListener('click', () => {
        if (save.disabled) return;
        showStep(edit.step - 1);
        (previousStep.hidden ? nextStep : previousStep).focus();
    });

    async function apiUrl() {
        await window.Auth.ensureSession();
        return new URL(window.WIZZCENTRAL_CONFIG.STAFF_API_BASE_URL.replace(/\/$/, '') + '/staff/promotions', window.location.origin);
    }

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (save.hidden || save.disabled) return;
        const submit = form.querySelector('[type="submit"]');
        submit.disabled = true;
        editorError.textContent = '';
        try {
            const payload = { view: 'offer-templates', action: 'save', templateId: edit.templateId,
                expectedRevision: edit.revision, definition: edit.definition(), reason: form.elements.reason.value.trim() };
            const fingerprint = JSON.stringify(payload);
            if (attempt?.fingerprint !== fingerprint) attempt = { fingerprint, id: crypto.randomUUID() };
            const url = await apiUrl();
            const response = await fetch(url, { method: 'POST', headers: {
                Authorization: 'Bearer ' + window.Auth.getToken('accessToken'), 'Content-Type': 'application/json',
            }, body: JSON.stringify({ ...payload, requestId: attempt.id }), signal: AbortSignal.timeout(15000) });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error);
            editor.close();
            await load();
        } catch (error) {
            const messages = {
                VERSION_OR_STATE_CONFLICT: 'عُدّل القالب في جلسة أخرى. أغلق المحرّر وأعد تحميله.',
                TEMPLATE_FIELD_INVALID: 'راجع القيم الافتراضية للحقول المحددة.',
                TEMPLATE_BOUNDS_INVALID: 'تأكد من أن القيمة الافتراضية تقع ضمن الحدين.',
                PERMISSION_REQUIRED: 'حسابك لا يملك صلاحية حفظ المسودة.',
            };
            editorError.textContent = messages[error.message] ?? 'تعذّر تأكيد حفظ المسودة. أعد المحاولة.';
        } finally {
            submit.disabled = false;
        }
    });
    editor.addEventListener('close', () => {
        if (!editor.open) edit?.disposeCover();
    });
    editor.addEventListener('cancel', event => {
        if (form.querySelector('[type="submit"]').disabled) event.preventDefault();
    });
    form.querySelector('[data-template-close]').addEventListener('click', () => {
        if (!form.querySelector('[type="submit"]').disabled) editor.close();
    });
    create.addEventListener('click', () => openEditor());

    seed.addEventListener('click', () => openLifecycle(null, 'seed'));

    function openLifecycle(row, action) {
        lifecycleEdit = { view: 'offer-templates', action };
        if (row) Object.assign(lifecycleEdit, { templateId: row.templateId, expectedRevision: row.revision });
        lifecycleAttempt = undefined;
        lifecycleForm.reset();
        lifecycleError.textContent = '';
        const label = row ? lifecycleLabels[action] : 'استيراد كمسودات';
        lifecycle.querySelector('h2').textContent = row
            ? label + ' قالب ' + (row.draft?.title || row.templateId)
            : 'استيراد القوالب الحالية';
        lifecycleSubmit.textContent = label;
        lifecycle.showModal();
    }

    lifecycleForm.addEventListener('submit', async event => {
        event.preventDefault();
        if (lifecycleSubmit.disabled) return;
        const reason = lifecycleForm.elements.reason.value.trim();
        if (!reason) {
            lifecycleError.textContent = 'أدخل سبب الإجراء.';
            return;
        }
        lifecycleSubmit.disabled = true;
        lifecycleError.textContent = '';
        try {
            if (lifecycleAttempt?.reason !== reason) lifecycleAttempt = { reason, id: crypto.randomUUID() };
            const url = await apiUrl();
            const response = await fetch(url, { method: 'POST', headers: {
                Authorization: 'Bearer ' + window.Auth.getToken('accessToken'), 'Content-Type': 'application/json',
            }, body: JSON.stringify({ ...lifecycleEdit, reason, requestId: lifecycleAttempt.id }),
            signal: AbortSignal.timeout(15000) });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error);
            lifecycle.close();
            await load();
        } catch (error) {
            const messages = {
                VERSION_OR_STATE_CONFLICT: 'تغيرت حالة القالب. أغلق النافذة وأعد تحميل القائمة.',
                TEMPLATE_STATE_INVALID: 'الإجراء غير متاح في حالة القالب الحالية.',
                TEMPLATE_USE_UNAVAILABLE: 'النشر غير متاح لهذا النوع من القوالب حاليًا.',
                PERMISSION_REQUIRED: 'حسابك لا يملك صلاحية تنفيذ الإجراء.',
                ENROLLMENT_REQUIRED: 'أكمل التحقق متعدد العوامل لحسابك أولًا.',
            };
            lifecycleError.textContent = messages[error.message] ?? 'تعذّر تأكيد الإجراء. أعد المحاولة.';
        } finally {
            lifecycleSubmit.disabled = false;
        }
    });
    lifecycle.addEventListener('cancel', event => {
        if (lifecycleSubmit.disabled) event.preventDefault();
    });
    lifecycle.querySelector('[data-template-close]').addEventListener('click', () => {
        if (!lifecycleSubmit.disabled) lifecycle.close();
    });

    function render() {
        if (!loaded) return;
        const needle = search.value.trim().toLowerCase();
        const matching = rows.filter(row =>
            (!filter.value || row.state === filter.value) &&
            (!goalFilter.value || row.draft?.goalId === goalFilter.value) &&
            (!benefitFilter.value || row.draft?.benefitKind === benefitFilter.value) &&
            [row.draft?.title, row.templateId].some(value => value?.toLowerCase().includes(needle)));
        list.replaceChildren();
        if (!matching.length) {
            list.append(element('p', 'لا توجد قوالب مطابقة.'));
            return;
        }
        const table = document.createElement('table');
        table.createCaption().textContent = 'قوالب العروض';
        const heading = table.createTHead().insertRow();
        for (const label of ['القالب', 'نوع المنفعة', 'الحالة', 'الإصدار', ...(actions.create || actions.manage ? ['الإجراءات'] : [])]) {
            const column = element('th', label);
            column.scope = 'col';
            heading.append(column);
        }
        const body = table.createTBody();
        for (const row of matching) {
            const line = body.insertRow();
            const values = [
                row.draft?.title || row.templateId,
                benefits[row.draft?.benefitKind] || '—',
                states[row.state] || '—',
                row.publishedVersion ? numbers.format(row.publishedVersion) : '—',
            ];
            const name = line.insertCell();
            if (actions.edit && row.state !== 'archived') {
                const button = element('button', values[0]);
                button.type = 'button';
                button.addEventListener('click', () => openEditor(row));
                name.append(button);
            } else {
                name.textContent = values[0];
            }
            for (const value of values.slice(1)) line.insertCell().textContent = value;
            if (actions.create || actions.manage) {
                const cell = line.insertCell();
                if (actions.create && row.draft) {
                    const copy = element('button', 'نسخ');
                    copy.type = 'button';
                    copy.setAttribute('aria-label', 'نسخ قالب ' + values[0]);
                    copy.addEventListener('click', () => openEditor(row, true));
                    cell.append(copy);
                }
                if (actions.manage && row.state !== 'archived') {
                    const available = [
                        ...(row.canPublish ? ['publish'] : []),
                        ...(row.state === 'published' ? ['pause'] : []),
                        'archive',
                    ];
                    for (const action of available) {
                        const button = element('button', lifecycleLabels[action]);
                        button.type = 'button';
                        button.addEventListener('click', () => openLifecycle(row, action));
                        cell.append(button);
                    }
                }
            }
        }
        list.append(table);
    }

    async function load() {
        if (refresh.disabled) return;
        refresh.disabled = true;
        list.setAttribute('aria-busy', 'true');
        status.textContent = 'جارٍ تحميل القوالب…';
        try {
            const url = await apiUrl();
            const headers = { Authorization: 'Bearer ' + window.Auth.getToken('accessToken') };
            url.searchParams.set('view', 'offer-templates');
            const nextRows = [];
            let after;
            const visited = new Set();
            do {
                if (after) url.searchParams.set('after', after);
                const response = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(15000) });
                const data = await response.json();
                if (!loaded && (data.error === 'TEMPLATE_CATALOG_DISABLED' ||
                    response.status === 401 || response.status === 403)) return;
                root.hidden = false;
                if (!response.ok || !Array.isArray(data.templates)) throw new Error('Template load failed');
                actions = data.actions ?? {};
                nextRows.push(...data.templates);
                after = data.next;
                if (after && visited.has(after)) throw new Error('Repeated template cursor');
                visited.add(after);
            } while (after);
            rows = nextRows;
            loaded = true;
            create.hidden = !actions.create;
            seed.hidden = !actions.create;
            status.textContent = '';
            render();
        } catch {
            status.textContent = 'تعذّر تحميل قوالب العروض. أعد المحاولة.';
        } finally {
            refresh.disabled = false;
            list.setAttribute('aria-busy', 'false');
        }
    }

    search.addEventListener('input', render);
    filter.addEventListener('change', render);
    goalFilter.addEventListener('change', render);
    benefitFilter.addEventListener('change', render);
    refresh.addEventListener('click', load);
    void load();
})();
