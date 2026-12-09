'use strict';

async function prepareHomeTopicIcon(file) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
    throw Error('اختر صورة JPG أو PNG أو WebP حتى ١٠ ميغابايت.');
  }
  const url = URL.createObjectURL(file);
  try {
    const photo = new Image();
    photo.src = url;
    await photo.decode();
    if (photo.naturalWidth * photo.naturalHeight > 40000000) throw Error('الصورة كبيرة جدًا.');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 384;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 384, 384);
    const side = Math.min(photo.naturalWidth, photo.naturalHeight);
    ctx.drawImage(photo, (photo.naturalWidth - side) / 2, (photo.naturalHeight - side) / 2, side, side, 0, 0, 384, 384);
    return canvas.toDataURL('image/jpeg', .85).split(',')[1];
  } finally {
    URL.revokeObjectURL(url);
  }
}

window.renderHomeTopicEditor = function renderHomeTopicEditor(root, settings, classifications, onChanged, { upload, setUploading }) {
  const make = (tag, text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  const isTopic = row => ['cuisine', 'brand'].includes(row.kind);
  const catalog = classifications;
  const remembered = new Map(settings.items.filter(row => row.kind === 'cuisine').map(row => [row.value, row]));
  const search = make('input');
  search.type = 'search';
  search.placeholder = 'ابحث عن تصنيف';
  search.setAttribute('aria-label', search.placeholder);
  const list = make('div');
  list.className = 'topic-checklist';
  const selected = make('div');
  const status = make('p');
  status.setAttribute('role', 'status');
  status.className = 'topic-count';
  const feedback = make('p');
  feedback.setAttribute('role', 'status');
  feedback.className = 'topic-feedback';
  let uploading = false;
  const editor = make('div');
  editor.className = 'home-topic-editor';
  const available = make('section');
  available.className = 'topic-panel';
  selected.className = 'topic-panel';
  search.className = 'topic-search';

  function button(text, label, action) {
    const control = make('button', text);
    control.type = 'button';
    control.className = 'topic-button';
    control.setAttribute('aria-label', label);
    control.onclick = action;
    return control;
  }

  function iconControls(row) {
    const actions = make('div');
    actions.className = 'topic-icon-controls';
    const file = make('input');
    file.type = 'file';
    file.hidden = true;
    file.accept = 'image/jpeg,image/png,image/webp';
    file.setAttribute('aria-label', 'ملف أيقونة ' + row.label);
    const choose = button(row.imageKey ? 'تغيير الأيقونة' : 'رفع أيقونة',
      'رفع أيقونة · ' + row.label, () => file.click());
    file.onchange = async () => {
      const image = file.files[0];
      if (!image || uploading) return;
      uploading = true;
      setUploading(true);
      feedback.textContent = 'جارٍ رفع أيقونة ' + row.label + '…';
      render();
      try {
        const { imageKey, imageUrl } = await upload(await prepareHomeTopicIcon(image));
        if (!imageKey || !imageUrl) throw Error('تعذّر حفظ الأيقونة.');
        Object.assign(row, { imageKey, imageUrl });
        onChanged();
        feedback.textContent = 'رُفعت الأيقونة. احفظ المسودة ثم انشر الرئيسية.';
      } catch (error) {
        feedback.textContent = error.message || 'تعذّر رفع الأيقونة. جرّب مرة أخرى.';
      } finally {
        uploading = false;
        setUploading(false);
        render();
      }
    };
    choose.disabled = uploading;
    actions.append(choose, file);
    if (row.imageKey) {
      const remove = button('إزالة', 'إزالة أيقونة · ' + row.label, () => {
        Object.assign(row, { imageKey: null, imageUrl: null });
        onChanged();
        feedback.textContent = 'أُزيلت الأيقونة من المسودة.';
        render();
      });
      remove.disabled = uploading;
      actions.append(remove);
    }
    return actions;
  }

  function updateTopics(topics) {
    settings.items = [...settings.items.filter(row => !isTopic(row)), ...topics];
    onChanged();
    render();
  }

  function render() {
    const topics = settings.items.filter(isTopic);
    const visible = topics.filter(row => row.enabled);
    const query = search.value.trim().toLocaleLowerCase('ar');
    status.textContent = new Intl.NumberFormat('ar-IQ').format(visible.length) + ' من ٢٠';
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    for (const entry of catalog) {
      if (query && !entry.label.toLocaleLowerCase('ar').includes(query)) continue;
      const row = topics.find(item => item.kind === 'cuisine' && item.value === entry.id);
      const input = make('input');
      input.type = 'checkbox';
      input.checked = row?.enabled === true;
      input.disabled = uploading || (!input.checked && topics.length >= 20 && !row);
      input.onchange = () => {
        if (!input.checked) return updateTopics(topics.filter(item => item !== row));
        if (row) {
          row.enabled = true;
          return updateTopics(topics);
        }
        const item = remembered.get(entry.id) ?? {
          id: crypto.randomUUID(), kind: 'cuisine', value: entry.id,
          label: Array.from(entry.label).slice(0, 35).join(''), icon: 'restaurant',
          audience: 'all', parentActivities: [...(entry.activityIds ?? [])], regionIds: [],
        };
        item.enabled = true;
        remembered.set(entry.id, item);
        updateTopics([...topics, item]);
      };
      const label = make('label');
      label.className = 'topic-option';
      label.append(input, make('span', entry.label));
      list.append(label);
    }
    if (!list.children.length) list.append(make('p', 'لا توجد تصنيفات مطابقة.'));
    list.scrollTop = scrollTop;
    selected.replaceChildren();
    const heading = make('div');
    heading.className = 'topic-panel-title';
    heading.append(make('h3', 'ترتيب التصنيفات الظاهرة'), status);
    selected.append(heading, make('p', 'أول ١٠ في الصف الأول. اضغط «رفع أيقونة» بجانب أي تصنيف.'));
    if (!topics.length) selected.append(make('p', 'اختر تصنيفًا من القائمة للبدء.'));
    const order = make('ol');
    order.className = 'topic-order';
    topics.forEach(row => {
      const i = visible.indexOf(row);
      const item = make('li');
      const preview = make('span');
      preview.className = 'topic-preview';
      if (row.imageUrl) {
        const image = make('img');
        image.src = row.imageUrl;
        image.alt = '';
        preview.append(image);
      } else {
        preview.textContent = Array.from(row.label)[0] ?? '—';
      }
      const details = make('div');
      details.className = 'topic-name';
      details.append(make('strong', row.label));
      details.append(make('small', row.enabled ? 'الصف ' + (i < 10 ? 'الأول' : 'الثاني') : 'مخفي'));
      const moves = make('div');
      moves.className = 'topic-order-controls';
      item.append(preview, details, moves, iconControls(row));
      for (const [delta, label] of [[-1, 'لأعلى'], [1, 'لأسفل']]) {
        const move = make('button', delta < 0 ? '↑' : '↓');
        move.type = 'button';
        move.className = 'topic-button topic-move';
        move.title = label;
        move.setAttribute('aria-label', label + ' · ' + row.label);
        const next = i >= 0 && visible[i + delta];
        move.disabled = uploading || !next;
        move.onclick = () => {
          const index = topics.indexOf(row);
          const other = topics.indexOf(next);
          [topics[index], topics[other]] = [topics[other], topics[index]];
          updateTopics(topics);
        };
        moves.append(move);
      }
      if (!row.enabled || row.kind === 'brand' || !catalog.some(entry => entry.id === row.value)) {
        const remove = make('button', 'إزالة');
        remove.type = 'button';
        remove.onclick = () => updateTopics(topics.filter(item => item !== row));
        remove.className = 'topic-button';
        remove.disabled = uploading;
        moves.append(remove);
      }
      order.append(item);
    });
    selected.append(order);
  }

  search.addEventListener('input', render);
  available.append(make('h3', 'اختيار التصنيفات'), search, list);
  editor.append(available, selected);
  root.append(editor, feedback);
  render();
};
