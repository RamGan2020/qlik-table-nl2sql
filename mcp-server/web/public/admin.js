// Админ-панель: пользователи, роли инструмента (полномочия) и роли доступа
// к данным (области данных). Все операции идут через защищённые /api/admin/*.

const state = {
  overview: null,
  tab: 'users',
  editing: null,
  busy: false,
};

const el = {
  adminWho: document.getElementById('adminWho'),
  logout: document.getElementById('adminLogout'),
  notice: document.getElementById('notice'),
  tabs: document.getElementById('tabs'),
  content: document.getElementById('content'),
  countUsers: document.getElementById('countUsers'),
  countToolRoles: document.getElementById('countToolRoles'),
  countDataRoles: document.getElementById('countDataRoles'),
  modalBackdrop: document.getElementById('modalBackdrop'),
  modalTitle: document.getElementById('modalTitle'),
  modalError: document.getElementById('modalError'),
  modalForm: document.getElementById('modalForm'),
  modalFields: document.getElementById('modalFields'),
  modalClose: document.getElementById('modalClose'),
  modalCancel: document.getElementById('modalCancel'),
  modalSubmit: document.getElementById('modalSubmit'),
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function showNotice(message, kind = 'info') {
  el.notice.textContent = message;
  el.notice.className = `notice ${kind === 'error' ? 'error' : kind === 'ok' ? 'ok' : ''}`.trim();
  el.notice.classList.remove('hidden');
}

function hideNotice() {
  el.notice.classList.add('hidden');
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...options, headers });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401) {
    window.location.href = '/login';
    throw new Error('Требуется авторизация');
  }
  if (!res.ok) {
    throw new Error(data.error || `Ошибка запроса (HTTP ${res.status})`);
  }
  return data;
}

function permissionLabel(key) {
  const item = state.overview?.meta?.permissions?.find((p) => p.key === key);
  return item?.label || key;
}

function scopeLabel(key) {
  const item = state.overview?.meta?.dataScopes?.find((s) => s.key === key);
  return item?.label || key;
}

function currentMe() {
  return state.overview?.me || null;
}

function canGrantPermission(key) {
  const me = currentMe();
  if (!me) return false;
  if (me.isSuperadmin) return true;
  return Array.isArray(me.permissions) && me.permissions.includes(key);
}

function canGrantScope(key) {
  const me = currentMe();
  if (!me) return false;
  if (me.isSuperadmin) return true;
  return Array.isArray(me.dataScopes) && me.dataScopes.includes(key);
}

function canAssignToolRole(role) {
  const me = currentMe();
  if (!me) return false;
  if (me.isSuperadmin) return true;
  return Array.isArray(role?.permissions) && role.permissions.every(canGrantPermission);
}

function canAssignDataRole(role) {
  const me = currentMe();
  if (!me) return false;
  if (me.isSuperadmin) return true;
  return Array.isArray(role?.scopes) && role.scopes.every(canGrantScope);
}

function chips(labels, emptyText = '—') {
  if (!labels.length) return `<span class="muted">${escapeHtml(emptyText)}</span>`;
  return `<div class="chip-list">${labels.map((label) => `<span class="chip">${escapeHtml(label)}</span>`).join('')}</div>`;
}

function updateCounts() {
  const o = state.overview;
  if (!o) return;
  el.countUsers.textContent = String(o.users.length);
  el.countToolRoles.textContent = String(o.toolRoles.length);
  el.countDataRoles.textContent = String(o.dataRoles.length);
  el.tabs.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === state.tab);
  });
}

function render() {
  const o = state.overview;
  if (!o) return;
  updateCounts();
  if (state.tab === 'toolRoles') renderToolRoles();
  else if (state.tab === 'dataRoles') renderDataRoles();
  else renderUsers();
}

// ---------------- Пользователи ----------------

function renderUsers() {
  const users = state.overview.users;
  const rows = users.map((u) => {
    const toolNames = (u.roles?.tool || []).map((r) => r.name);
    const dataNames = (u.roles?.data || []).map((r) => r.name);
    const actions = u.isSuperadmin
      ? '<span class="muted">задан в .env</span>'
      : `<button class="btn-sm" type="button" data-action="edit-user" data-username="${escapeHtml(u.username)}">Изменить</button>
         <button class="btn-sm danger" type="button" data-action="delete-user" data-username="${escapeHtml(u.username)}">Удалить</button>`;
    return `<tr class="${u.isActive ? '' : 'inactive'}">
      <td>
        <div class="cell-name">
          ${escapeHtml(u.username)}
          ${u.isSuperadmin ? '<span class="chip warn">Суперадминистратор</span>' : ''}
        </div>
      </td>
      <td>${u.isActive ? '<span class="chip ok">Активен</span>' : '<span class="chip muted-chip">Отключён</span>'}</td>
      <td>${chips(toolNames, 'Не назначены')}</td>
      <td>${chips(dataNames, 'Не назначены')}</td>
      <td class="cell-date">${escapeHtml(formatDate(u.lastLoginAt))}</td>
      <td><div class="cell-actions">${actions}</div></td>
    </tr>`;
  }).join('');

  el.content.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Пользователи</h2>
        <p>Создавайте учётные записи и назначайте им роли инструмента и доступа к данным. Суперадминистратор берётся из <code>.env</code>.</p>
      </div>
      <button class="btn-primary" type="button" data-action="new-user">+ Новый пользователь</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Пользователь</th>
            <th>Статус</th>
            <th>Роли инструмента</th>
            <th>Роли доступа к данным</th>
            <th>Последний вход</th>
            <th>Действия</th>
          </tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="6"><div class="empty">Пользователей пока нет</div></td></tr>'}</tbody>
      </table>
    </div>`;
}

function roleCheckList(items, name, selectedIds, titleKey, descKey, metaKey, isRoleAvailable = null) {
  if (!items.length) return `<div class="empty">Ролей пока нет — создайте их в соответствующей вкладке.</div>`;
  return items.map((role) => {
    const selected = selectedIds.includes(role.id);
    const available = typeof isRoleAvailable === 'function' ? isRoleAvailable(role) : true;
    const disabled = !available;
    const checked = selected ? ' checked' : '';
    const disabledAttr = disabled ? ' disabled' : '';
    const meta = metaKey
      ? `<span class="check-meta">${escapeHtml(metaKey(role))}</span>`
      : '';
    const unavailableNote = disabled
      ? '<span class="check-unavailable">Недоступна: содержит права, которых нет у вашей учётной записи</span>'
      : '';
    return `<label class="check-card${disabled ? ' disabled' : ''}"${disabled ? ' title="Недоступно для вашей учётной записи"' : ''}>
      <input type="checkbox" name="${escapeHtml(name)}" value="${role.id}"${checked}${disabledAttr}>
      <span class="check-body">
        <span class="check-title">${escapeHtml(role[titleKey])}</span>
        <span class="check-desc">${escapeHtml(role[descKey] || '')}</span>
        ${meta}
        ${unavailableNote}
      </span>
    </label>`;
  }).join('');
}

function openUserModal(user = null) {
  const editing = Boolean(user);
  const o = state.overview;
  const selectedTool = (user?.roles?.tool || []).map((r) => r.id);
  const selectedData = (user?.roles?.data || []).map((r) => r.id);
  state.editing = { type: 'user', username: user?.username || null };
  el.modalTitle.textContent = editing ? `Пользователь: ${user.username}` : 'Новый пользователь';
  el.modalSubmit.textContent = editing ? 'Сохранить' : 'Создать';
  el.modalError.classList.add('hidden');
  const showCurrentPassword = editing && Object.prototype.hasOwnProperty.call(user, 'currentPassword');
  const currentPasswordValue = showCurrentPassword && typeof user.currentPassword === 'string'
    ? user.currentPassword
    : '';
  const passwordFields = editing
    ? `<button class="btn-secondary password-change-toggle" id="togglePasswordChangeBtn" type="button">Изменить пароль</button>
       <div class="password-change-block hidden" id="passwordChangeBlock">
         <label class="field">Новый пароль
           <input type="password" name="password" autocomplete="new-password" placeholder="Не короче 6 символов">
         </label>
         <label class="field">Повторите новый пароль
           <input type="password" name="passwordConfirm" autocomplete="new-password" placeholder="Введите новый пароль ещё раз">
         </label>
       </div>`
    : `<label class="field">Пароль
         <input type="password" name="password" autocomplete="new-password" placeholder="Не короче 6 символов">
         <span class="field-hint">Минимум 6 символов.</span>
       </label>
       <label class="field">Повторите пароль
         <input type="password" name="passwordConfirm" autocomplete="new-password" placeholder="Введите пароль ещё раз">
       </label>`;
  el.modalFields.innerHTML = `
    <label class="field">Логин
      <input type="text" name="username" value="${escapeHtml(user?.username || '')}" ${editing ? 'readonly' : ''} autocomplete="off" placeholder="например, ivan.petrov">
      <span class="field-hint">2–64 символа: латинские буквы, цифры, точка, дефис, подчёркивание.</span>
    </label>
    ${showCurrentPassword ? `<label class="field">Текущий пароль
      <input type="text" id="currentPasswordView" class="readonly-current-password" value="${escapeHtml(currentPasswordValue)}" placeholder="${currentPasswordValue ? '' : 'Не сохранён (задан до обновления)'}" readonly autocomplete="off">
      <span class="field-hint">${currentPasswordValue
        ? 'Текущий пароль виден только суперадминистратору.'
        : 'Пароль был задан до включения просмотра. Нажмите «Изменить пароль», чтобы задать и увидеть новый.'}</span>
    </label>` : ''}
    ${passwordFields}
    <label class="field-check">
      <input type="checkbox" name="isActive" ${!editing || user.isActive ? 'checked' : ''}>
      <span>Учётная запись активна (может входить в систему)</span>
    </label>
    <div class="check-group">
      <div class="check-group-title">Роли инструмента</div>
      <div class="check-list">
        ${roleCheckList(o.toolRoles, 'toolRoles', selectedTool, 'name', 'description', (r) => `Полномочий: ${r.permissions.length}`, canAssignToolRole)}
      </div>
    </div>
    <div class="check-group">
      <div class="check-group-title">Роли доступа к данным</div>
      <div class="check-list">
        ${roleCheckList(o.dataRoles, 'dataRoles', selectedData, 'name', 'description', (r) => `Областей данных: ${r.scopes.length}`, canAssignDataRole)}
      </div>
    </div>`;
  const toggleBtn = el.modalFields.querySelector('#togglePasswordChangeBtn');
  const passwordBlock = el.modalFields.querySelector('#passwordChangeBlock');
  if (toggleBtn && passwordBlock) {
    toggleBtn.addEventListener('click', () => {
      const opening = passwordBlock.classList.contains('hidden');
      passwordBlock.classList.toggle('hidden', !opening);
      toggleBtn.textContent = opening ? 'Отменить изменение пароля' : 'Изменить пароль';
      if (opening) {
        passwordBlock.querySelector('input[name="password"]')?.focus();
      } else {
        passwordBlock.querySelectorAll('input').forEach((input) => { input.value = ''; });
      }
    });
  }
  openModal();
}

// ---------------- Роли инструмента ----------------

function renderToolRoles() {
  const roles = state.overview.toolRoles;
  const rows = roles.map((r) => `<tr>
    <td>
      <div class="cell-name">${escapeHtml(r.name)}</div>
      ${r.description ? `<div class="inline-desc">${escapeHtml(r.description)}</div>` : ''}
    </td>
    <td>${chips(r.permissions.map(permissionLabel), 'Нет полномочий')}</td>
    <td>${Number(r.usersCount) || 0}</td>
    <td><div class="cell-actions">
      <button class="btn-sm" type="button" data-action="edit-tool-role" data-id="${r.id}">Изменить</button>
      <button class="btn-sm danger" type="button" data-action="delete-tool-role" data-id="${r.id}">Удалить</button>
    </div></td>
  </tr>`).join('');

  el.content.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Роли инструмента</h2>
        <p>Наборы полномочий: какие инструменты, отчёты, выгрузки и разделы доступны пользователю. Названия ролей показываются в профиле.</p>
      </div>
      <button class="btn-primary" type="button" data-action="new-tool-role">+ Новая роль</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Роль</th><th>Полномочия</th><th>Пользователей</th><th>Действия</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4"><div class="empty">Ролей инструмента пока нет</div></td></tr>'}</tbody>
      </table>
    </div>`;
}

function groupedCheckboxes(items, name, selected, valueKey = 'key', descKey = 'description', isAvailable = null) {
  const groups = new Map();
  for (const item of items || []) {
    const group = item.group || 'Прочее';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  const selectedSet = new Set(selected || []);
  let out = '';
  for (const [group, list] of groups) {
    const hasUnavailable = typeof isAvailable === 'function' && list.some((item) => !isAvailable(item));
    out += `<div class="check-group">
      <div class="check-group-title">${escapeHtml(group)}${hasUnavailable ? ' <span class="check-group-note">часть недоступна</span>' : ''}</div>
      <div class="check-list">${list.map((item) => {
        const checked = selectedSet.has(item[valueKey]) ? ' checked' : '';
        const available = typeof isAvailable === 'function' ? isAvailable(item) : true;
        const disabled = !available;
        return `<label class="check-card${disabled ? ' disabled' : ''}"${disabled ? ' title="Недоступно для вашей учётной записи"' : ''}>
          <input type="checkbox" name="${escapeHtml(name)}" value="${escapeHtml(item[valueKey])}"${checked}${disabled ? ' disabled' : ''}>
          <span class="check-body">
            <span class="check-title">${escapeHtml(item.label || item[valueKey])}</span>
            <span class="check-desc">${escapeHtml(item[descKey] || '')}</span>
            ${disabled ? '<span class="check-unavailable">Недоступно для вашей учётной записи</span>' : ''}
          </span>
        </label>`;
      }).join('')}</div>
    </div>`;
  }
  return out;
}

function openToolRoleModal(role = null) {
  const editing = Boolean(role);
  state.editing = { type: 'tool-role', id: role?.id || null };
  el.modalTitle.textContent = editing ? `Роль инструмента: ${role.name}` : 'Новая роль инструмента';
  el.modalSubmit.textContent = editing ? 'Сохранить' : 'Создать';
  el.modalError.classList.add('hidden');
  el.modalFields.innerHTML = `
    <label class="field">Название роли
      <input type="text" name="name" value="${escapeHtml(role?.name || '')}" maxlength="100" placeholder="например, Старший аналитик">
    </label>
    <label class="field">Описание
      <textarea name="description" maxlength="500" placeholder="Коротко опишите назначение роли">${escapeHtml(role?.description || '')}</textarea>
    </label>
    <div class="check-group">
      <div class="check-group-title">Полномочия роли</div>
      ${state.overview.meta.permissions.some((p) => !canGrantPermission(p.key))
        ? '<div class="check-hint">Полномочия, которых нет у вашей учётной записи, отключены и недоступны для выбора.</div>'
        : ''}
      ${groupedCheckboxes(
        state.overview.meta.permissions,
        'permissions',
        role?.permissions || [],
        'key',
        'description',
        (item) => canGrantPermission(item.key),
      )}
    </div>`;
  openModal();
}

// ---------------- Роли доступа к данным ----------------

function renderDataRoles() {
  const roles = state.overview.dataRoles;
  const rows = roles.map((r) => `<tr>
    <td>
      <div class="cell-name">${escapeHtml(r.name)}</div>
      ${r.description ? `<div class="inline-desc">${escapeHtml(r.description)}</div>` : ''}
    </td>
    <td>${chips(r.scopes.map(scopeLabel), 'Нет доступов к данным')}</td>
    <td>${Number(r.usersCount) || 0}</td>
    <td><div class="cell-actions">
      <button class="btn-sm" type="button" data-action="edit-data-role" data-id="${r.id}">Изменить</button>
      <button class="btn-sm danger" type="button" data-action="delete-data-role" data-id="${r.id}">Удалить</button>
    </div></td>
  </tr>`).join('');

  el.content.innerHTML = `
    <div class="panel-head">
      <div>
        <h2>Роли доступа к данным</h2>
        <p>Наборы областей данных (моделей и таблиц), к которым пользователь может обращаться через ассистента. Запросы к остальным таблицам отклоняются.</p>
      </div>
      <button class="btn-primary" type="button" data-action="new-data-role">+ Новая роль</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Роль</th><th>Доступы к данным</th><th>Пользователей</th><th>Действия</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4"><div class="empty">Ролей доступа к данным пока нет</div></td></tr>'}</tbody>
      </table>
    </div>`;
}

function openDataRoleModal(role = null) {
  const editing = Boolean(role);
  state.editing = { type: 'data-role', id: role?.id || null };
  el.modalTitle.textContent = editing ? `Роль доступа к данным: ${role.name}` : 'Новая роль доступа к данным';
  el.modalSubmit.textContent = editing ? 'Сохранить' : 'Создать';
  el.modalError.classList.add('hidden');
  el.modalFields.innerHTML = `
    <label class="field">Название роли
      <input type="text" name="name" value="${escapeHtml(role?.name || '')}" maxlength="100" placeholder="например, Аналитика продаж">
    </label>
    <label class="field">Описание
      <textarea name="description" maxlength="500" placeholder="Коротко опишите, какие данные доступны">${escapeHtml(role?.description || '')}</textarea>
    </label>
    <div class="check-group">
      <div class="check-group-title">Доступы к данным</div>
      ${state.overview.meta.dataScopes.some((s) => !canGrantScope(s.key))
        ? '<div class="check-hint">Доступы к данным, которых нет у вашей учётной записи, отключены и недоступны для выбора.</div>'
        : ''}
      ${groupedCheckboxes(
        state.overview.meta.dataScopes,
        'scopes',
        role?.scopes || [],
        'key',
        'description',
        (item) => canGrantScope(item.key),
      )}
    </div>`;
  openModal();
}

// ---------------- Модальное окно ----------------

function openModal() {
  el.modalBackdrop.classList.remove('hidden');
  const first = [...el.modalFields.querySelectorAll('input:not([readonly]):not([type="checkbox"]), textarea')]
    .find((node) => node.offsetParent !== null);
  first?.focus();
}

function closeModal() {
  el.modalBackdrop.classList.add('hidden');
  el.modalError.classList.add('hidden');
  state.editing = null;
  el.modalForm.reset();
}

function showModalError(message) {
  el.modalError.textContent = message;
  el.modalError.classList.remove('hidden');
}

// ---------------- Загрузка и действия ----------------

async function loadOverview() {
  try {
    const data = await api('/api/admin/overview');
    state.overview = data;
    el.adminWho.innerHTML = `Вы: <strong>${escapeHtml(data.me?.username || data.superadmin)}</strong>`;
    render();
  } catch (e) {
    el.tabs.classList.add('hidden');
    el.content.innerHTML = `<div class="empty">Нет доступа к администрированию: ${escapeHtml(e.message)}</div>`;
  }
}

async function handleUserSubmit() {
  const fd = new FormData(el.modalForm);
  const editing = state.editing?.type === 'user' && state.editing?.username;
  const username = editing ? state.editing.username : String(fd.get('username') || '').trim();
  if (!username) throw new Error('Укажите логин пользователя');
  const passwordBlock = document.getElementById('passwordChangeBlock');
  const changingPassword = !editing || Boolean(passwordBlock && !passwordBlock.classList.contains('hidden'));
  const passwordInput = el.modalFields.querySelector('input[name="password"]');
  const confirmInput = el.modalFields.querySelector('input[name="passwordConfirm"]');
  const password = changingPassword ? String(passwordInput?.value || '') : '';
  const passwordConfirm = changingPassword ? String(confirmInput?.value || '') : '';
  if (changingPassword) {
    if (password.length < 6) {
      throw new Error(editing ? 'Новый пароль должен быть не короче 6 символов' : 'Пароль должен быть не короче 6 символов');
    }
    if (password !== passwordConfirm) {
      throw new Error('Пароли не совпадают');
    }
  }
  const isActive = fd.get('isActive') === 'on';
  const toolRoleIds = fd.getAll('toolRoles').map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0);
  const dataRoleIds = fd.getAll('dataRoles').map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0);

  if (editing) {
    const body = { isActive, toolRoleIds, dataRoleIds };
    if (changingPassword) body.password = password;
    await api(`/api/admin/users/${encodeURIComponent(username)}`, { method: 'PATCH', body: JSON.stringify(body) });
    return `Пользователь «${username}» обновлён`;
  }
  await api('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify({ username, password, isActive, toolRoleIds, dataRoleIds }),
  });
  return `Пользователь «${username}» создан`;
}

async function handleToolRoleSubmit() {
  const fd = new FormData(el.modalForm);
  const name = String(fd.get('name') || '').trim();
  if (!name) throw new Error('Укажите название роли');
  const description = String(fd.get('description') || '').trim();
  const permissions = fd.getAll('permissions').map(String);
  const editingId = state.editing?.type === 'tool-role' ? state.editing.id : null;
  if (editingId) {
    await api(`/api/admin/tool-roles/${editingId}`, {
      method: 'PUT',
      body: JSON.stringify({ name, description, permissions }),
    });
    return `Роль инструмента «${name}» обновлена`;
  }
  await api('/api/admin/tool-roles', {
    method: 'POST',
    body: JSON.stringify({ name, description, permissions }),
  });
  return `Роль инструмента «${name}» создана`;
}

async function handleDataRoleSubmit() {
  const fd = new FormData(el.modalForm);
  const name = String(fd.get('name') || '').trim();
  if (!name) throw new Error('Укажите название роли');
  const description = String(fd.get('description') || '').trim();
  const scopes = fd.getAll('scopes').map(String);
  const editingId = state.editing?.type === 'data-role' ? state.editing.id : null;
  if (editingId) {
    await api(`/api/admin/data-roles/${editingId}`, {
      method: 'PUT',
      body: JSON.stringify({ name, description, scopes }),
    });
    return `Роль доступа к данным «${name}» обновлена`;
  }
  await api('/api/admin/data-roles', {
    method: 'POST',
    body: JSON.stringify({ name, description, scopes }),
  });
  return `Роль доступа к данным «${name}» создана`;
}

async function deleteUser(username) {
  const user = state.overview.users.find((u) => u.username === username);
  const roleHint = [user?.roles?.tool?.length, user?.roles?.data?.length].some(Boolean)
    ? ' Назначенные роли будут сняты, история чатов пользователя удалится.'
    : '';
  if (!window.confirm(`Удалить пользователя «${username}»?${roleHint}`)) return;
  await api(`/api/admin/users/${encodeURIComponent(username)}`, { method: 'DELETE' });
  showNotice(`Пользователь «${username}» удалён`, 'ok');
}

async function deleteRole(type, id) {
  const isTool = type === 'tool';
  const list = isTool ? state.overview.toolRoles : state.overview.dataRoles;
  const role = list.find((r) => r.id === id);
  if (!role) return;
  const label = isTool ? 'роль инструмента' : 'роль доступа к данным';
  const usage = Number(role.usersCount) || 0;
  const usageText = usage ? ` Роль назначена ${usage} польз., у них она будет снята.` : '';
  if (!window.confirm(`Удалить ${label} «${role.name}»?${usageText}`)) return;
  await api(`/api/admin/${isTool ? 'tool-roles' : 'data-roles'}/${id}`, { method: 'DELETE' });
  showNotice(`${label[0].toUpperCase()}${label.slice(1)} «${role.name}» удалена`, 'ok');
}

async function handleAction(action, target) {
  if (action === 'new-user') return openUserModal();
  if (action === 'edit-user') {
    const username = target.dataset.username;
    const user = state.overview.users.find((u) => u.username === username);
    if (user) openUserModal(user);
    return;
  }
  if (action === 'delete-user') return deleteUser(target.dataset.username);
  if (action === 'new-tool-role') return openToolRoleModal();
  if (action === 'edit-tool-role') {
    const id = Number(target.dataset.id);
    const role = state.overview.toolRoles.find((r) => r.id === id);
    if (role) openToolRoleModal(role);
    return;
  }
  if (action === 'delete-tool-role') return deleteRole('tool', Number(target.dataset.id));
  if (action === 'new-data-role') return openDataRoleModal();
  if (action === 'edit-data-role') {
    const id = Number(target.dataset.id);
    const role = state.overview.dataRoles.find((r) => r.id === id);
    if (role) openDataRoleModal(role);
    return;
  }
  if (action === 'delete-data-role') return deleteRole('data', Number(target.dataset.id));
}

function bindEvents() {
  el.tabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.tab[data-tab]');
    if (!tab) return;
    state.tab = tab.dataset.tab;
    hideNotice();
    render();
  });

  el.content.addEventListener('click', async (e) => {
    const target = e.target.closest('[data-action]');
    if (!target || state.busy) return;
    state.busy = true;
    try {
      await handleAction(target.dataset.action, target);
      if (target.dataset.action?.startsWith('delete-')) {
        await loadOverview();
      }
    } catch (err) {
      showNotice(err.message || 'Ошибка выполнения действия', 'error');
    } finally {
      state.busy = false;
    }
  });

  el.modalForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.busy) return;
    el.modalError.classList.add('hidden');
    state.busy = true;
    el.modalSubmit.disabled = true;
    try {
      const type = state.editing?.type;
      let message = 'Сохранено';
      if (type === 'user') message = await handleUserSubmit();
      else if (type === 'tool-role') message = await handleToolRoleSubmit();
      else if (type === 'data-role') message = await handleDataRoleSubmit();
      closeModal();
      hideNotice();
      await loadOverview();
      showNotice(message, 'ok');
    } catch (err) {
      showModalError(err.message || 'Не удалось сохранить');
    } finally {
      state.busy = false;
      el.modalSubmit.disabled = false;
    }
  });

  el.modalClose.addEventListener('click', closeModal);
  el.modalCancel.addEventListener('click', closeModal);
  el.modalBackdrop.addEventListener('click', (e) => {
    if (e.target === el.modalBackdrop) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.modalBackdrop.classList.contains('hidden')) closeModal();
  });

  el.logout.addEventListener('click', async () => {
    el.logout.disabled = true;
    try {
      await fetch('/api/logout', { method: 'POST' });
    } catch {
      // переходим на страницу входа в любом случае
    }
    window.location.href = '/login';
  });
}

bindEvents();
loadOverview();
