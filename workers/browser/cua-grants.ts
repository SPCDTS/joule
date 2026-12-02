import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { CuaBridgeToken, CuaDeviceId, CuaDirectory, CuaGrantList, CuaNameResult } from '../src/cua/contracts';
import { api, ApiError, readApi } from './api';
import { $, el, fail, pill, readToken, show } from './app';
import { consoleView, cs } from './console';

type Device = CuaDirectory['devices'][number] & { missing?: boolean };
type ScopeChoice = { key: string; name?: string; type: 'group' | 'private' };
type Platform = 'mac' | 'windows';
type CardFilter = 'all' | 'online' | 'offline' | 'pending';
type SessionFilter = 'all' | 'group' | 'private';

type PendingCard = {
  id: string;
  platform: Platform;
  ticket: string;
  expires: number;
  origin: string;
  baselineIds: Set<string>;
  preScopes: string[];
  sessionFilter: SessionFilter;
  expired: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const PairTicket = Type.Object({
  ticket: Type.String({ pattern: '^[0-9a-f.-]{160,220}$' }),
  expires: Type.Integer(),
  origin: Type.String({ pattern: '^https://[a-zA-Z0-9.-]+(:[0-9]+)?$' }),
});

const TOOL_LABELS: Record<string, string> = {
  list_spaces: '设备目录',
  list_tools: 'Driver 目录',
  space_bash: 'Shell 命令',
  space_job: '后台任务',
  space_write: '写文件',
  call_tool: '桌面操作',
};

let directory: CuaDirectory | undefined;
let sequence = 0;
let enabling = false;
let issuingPair = false;
let savingAndroid = false;
let pendingSequence = 0;
let setupTimer: ReturnType<typeof setTimeout> | undefined;
let activeFilter: CardFilter = 'all';
let searchQuery = '';
let boundDoc: Document | undefined;

type AndroidDraft = {
  mode: 'create' | 'edit';
  expectedRevision: string;
  id: string;
  name: string;
  url: string;
  auth: 'token' | 'oauth';
  token: string;
  scope: string;
  enabled: boolean;
};

type AndroidTestReport =
  | { ok: true; totalTools: number; supportedTools: number; byCap: { screen: number; interaction: number; sensitive: number } }
  | { ok: false; code: string };

const AndroidPutResponse = Type.Object({ device: Type.Object({ space: Type.String(), revision: Type.String() }) });
const AndroidTestResponse = Type.Union([
  Type.Object({ ok: Type.Literal(true), totalTools: Type.Integer(), supportedTools: Type.Integer(),
    byCap: Type.Object({ screen: Type.Integer(), interaction: Type.Integer(), sensitive: Type.Integer() }) }),
  Type.Object({ ok: Type.Literal(false), code: Type.String() }),
]);
const AndroidOAuthResponse = Type.Object({ url: Type.String() });

let androidDraft: AndroidDraft | null = null;

const pendingCards: PendingCard[] = [];
const draftsBySpace = new Map<string, Set<string>>();
const capDrafts = new Map<string, Set<string>>();
const sessionFilterBySpace = new Map<string, SessionFilter>();
const renamingSpaces = new Set<string>();
const renameDrafts = new Map<string, string>();
const savingSpaces = new Set<string>();
const testingSpaces = new Set<string>();
const deletingSpaces = new Set<string>();
const testResultsBySpace = new Map<string, AndroidTestReport>();
const oauthUrlsBySpace = new Map<string, string>();
const updating = new Map<string, { epoch: number; token: string; done: Promise<void> }>();

function pendingNameWrites() {
  const token = readToken(), epoch = cs.epoch;
  return [...updating.values()].filter(write => write.epoch === epoch && write.token === token);
}

function anyBusy() {
  return savingSpaces.size > 0 || savingAndroid || testingSpaces.size > 0 || pendingNameWrites().length > 0;
}

function buildJoinCommand(platform: Platform, origin: string, ticket: string) {
  return platform === 'windows'
    ? `$p = Join-Path $env:TEMP ([guid]::NewGuid().ToString() + '.ps1'); try { Invoke-WebRequest -ErrorAction Stop -UseBasicParsing '${origin}/cua/join/windows.ps1' -OutFile $p; & $p '${origin}' '${ticket}' } finally { Remove-Item -LiteralPath $p -ErrorAction SilentlyContinue }`
    : `(p=$(mktemp) || exit 1; trap 'rm -f "$p"' EXIT; curl -fsS '${origin}/cua/join/mac.sh' -o "$p" && /bin/bash "$p" '${origin}' '${ticket}')`;
}

function clearAndroidForm() {
  androidDraft = null;
  const box = $('cua-android-panel');
  box.replaceChildren();
  box.hidden = true;
}
function clearPendingCards() {
  for (const card of pendingCards) clearTimeout(card.timer);
  pendingCards.length = 0;
}

function clearAllCuaState() {
  clearTimeout(setupTimer);
  clearAndroidForm();
  clearPendingCards();
  directory = undefined;
  draftsBySpace.clear();
  capDrafts.clear();
  sessionFilterBySpace.clear();
  renamingSpaces.clear();
  renameDrafts.clear();
  savingSpaces.clear();
  testingSpaces.clear();
  deletingSpaces.clear();
  testResultsBySpace.clear();
  oauthUrlsBySpace.clear();
  activeFilter = 'all';
  searchQuery = '';
  $('cua-setup-token').value = '';
  $('cua-search').value = '';
  renderAll();
}

function scopeChoices(view: CuaDirectory | undefined): ScopeChoice[] {
  if (!view) return [];
  const choices = new Map<string, ScopeChoice>();
  for (const t of view.threads) {
    if (choices.has(t.key)) continue;
    choices.set(t.key, { key: t.key, name: t.name, type: t.key.startsWith('private:') ? 'private' : 'group' });
  }
  for (const grant of view.grants) {
    if (choices.has(grant.scope)) continue;
    choices.set(grant.scope, { key: grant.scope, type: grant.scope.startsWith('private:') ? 'private' : 'group' });
  }
  return [...choices.values()];
}

function mergedDevices(view: CuaDirectory | undefined): { valid: Device[]; all: Device[]; hasUnsupported: boolean } {
  if (!view) return { valid: [], all: [], hasUnsupported: false };
  const valid: Device[] = [];
  for (const row of view.devices) {
    if (!Check(CuaDeviceId, row.id)) continue;
    valid.push({ ...row, defaultName: row.defaultName ?? row.name, missing: false });
  }
  const hasUnsupported = view.devices.length > 0 && valid.length === 0;
  const known = new Set(valid.map(row => row.id));
  const missingScopes = new Map<string, string[]>();
  for (const grant of view.grants) {
    for (const spaceId of grant.spaces) {
      if (known.has(spaceId)) continue;
      const list = missingScopes.get(spaceId);
      if (list) list.push(grant.scope);
      else missingScopes.set(spaceId, [grant.scope]);
    }
  }
  const missing: Device[] = [...missingScopes].map(([id, scopes]) => ({
    id,
    name: id,
    defaultName: id,
    os: '',
    status: 'offline',
    scopes,
    missing: true,
  }));
  return { valid, all: [...valid, ...missing], hasUnsupported };
}

function canGrantNew(view: CuaDirectory | undefined, card: Device): boolean {
  if (card.id.startsWith('android:')) return !card.missing && card.status === 'ready';
  return Boolean(view?.enabled && view.online && view.available && !card.missing);
}

function deviceOnlineForFilter(view: CuaDirectory | undefined, card: Device): boolean {
  if (card.id.startsWith('android:')) return !card.missing && card.status === 'ready';
  return Boolean(view?.enabled && view.online && view.available && !card.missing && card.status !== 'offline' && card.status !== 'disconnected');
}

function deviceStatusPill(view: CuaDirectory | undefined, card: Device): HTMLElement {
  if (card.id.startsWith('android:')) {
    if (card.missing) return pill('已移除', 'neutral');
    if (card.status === 'disabled') return pill('已停用', 'warn');
    if (card.status === 'auth_required') return pill(card.arc?.auth === 'oauth' ? '待 OAuth 授权' : '缺少凭据', 'warn');
    return pill('ARC 直连 · 已就绪', 'ok');
  }
  if (!view?.configured) return pill('未配置', 'neutral');
  if (!view.enabled) return pill('服务停用', 'warn');
  if (!view.online) return pill('Relay 离线', 'bad');
  if (card.missing) return pill('目录暂不可用', 'neutral');
  if (card.status === 'offline' || card.status === 'disconnected') return pill('设备离线', 'warn');
  return pill(card.status ? `在线 · ${card.status}` : '在线', 'ok');
}

function relayBadge(view: CuaDirectory | undefined): { text: string; tone: string } {
  if (!view) return { text: '未加载设备目录', tone: 'neutral' };
  const hasAndroid = view.devices.some(d => d.id.startsWith('android:'));
  if (!view.configured || view.setup === 'new') {
    if (hasAndroid) return { text: 'Android ARC 已接入（桌面桥未配置）', tone: 'ok' };
    return { text: view.setup === 'new' ? '未配置 VPS Relay' : '未配置 Cua 服务', tone: 'neutral' };
  }
  if (view.setup === 'pending') {
    return view.online
      ? { text: 'VPS Relay 已连接（检测工具中）', tone: 'warn' }
      : { text: '等待 VPS Relay 连接', tone: 'warn' };
  }
  if (!view.enabled) return hasAndroid ? { text: '仅 Android ARC（桌面已停用）', tone: 'warn' } : { text: 'Cua 服务已停用', tone: 'warn' };
  if (!view.online) return { text: 'VPS Relay 未连接（离线）', tone: 'bad' };
  if (view.error) return { text: 'VPS Relay 已连接（目录异常）', tone: 'warn' };
  if (!view.available) return { text: 'VPS Relay 已连接（未启用目录）', tone: 'warn' };
  return { text: 'VPS Relay 已连接', tone: 'ok' };
}

function updateRelaySummary(view: CuaDirectory | undefined, devices: { valid: Device[]; all: Device[] }, scopes: ScopeChoice[]) {
  const badge = relayBadge(view);
  const relayPill = $('cua-relay-pill');
  relayPill.className = `pill ${badge.tone}`;
  relayPill.textContent = badge.text;

  const bridgeUrl = $('cua-bridge-url');
  const bridgeCopy = $('cua-bridge-copy');
  bridgeUrl.hidden = !view?.bridgeUrl;
  bridgeUrl.textContent = view?.bridgeUrl ? `VPS 桥接地址：${view.bridgeUrl}` : '';
  bridgeCopy.hidden = !view?.bridgeUrl;

  const toolsEl = $('cua-relay-tools');
  const tools = view?.tools ?? [];
  if (tools.length) {
    toolsEl.replaceChildren(
      el('span', { className: 'muted small', text: '已启用能力：' }),
      ...tools.map(name => pill(TOOL_LABELS[name] ?? name, 'neutral')),
    );
    toolsEl.hidden = false;
  } else {
    toolsEl.replaceChildren();
    toolsEl.hidden = true;
  }

  const onlineCount = devices.valid.filter(d => deviceOnlineForFilter(view, d)).length;
  const grantCount = view?.grants.reduce((sum, g) => sum + g.spaces.length, 0) ?? 0;
  $('cua-stat-online').textContent = `${onlineCount} / ${devices.valid.length}`;
  $('cua-stat-pending').textContent = String(pendingCards.length);
  $('cua-stat-grants').textContent = String(grantCount);
  $('cua-stat-threads').textContent = String(scopes.length);
}

function renderFilterBar(view: CuaDirectory | undefined, devices: Device[]) {
  const onlineCount = devices.filter(d => deviceOnlineForFilter(view, d)).length;
  const offlineCount = devices.length - onlineCount;
  const tabs: { id: CardFilter; label: string; count: number }[] = [
    { id: 'all', label: '全部', count: devices.length + pendingCards.length },
    { id: 'online', label: '在线', count: onlineCount },
    { id: 'offline', label: '离线', count: offlineCount },
    { id: 'pending', label: '待接入', count: pendingCards.length },
  ];
  $('cua-filter-tabs').replaceChildren(
    ...tabs.map(tab => el('button', {
      type: 'button',
      className: `chip${activeFilter === tab.id ? ' on' : ''}`,
      text: `${tab.label} ${tab.count}`,
      onclick: () => {
        activeFilter = tab.id;
        renderAll();
      },
    })),
  );
}

function updateTopActions() {
  const busy = anyBusy();
  $('cua-grant-reload').disabled = busy || issuingPair;
  $('cua-android-add').disabled = busy || !readToken();
  $('cua-pair-add').disabled = busy || issuingPair || !directory?.enabled || !directory.online;
}

function createSessionChecklist(options: {
  scopes: ScopeChoice[];
  selected: Set<string>;
  saved: Set<string>;
  filter: SessionFilter;
  allowNew: boolean;
  busy: boolean;
  isPending: boolean;
  onFilterChange: (next: SessionFilter) => void;
  onToggle: (scopeKey: string, checked: boolean) => void;
  onSelectAll: (visibleKeys: string[]) => void;
  onClearVisible: (visibleKeys: string[]) => void;
}) {
  const { scopes, selected, saved, filter, allowNew, busy, isPending, onFilterChange, onToggle, onSelectAll, onClearVisible } = options;
  const visible = scopes.filter(s => filter === 'all' || s.type === filter);
  const visibleKeys = visible.map(s => s.key);
  const canSelectAll = !busy && (isPending || allowNew) && visibleKeys.length > 0;
  const canClear = !busy && visibleKeys.some(k => selected.has(k));

  const head = el('div', { className: 'cua-sessions-head' }, [
    el('div', { className: 'row' }, [
      el('strong', { text: isPending ? '预选授权会话' : '已授权会话' }),
      el('span', { className: 'muted small mono', text: `${selected.size} / ${scopes.length}` }),
    ]),
    el('div', { className: 'row' }, [
      ...(['all', 'group', 'private'] as const).map(f => el('button', {
        type: 'button',
        className: 'btn compact',
        'aria-pressed': filter === f ? 'true' : 'false',
        text: f === 'all' ? '全部' : f === 'group' ? '群聊' : '私聊',
        onclick: () => onFilterChange(f),
      })),
      el('button', { type: 'button', className: 'btn compact', text: '全选', disabled: !canSelectAll, onclick: () => onSelectAll(visibleKeys) }),
      el('button', { type: 'button', className: 'btn compact', text: '清空', disabled: !canClear, onclick: () => onClearVisible(visibleKeys) }),
    ]),
  ]);

  const listChildren: HTMLElement[] = [];
  if (!isPending && !allowNew) {
    listChildren.push(el('p', { className: 'muted small', style: 'margin:0', text: '当前不可新增授权，仅可取消勾选已有会话并保存撤销。' }));
  }
  if (!visible.length) {
    listChildren.push(el('div', { className: 'muted small', text: scopes.length ? '当前筛选下没有会话。' : '暂无可分配的群聊或私聊。' }));
  } else {
    for (const s of visible) {
      const checked = selected.has(s.key);
      const wasSaved = saved.has(s.key);
      const lockedNew = !isPending && !allowNew && !wasSaved;

      const checkbox = el('input', {
        type: 'checkbox',
        value: s.key,
        disabled: busy || lockedNew,
      }) as HTMLInputElement;
      checkbox.checked = checked;
      checkbox.addEventListener('change', () => onToggle(s.key, checkbox.checked));

      let stateNode: HTMLElement | null = null;
      if (isPending) {
        stateNode = checked ? pill('上线后生效', 'ok') : pill('未预选', 'neutral');
      } else if (wasSaved && checked) {
        stateNode = pill('已保存', 'ok');
      } else if (!wasSaved && checked) {
        stateNode = pill('待新增', 'warn');
      } else if (wasSaved && !checked) {
        stateNode = pill('待撤销', 'bad');
      }

      const labelText = s.name ? `${s.name}` : s.key;
      const row = el('label', {
        className: `cua-session-row${checked ? ' is-checked' : ''}${lockedNew ? ' is-disabled' : ''}`,
        title: lockedNew ? '离线或目录不可用时不可新增授权，仅可撤销已有授权' : '',
      }, [
        el('div', { className: 'cua-session-main' }, [
          checkbox,
          pill(s.type === 'group' ? '群聊' : '私聊', 'neutral'),
          el('div', { className: 'cua-session-text' }, [
            el('span', { text: labelText }),
            el('small', { className: 'muted mono', text: s.key }),
          ]),
        ]),
        el('div', { className: 'row' }, [
          lockedNew ? el('small', { className: 'muted', text: '离线锁定' }) : null,
          stateNode,
        ]),
      ]);
      listChildren.push(row);
    }
  }

  return el('div', { className: 'stack flat-stack' }, [
    head,
    el('div', { className: 'cua-session-list' }, listChildren),
  ]);
}

function renderPendingCardNode(card: PendingCard, scopes: ScopeChoice[]): HTMLElement {
  const command = card.expired ? '' : buildJoinCommand(card.platform, card.origin, card.ticket);
  const expiresLabel = card.expired
    ? '一次性命令已过期，请点击「重新生成命令」。'
    : `在目标设备的${card.platform === 'windows' ? ' PowerShell' : '终端'}运行，有效至 ${new Date(card.expires).toLocaleTimeString()}。请私下传递。`;

  const platformSelect = el('select', {
    'aria-label': '新设备系统',
    onchange: () => {
      card.platform = platformSelect.value === 'windows' ? 'windows' : 'mac';
      renderAll();
    },
  }, [
    el('option', { value: 'mac', text: 'macOS' }),
    el('option', { value: 'windows', text: 'Windows x64' }),
  ]) as HTMLSelectElement;
  platformSelect.value = card.platform;

  const cmdArea = el('textarea', {
    className: 'cua-cmd-area',
    readonly: true,
    rows: 4,
    spellcheck: false,
    'aria-label': '设备接入命令',
  }) as HTMLTextAreaElement;
  cmdArea.value = command;

  const copyBtn = el('button', {
    type: 'button',
    className: 'btn',
    text: '复制命令',
    disabled: card.expired || !command,
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(cmdArea.value);
        show('接入命令已复制。', 'info');
      } catch {
        cmdArea.focus();
        cmdArea.select();
        show('已选中接入命令，请复制。', 'info');
      }
    },
  });

  const reissueBtn = el('button', {
    type: 'button',
    className: 'btn',
    text: '重新生成命令',
    disabled: issuingPair || !directory?.enabled || !directory.online,
    onclick: () => void issuePendingCard(card),
  });

  const refreshCheckBtn = el('button', {
    type: 'button',
    className: 'btn primary',
    text: '刷新检测上线',
    disabled: anyBusy(),
    onclick: () => void loadCuaGrants(),
  });

  const removeBtn = el('button', {
    type: 'button',
    className: 'btn danger',
    text: '取消并移除',
    onclick: () => {
      clearTimeout(card.timer);
      const idx = pendingCards.indexOf(card);
      if (idx >= 0) pendingCards.splice(idx, 1);
      renderAll();
    },
  });

  const checklist = createSessionChecklist({
    scopes,
    selected: new Set(card.preScopes),
    saved: new Set<string>(),
    filter: card.sessionFilter,
    allowNew: true,
    busy: false,
    isPending: true,
    onFilterChange: next => {
      card.sessionFilter = next;
      renderAll();
    },
    onToggle: (scopeKey, checked) => {
      if (checked && !card.preScopes.includes(scopeKey)) card.preScopes.push(scopeKey);
      if (!checked) card.preScopes = card.preScopes.filter(k => k !== scopeKey);
      renderAll();
    },
    onSelectAll: visibleKeys => {
      card.preScopes = [...new Set([...card.preScopes, ...visibleKeys])];
      renderAll();
    },
    onClearVisible: visibleKeys => {
      const drop = new Set(visibleKeys);
      card.preScopes = card.preScopes.filter(k => !drop.has(k));
      renderAll();
    },
  });

  return el('article', { className: 'cua-card is-pending', 'data-pending-card': card.id }, [
    el('div', { className: 'cua-card-head' }, [
      el('div', { className: 'cua-card-title' }, [
        el('div', { className: 'cua-card-meta' }, [
          pill('等待设备接入', 'warn'),
          pill(card.platform === 'windows' ? 'Windows x64' : 'macOS', 'neutral'),
        ]),
        el('div', { className: 'cua-card-name' }, [el('strong', { text: '待接入新设备' })]),
      ]),
      removeBtn,
    ]),
    el('div', { className: 'row' }, [
      el('label', { text: '目标系统' }),
      platformSelect,
      copyBtn,
      card.expired ? reissueBtn : null,
    ]),
    el('div', { className: 'stack flat-stack' }, [
      el('small', { className: 'muted', text: expiresLabel }),
      cmdArea,
    ]),
    checklist,
    el('div', { className: 'cua-card-foot' }, [
      el('span', { className: 'muted small', text: '在目标设备运行命令后点击「刷新检测上线」完成接入。' }),
      refreshCheckBtn,
    ]),
  ]);
}

function renderDeviceCardNode(view: CuaDirectory, card: Device, scopes: ScopeChoice[]): HTMLElement {
  const saved = new Set(card.scopes);
  const draft = draftsBySpace.get(card.id) ?? new Set(saved);
  const allowNew = canGrantNew(view, card);
  const isBusy = savingSpaces.has(card.id) || testingSpaces.has(card.id) || pendingNameWrites().length > 0;
  const canRename = Boolean(!card.missing && (card.id.startsWith('android:') ? card.arc?.enabled : view.online && view.available));
  const isRenaming = canRename && renamingSpaces.has(card.id);

  let toAdd = 0;
  let toRevoke = 0;
  for (const s of draft) if (!saved.has(s)) toAdd += 1;
  for (const s of saved) if (!draft.has(s)) toRevoke += 1;
  const dirty = toAdd > 0 || toRevoke > 0;

  const cardEl = el('article', { className: 'cua-card', 'data-space': card.id });

  const editBtn = canRename
    ? el('button', {
        type: 'button',
        className: 'btn compact',
        text: isRenaming ? '收起' : '改名',
        'aria-label': `更改设备名称 ${card.name}`,
        disabled: updating.has(card.id) || isBusy,
        onclick: () => {
          if (renamingSpaces.has(card.id)) {
            renamingSpaces.delete(card.id);
            renameDrafts.delete(card.id);
          } else {
            renamingSpaces.add(card.id);
            renameDrafts.set(card.id, card.alias ?? '');
          }
          renderAll();
          if (renamingSpaces.has(card.id)) {
            const inp = cardEl.ownerDocument.querySelector(`[data-rename-input="${CSS.escape(card.id)}"]`) as HTMLInputElement | null;
            inp?.focus();
          }
        },
      })
    : null;

  const metaItems: HTMLElement[] = [deviceStatusPill(view, card)];
  if (card.os) metaItems.unshift(pill(card.os, 'neutral'));

  const nameChildren: HTMLElement[] = [el('strong', { text: card.name })];
  if (card.alias && card.defaultName && card.defaultName !== card.alias) {
    nameChildren.push(el('small', { className: 'muted mono', text: `(${card.defaultName})` }));
  }

  const header = el('div', { className: 'cua-card-head' }, [
    el('div', { className: 'cua-card-title' }, [
      el('div', { className: 'cua-card-meta' }, metaItems),
      el('div', { className: 'cua-card-name' }, nameChildren),
    ]),
    editBtn,
  ]);

  let renameRow: HTMLElement | null = null;
  if (isRenaming) {
    const expectedName = card.alias ?? '';
    const defaultName = card.defaultName || card.name;
    const renamingNow = updating.has(card.id);
    const nameInput = el('input', {
      type: 'text',
      value: renameDrafts.get(card.id) ?? expectedName,
      placeholder: `默认名称 · ${defaultName}`,
      'aria-label': '设备显示名，最多 64 个字符',
      'data-rename-input': card.id,
      disabled: renamingNow,
      oninput: () => { renameDrafts.set(card.id, nameInput.value); },
    }) as HTMLInputElement;

    const saveNameBtn = el('button', { type: 'button', className: 'btn compact primary', text: '保存名称', disabled: renamingNow });
    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn compact',
      text: '取消',
      disabled: renamingNow,
      onclick: () => {
        renamingSpaces.delete(card.id);
        renameDrafts.delete(card.id);
        renderAll();
      },
    });
    const restoreBtn = expectedName
      ? el('button', {
          type: 'button',
          className: 'btn compact',
          text: '恢复默认名称',
          disabled: renamingNow,
          onclick: () => {
            nameInput.value = '';
            renameDrafts.set(card.id, '');
            nameInput.focus();
          },
        })
      : null;

    async function submitRename() {
      if (savingSpaces.has(card.id) || updating.has(card.id) || directory !== view) return;
      const name = nameInput.value.trim();
      if ([...name].length > 64) { show('设备名称最多 64 个字符。', 'error'); return; }
      if (name === expectedName) {
        renamingSpaces.delete(card.id);
        renameDrafts.delete(card.id);
        renderAll();
        return;
      }
      const epoch = cs.epoch, token = readToken();
      if (!token) return;
      renameDrafts.set(card.id, nameInput.value);
      const finished = Promise.withResolvers<void>();
      updating.set(card.id, { epoch, token, done: finished.promise });
      renderAll();
      const isCurrent = () => directory === view && cs.epoch === epoch && readToken() === token;
      try {
        const result = await readApi(CuaNameResult, 'PUT', '/admin/cua/name', {
          space: card.id, name, expectedName, expectedRevision: view.revision,
        }, isCurrent);
        const nextAlias = result.name || undefined;
        const nextDisplay = result.name || defaultName;
        card.alias = nextAlias;
        card.name = nextDisplay;
        const raw = view.devices.find(d => d.id === card.id);
        if (raw) {
          raw.alias = nextAlias;
          raw.name = nextDisplay;
        }
        renamingSpaces.delete(card.id);
        renameDrafts.delete(card.id);
        show(result.name ? '设备名称已保存。' : '已恢复默认设备名称。', 'info');
      } catch (error) {
        if (isCurrent()) {
          if (error instanceof ApiError && error.status === 409) show('设备名称或目录已更新，请刷新后再试。', 'error');
          else fail(error);
        }
      } finally {
        updating.delete(card.id);
        finished.resolve();
        if (isCurrent()) renderAll();
      }
    }

    saveNameBtn.addEventListener('click', () => void submitRename());
    nameInput.addEventListener('keydown', event => {
      if (event.isComposing || updating.has(card.id)) return;
      if (event.key === 'Enter') { event.preventDefault(); void submitRename(); }
      if (event.key === 'Escape') {
        event.preventDefault();
        renamingSpaces.delete(card.id);
        renameDrafts.delete(card.id);
        renderAll();
      }
    });

    renameRow = el('div', { className: 'cua-rename-row' }, [nameInput, saveNameBtn, cancelBtn, restoreBtn]);
  }

  const metaRow = el('div', { className: 'cua-card-meta' }, [
    el('span', { className: 'muted small mono', text: `Space ID: ${card.id}` }),
    el('button', {
      type: 'button',
      className: 'btn compact',
      text: '复制 ID',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(card.id);
          show('设备 Space ID 已复制。', 'info');
        } catch {
          show(`设备 Space ID：${card.id}`, 'info');
        }
      },
    }),
    card.missing ? pill('仅可撤销已有授权', 'neutral') : null,
  ]);

  let arcBlock: HTMLElement | null = null;
  if (card.arc) {
    const arc = card.arc;
    const isTesting = testingSpaces.has(card.id);
    const confirmingDelete = deletingSpaces.has(card.id);
    const oauthUrl = oauthUrlsBySpace.get(card.id);
    const report = testResultsBySpace.get(card.id);
    const reportText = report
      ? report.ok
        ? `测试通过：共 ${report.totalTools} 个工具，受管支持 ${report.supportedTools} 个（读屏 ${report.byCap.screen} · 交互 ${report.byCap.interaction} · 敏感 ${report.byCap.sensitive}）`
        : `连接测试失败：${report.code}`
      : '';
    arcBlock = el('div', { className: 'stack flat-stack' }, [
      el('div', { className: 'row' }, [
        el('span', { className: 'muted small mono', text: arc.url }),
        pill(arc.auth === 'oauth' ? (arc.ready ? 'OAuth 已授权' : 'OAuth 待登录') : (arc.credentialSet ? 'Bearer Token' : '无 Token'), arc.ready ? 'ok' : 'warn'),
      ]),
      el('div', { className: 'row' }, [
        el('button', {
          type: 'button',
          className: 'btn compact',
          text: isTesting ? '测试中…' : '测试连接',
          disabled: isBusy || !arc.ready,
          onclick: () => void testAndroidDevice(card.id),
        }),
        arc.auth === 'oauth'
          ? el('button', {
              type: 'button',
              className: 'btn compact primary',
              text: arc.ready ? '重新授权 OAuth' : 'OAuth 授权',
              disabled: isBusy || !arc.enabled,
              onclick: () => void oauthAndroidDevice(card.id),
            })
          : null,
        arc.auth === 'oauth' && oauthUrl
          ? el('a', {
              className: 'btn compact primary',
              href: oauthUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: '打开 OAuth 授权页',
            })
          : null,
        el('button', {
          type: 'button',
          className: 'btn compact',
          text: '编辑',
          disabled: isBusy,
          onclick: () => openAndroidPanel({
            mode: 'edit',
            expectedRevision: arc.revision,
            id: card.id,
            name: card.defaultName || card.name,
            url: arc.url,
            auth: arc.auth,
            token: '',
            scope: arc.scope ?? '',
            enabled: arc.enabled,
          }),
        }),
        confirmingDelete
          ? el('button', {
              type: 'button',
              className: 'btn compact danger',
              text: '确认删除',
              disabled: isBusy,
              onclick: () => void removeAndroidDevice(card.id, arc.revision),
            })
          : el('button', {
              type: 'button',
              className: 'btn compact',
              text: '删除',
              disabled: isBusy,
              onclick: () => { deletingSpaces.add(card.id); renderAll(); },
            }),
        confirmingDelete
          ? el('button', {
              type: 'button',
              className: 'btn compact',
              text: '取消',
              disabled: isBusy,
              onclick: () => { deletingSpaces.delete(card.id); renderAll(); },
            })
          : null,
      ]),
      reportText ? el('small', { className: 'muted', text: reportText }) : null,
    ]);
  }

  function setCardDraft(next: Set<string>) {
    const same = next.size === saved.size && [...saved].every(k => next.has(k));
    if (same) draftsBySpace.delete(card.id);
    else draftsBySpace.set(card.id, next);
    renderAll();
  }

  const checklist = createSessionChecklist({
    scopes,
    selected: draft,
    saved,
    filter: sessionFilterBySpace.get(card.id) ?? 'all',
    allowNew,
    busy: isBusy,
    isPending: false,
    onFilterChange: next => {
      sessionFilterBySpace.set(card.id, next);
      renderAll();
    },
    onToggle: (scopeKey, checked) => {
      if (!allowNew && !saved.has(scopeKey)) return;
      const next = new Set(draft);
      if (checked) next.add(scopeKey);
      else next.delete(scopeKey);
      setCardDraft(next);
    },
    onSelectAll: visibleKeys => {
      if (!allowNew) return;
      const next = new Set(draft);
      for (const k of visibleKeys) next.add(k);
      setCardDraft(next);
    },
    onClearVisible: visibleKeys => {
      const next = new Set(draft);
      for (const k of visibleKeys) next.delete(k);
      setCardDraft(next);
    },
  });

  const dirtyParts: string[] = [];
  if (toAdd > 0) dirtyParts.push(`待新增 ${toAdd}`);
  if (toRevoke > 0) dirtyParts.push(`待撤销 ${toRevoke}`);
  const dirtyText = dirtyParts.length ? dirtyParts.join(' · ') : '已同步';

  const discardBtn = el('button', {
    type: 'button',
    className: 'btn compact',
    text: '撤销改动',
    disabled: !dirty || isBusy,
    onclick: () => {
      draftsBySpace.delete(card.id);
      renderAll();
    },
  });

  const saveBtn = el('button', {
    type: 'button',
    className: 'btn compact primary',
    text: '保存授权',
    'data-save-device': card.id,
    disabled: !dirty || isBusy,
    onclick: () => void saveDeviceGrants(card.id),
  });

  const footer = el('div', { className: 'cua-card-foot' }, [
    el('span', { className: 'muted small', text: dirtyText }),
    el('div', { className: 'row' }, [discardBtn, saveBtn]),
  ]);

  // Device assignment alone grants no native actions; edit each assigned subject separately.
  const scopeLabel = (key: string) => {
    const match = scopes.find(s => s.key === key);
    return match?.name ? `${match.name} · ${key}` : key;
  };
  const capabilityRows = card.id.startsWith('android:') ? [...saved].map(scope => {
    const key = `${card.id}\0${scope}`;
    const prior = view.grants.find(g => g.scope === scope)?.capabilities?.[card.id] ?? [];
    let draft = capDrafts.get(key);
    if (!draft) {
      draft = new Set(prior);
      capDrafts.set(key, draft);
    }
    const isDirty = () => draft!.size !== prior.length || prior.some(c => !draft!.has(c));
    const epoch = cs.epoch, token = readToken();
    const current = () => Boolean(token) && cs.epoch === epoch && readToken() === token;
    const save = el('button', {
      type: 'button',
      className: 'btn compact primary',
      text: '保存此会话能力',
      disabled: isBusy || !isDirty(),
      onclick: async () => {
        if (!current() || directory !== view || savingSpaces.has(card.id)) return;
        savingSpaces.add(card.id);
        renderAll();
        try {
          await readApi(CuaGrantList, 'PUT', '/admin/cua/capabilities', { space: card.id, scope, caps: [...draft!], expectedRevision: view.revision }, current);
          capDrafts.delete(key);
          if (current()) show('会话能力已更新。', 'info');
        } catch (e) {
          if (current()) fail(e);
        } finally {
          savingSpaces.delete(card.id);
          if (current()) await loadCuaGrants();
          else renderAll();
        }
      },
    });
    const checks = (['screen', 'interaction', 'sensitive'] as const).map((cap, i) => {
      const input = el('input', { type: 'checkbox', checked: draft!.has(cap), disabled: isBusy || (!allowNew && !draft!.has(cap)) });
      input.addEventListener('change', () => {
        if (input.checked) draft!.add(cap);
        else draft!.delete(cap);
        save.disabled = isBusy || !isDirty();
      });
      return el('label', {}, [input, el('span', { text: ['读屏', '常规交互', '敏感操作（逐次审批）'][i] })]);
    });
    return el('div', { className: 'row', 'data-native-scope': scope }, [el('span', { text: scopeLabel(scope) }), ...checks, save]);
  }) : [];
  cardEl.replaceChildren(
    header,
    ...(renameRow ? [renameRow] : []),
    metaRow,
    ...(arcBlock ? [arcBlock] : []),
    checklist,
    ...capabilityRows,
    footer,
  );
  return cardEl;
}

function matchesSearch(q: string, card: Device, scopes: ScopeChoice[]): boolean {
  if (!q) return true;
  const hay = [card.name, card.alias, card.defaultName, card.id, card.os, card.status]
    .filter(Boolean)
    .map(v => String(v).toLowerCase());
  const draft = draftsBySpace.get(card.id) ?? new Set(card.scopes);
  for (const s of scopes) {
    if (draft.has(s.key)) {
      hay.push(s.key.toLowerCase());
      if (s.name) hay.push(s.name.toLowerCase());
    }
  }
  return hay.some(item => item.includes(q));
}

function renderAndroidPanel() {
  const box = $('cua-android-panel');
  const draft = androidDraft;
  if (!draft) {
    box.replaceChildren();
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const idInput = el('input', {
    type: 'text',
    value: draft.id,
    placeholder: '例如 phone-1（将生成 android:phone-1）',
    readonly: draft.mode === 'edit',
    disabled: savingAndroid,
  }) as HTMLInputElement;
  idInput.addEventListener('input', () => { draft.id = idInput.value; });
  const nameInput = el('input', {
    type: 'text',
    value: draft.name,
    placeholder: '显示名称（可选，例如 小米15）',
    disabled: savingAndroid,
  }) as HTMLInputElement;
  nameInput.addEventListener('input', () => { draft.name = nameInput.value; });
  const urlInput = el('input', {
    type: 'url',
    value: draft.url,
    placeholder: 'https://phone1.example.com/mcp',
    disabled: savingAndroid,
  }) as HTMLInputElement;
  urlInput.addEventListener('input', () => { draft.url = urlInput.value; });
  const authSelect = el('select', { disabled: savingAndroid }, [
    el('option', { value: 'token', text: 'Bearer Token' }),
    el('option', { value: 'oauth', text: 'OAuth 2.1（CIMD）' }),
  ]) as HTMLSelectElement;
  authSelect.value = draft.auth;
  const tokenInput = el('input', {
    type: 'password',
    value: draft.token,
    autocomplete: 'new-password',
    placeholder: draft.mode === 'edit' ? '留空保留原 Token；改 URL 时必填' : '填写 ARC Bearer Token',
    disabled: savingAndroid,
  }) as HTMLInputElement;
  tokenInput.addEventListener('input', () => { draft.token = tokenInput.value; });
  const scopeInput = el('input', {
    type: 'text',
    value: draft.scope,
    placeholder: 'OAuth Scope（可留空）',
    disabled: savingAndroid,
  }) as HTMLInputElement;
  scopeInput.addEventListener('input', () => { draft.scope = scopeInput.value; });
  const enabledInput = el('input', { type: 'checkbox', checked: draft.enabled, disabled: savingAndroid }) as HTMLInputElement;
  enabledInput.addEventListener('change', () => { draft.enabled = enabledInput.checked; });

  const tokenRow = el('div', { className: 'row', hidden: draft.auth !== 'token' }, [
    el('label', { text: 'Bearer Token' }),
    tokenInput,
  ]);
  const scopeRow = el('div', { className: 'row', hidden: draft.auth !== 'oauth' }, [
    el('label', { text: 'OAuth Scope' }),
    scopeInput,
  ]);
  authSelect.addEventListener('change', () => {
    draft.auth = authSelect.value === 'oauth' ? 'oauth' : 'token';
    tokenRow.hidden = draft.auth !== 'token';
    scopeRow.hidden = draft.auth !== 'oauth';
  });

  const form = el('form', { className: 'stack' }, [
    el('strong', { text: draft.mode === 'edit' ? `编辑 Android 设备（${draft.id}）` : '添加 Android 设备（原版 ARC）' }),
    el('p', { className: 'muted small', text: '手机仅需安装原版 ARC 并启用无障碍与远程 MCP（推荐自有 Cloudflare Tunnel，例如 https://phone1.example.com/mcp；也支持 ARC 内置 *.d.arc-tunnel.io/mcp）。保存后无需重启任何服务，直接按 Space ID 路由。' }),
    el('div', { className: 'row' }, [el('label', { text: '设备 ID' }), idInput, el('label', { text: '显示名称' }), nameInput]),
    el('div', { className: 'row' }, [el('label', { text: 'MCP 地址' }), urlInput, el('label', { text: '认证方式' }), authSelect]),
    tokenRow,
    scopeRow,
    el('div', { className: 'row' }, [
      el('label', {}, [enabledInput, el('span', { text: '启用此设备' })]),
      el('div', { className: 'grow' }),
      el('button', { type: 'button', className: 'btn compact', text: '取消', disabled: savingAndroid, onclick: clearAndroidForm }),
      el('button', { type: 'submit', className: 'btn compact primary', text: savingAndroid ? '保存中…' : '保存设备', disabled: savingAndroid }),
    ]),
  ]);
  form.addEventListener('submit', (event: Event) => {
    event.preventDefault();
    void submitAndroidPanel();
  });
  box.replaceChildren(form);
}

function renderAll() {
  const view = directory;
  const devices = mergedDevices(view);
  const scopes = scopeChoices(view);

  renderAndroidPanel();
  updateRelaySummary(view, devices, scopes);
  renderFilterBar(view, devices.all);
  updateTopActions();

  const q = searchQuery.trim().toLowerCase();
  const showPending = activeFilter === 'all' || activeFilter === 'pending';
  const showDevices = activeFilter !== 'pending';

  const visiblePending = showPending
    ? pendingCards.filter(p => !q || '待接入新设备 macos windows x64'.includes(q))
    : [];

  const visibleDevices = showDevices && view
    ? devices.all.filter(card => {
        const online = deviceOnlineForFilter(view, card);
        if (activeFilter === 'online' && !online) return false;
        if (activeFilter === 'offline' && online) return false;
        return matchesSearch(q, card, scopes);
      })
    : [];

  const nodes: HTMLElement[] = [
    ...visiblePending.map(card => renderPendingCardNode(card, scopes)),
    ...(view ? visibleDevices.map(card => renderDeviceCardNode(view, card, scopes)) : []),
  ];

  if (!nodes.length && view) {
    nodes.push(el('div', {
      className: 'cua-empty',
      text: devices.all.length || pendingCards.length
        ? '当前筛选或搜索条件下暂无匹配设备。'
        : '暂无设备卡。点击右上角「+ 添加桌面设备」或「+ 添加 Android 设备」可将新机器接入当前工作区。',
    }));
  }

  $('cua-grant-devices').replaceChildren(...nodes);
}

async function saveDeviceGrants(space: string) {
  const view = directory;
  if (!view || savingSpaces.has(space) || pendingNameWrites().length) return;
  const deviceRow = mergedDevices(view).all.find(d => d.id === space);
  const saved = new Set(deviceRow?.scopes ?? []);
  const draft = draftsBySpace.get(space) ?? saved;
  const scopes = [...draft];

  savingSpaces.add(space);
  renderAll();
  const epoch = cs.epoch, token = readToken();
  const isCurrent = () => cs.epoch === epoch && readToken() === token;

  try {
    await readApi(CuaGrantList, 'PUT', '/admin/cua/device-grants', {
      space,
      scopes,
      expectedRevision: view.revision,
    }, isCurrent);
    draftsBySpace.delete(space);
    show('设备分配已保存。', 'info');
  } catch (error) {
    if (isCurrent()) {
      if (error instanceof ApiError && error.status === 409) show('设备分配已变更，请核对最新目录后重新选择。', 'error');
      else fail(error);
    }
  } finally {
    savingSpaces.delete(space);
    if (isCurrent()) await loadCuaGrants();
    else renderAll();
  }
}

function openAndroidPanel(existing?: AndroidDraft) {
  if (!readToken() || savingAndroid) return;
  androidDraft = existing ?? {
    mode: 'create',
    expectedRevision: 'absent',
    id: '',
    name: '',
    url: '',
    auth: 'token',
    token: '',
    scope: '',
    enabled: true,
  };
  renderAll();
}

async function submitAndroidPanel() {
  const draft = androidDraft;
  const epoch = cs.epoch, token = readToken();
  if (!draft || !token || savingAndroid) return;
  const id = draft.id.trim().toLowerCase();
  if (!/^(?:android:)?[a-z0-9][a-z0-9-]{0,47}$/.test(id)) {
    show('设备 ID 只能使用小写字母、数字和连字符（如 phone-1）。', 'error');
    return;
  }
  const url = draft.url.trim();
  if (!url) { show('请填写 ARC MCP 地址。', 'error'); return; }
  const isCurrent = () => cs.epoch === epoch && readToken() === token;
  savingAndroid = true;
  renderAll();
  try {
    await readApi(AndroidPutResponse, 'PUT', '/admin/cua/android/devices', {
      id,
      ...(draft.name.trim() ? { name: draft.name.trim() } : {}),
      url,
      auth: draft.auth,
      ...(draft.auth === 'token' && draft.token.trim() ? { token: draft.token.trim() } : {}),
      ...(draft.auth === 'oauth' && draft.scope.trim() ? { scope: draft.scope.trim() } : {}),
      enabled: draft.enabled,
      expectedRevision: draft.expectedRevision,
    }, isCurrent);
    if (!isCurrent()) return;
    const msg = draft.auth === 'oauth' ? 'Android 设备已保存，请点击卡片上的「OAuth 授权」完成登录。' : 'Android 设备已保存。';
    clearAndroidForm();
    show(msg, 'info');
  } catch (error) {
    if (isCurrent()) fail(error);
  } finally {
    savingAndroid = false;
    if (isCurrent()) await loadCuaGrants();
    else renderAll();
  }
}

async function testAndroidDevice(space: string) {
  const epoch = cs.epoch, token = readToken();
  if (!token || testingSpaces.has(space)) return;
  const isCurrent = () => cs.epoch === epoch && readToken() === token;
  testingSpaces.add(space);
  renderAll();
  try {
    const report = await readApi(AndroidTestResponse, 'POST', `/admin/cua/android/devices/${encodeURIComponent(space)}/test`, undefined, isCurrent);
    if (!isCurrent()) return;
    testResultsBySpace.set(space, report);
    show(report.ok ? `连接成功：支持 ${report.supportedTools} 个 Android 工具。` : `连接测试失败：${report.code}`, report.ok ? 'info' : 'error');
  } catch (error) {
    if (isCurrent()) fail(error);
  } finally {
    testingSpaces.delete(space);
    if (isCurrent()) renderAll();
  }
}

async function oauthAndroidDevice(space: string) {
  const epoch = cs.epoch, token = readToken();
  if (!token || testingSpaces.has(space)) return;
  const isCurrent = () => cs.epoch === epoch && readToken() === token;
  testingSpaces.add(space);
  renderAll();
  try {
    const { url } = await readApi(AndroidOAuthResponse, 'POST', `/admin/cua/android/devices/${encodeURIComponent(space)}/oauth/start`, undefined, isCurrent);
    if (!isCurrent()) return;
    oauthUrlsBySpace.set(space, url);
    const popup = typeof window !== 'undefined' && typeof window.open === 'function'
      ? window.open(url, '_blank', 'noopener,noreferrer')
      : null;
    show(
      popup
        ? '已生成 OAuth 登录链接并尝试打开新窗口，请在手机 ARC 同意授权后点击「刷新设备与分配」。'
        : '已生成 OAuth 登录链接（浏览器拦截弹窗时请直接点击设备卡中的「打开 OAuth 授权页」），授权后点击「刷新设备与分配」。',
      'info',
    );
  } catch (error) {
    if (isCurrent()) fail(error);
  } finally {
    testingSpaces.delete(space);
    if (isCurrent()) renderAll();
  }
}

async function removeAndroidDevice(space: string, expectedRevision: string) {
  const epoch = cs.epoch, token = readToken();
  if (!token || savingSpaces.has(space)) return;
  const isCurrent = () => cs.epoch === epoch && readToken() === token;
  savingSpaces.add(space);
  deletingSpaces.delete(space);
  renderAll();
  try {
    await api('DELETE', `/admin/cua/android/devices/${encodeURIComponent(space)}`, { expectedRevision }, isCurrent);
    if (!isCurrent()) return;
    testResultsBySpace.delete(space);
    oauthUrlsBySpace.delete(space);
    if (androidDraft?.mode === 'edit' && androidDraft.id === space) clearAndroidForm();
    show('Android 设备已删除。', 'info');
  } catch (error) {
    if (isCurrent()) fail(error);
  } finally {
    savingSpaces.delete(space);
    if (isCurrent()) await loadCuaGrants();
    else renderAll();
  }
}
async function issuePendingCard(existingCard?: PendingCard) {
  const epoch = cs.epoch, token = readToken();
  if (!token || issuingPair || !directory?.enabled || !directory.online) return;
  const isCurrent = () => cs.epoch === epoch && readToken() === token;
  issuingPair = true;
  updateTopActions();

  try {
    const { ticket, expires, origin } = await readApi(PairTicket, 'POST', '/admin/cua/pair', undefined, isCurrent);
    if (!isCurrent() || !directory?.online || !directory.enabled || expires <= Date.now()) return;

    const baselineIds = new Set(directory.devices.filter(d => Check(CuaDeviceId, d.id)).map(d => d.id));
    const card: PendingCard = existingCard ?? {
      id: `pending-${++pendingSequence}`,
      platform: 'mac',
      ticket,
      expires,
      origin,
      baselineIds,
      preScopes: [],
      sessionFilter: 'all',
      expired: false,
    };

    clearTimeout(card.timer);
    card.ticket = ticket;
    card.expires = expires;
    card.origin = origin;
    card.baselineIds = baselineIds;
    card.expired = false;
    card.timer = setTimeout(() => {
      card.ticket = '';
      card.expired = true;
      if (pendingCards.includes(card)) renderAll();
    }, Math.max(0, expires - Date.now()));
    if (typeof card.timer === 'object' && card.timer && 'unref' in card.timer) {
      (card.timer as { unref: () => void }).unref();
    }

    if (!existingCard) {
      pendingCards.unshift(card);
      if (activeFilter === 'online' || activeFilter === 'offline') activeFilter = 'all';
    }
    renderAll();
  } catch (error) {
    if (!isCurrent()) return;
    if (error instanceof ApiError && error.body?.error === 'pairing_full') show('VPS 的设备名额已用完。', 'error');
    else if (error instanceof ApiError && error.status === 503) show('VPS 配对服务不可用，请核对桥版本和设备接入配置。', 'error');
    else fail(error);
  } finally {
    issuingPair = false;
    updateTopActions();
  }
}

export async function loadCuaGrants() {
  clearTimeout(setupTimer);
  const wasPending = directory?.setup === 'pending';
  const version = ++sequence, epoch = cs.epoch, token = readToken();
  const isCurrent = () => version === sequence && epoch === cs.epoch && readToken() === token;

  // 标签页切换也会触发刷新。等待本次登录的名称写入落地，再读取同一目录。
  while (token && isCurrent()) {
    const writes = pendingNameWrites();
    if (!writes.length) break;
    await Promise.all(writes.map(write => write.done));
  }

  function scheduleSetupRefresh() {
    setupTimer = setTimeout(() => {
      if (isCurrent() && !$('cua-grants-section').closest('[hidden]')) void loadCuaGrants();
    }, 5000);
    if (typeof setupTimer === 'object' && setupTimer && 'unref' in setupTimer) {
      (setupTimer as { unref: () => void }).unref();
    }
  }

  if (!isCurrent()) return;
  if (!token) {
    clearAllCuaState();
    return;
  }

  directory = undefined;
  $('cua-setup-form').hidden = true;
  $('cua-grant-status').textContent = '正在读取设备目录和会话分配…';
  renderAll();

  try {
    const data = await readApi(CuaDirectory, 'GET', '/admin/cua/devices', undefined, isCurrent);
    const validDevices = data.devices.filter(row => Check(CuaDeviceId, row.id));
    for (const row of validDevices) row.defaultName ??= row.name;

    if (!(data.enabled && data.online)) {
      clearPendingCards();
    } else if (pendingCards.length === 1) {
      const pending = pendingCards[0]!;
      const newlyJoined = validDevices.filter(d => !d.id.startsWith("android:") && !pending.baselineIds.has(d.id));
      if (newlyJoined.length === 1) {
        const joined = newlyJoined[0]!;
        const pre = [...pending.preScopes];
        clearPendingCards();
        if (pre.length) draftsBySpace.set(joined.id, new Set([...joined.scopes, ...pre]));
        show(
          pre.length
            ? `新设备「${joined.name}」已上线，已带入 ${pre.length} 项预选授权，请核对后点击「保存授权」。`
            : `新设备「${joined.name}」已上线。`,
          'info',
        );
      }
    }

    directory = data;

    // 清理已经不再存在于当前目录且不在已保存授权中的草稿，避免失效设备长期滞留。
    const presentDevices = new Map(mergedDevices(data).all.map(d => [d.id, new Set(d.scopes)]));
    for (const spaceId of [...oauthUrlsBySpace.keys()]) {
      const dev = data.devices.find(d => d.id === spaceId);
      if (!dev || dev.arc?.ready) oauthUrlsBySpace.delete(spaceId);
    }
    for (const spaceId of [...draftsBySpace.keys()]) {
      if (!presentDevices.has(spaceId)) draftsBySpace.delete(spaceId);
    }
    for (const key of [...capDrafts.keys()]) {
      const [spaceId = '', scope = ''] = key.split('\0');
      if (!presentDevices.get(spaceId)?.has(scope)) capDrafts.delete(key);
    }

    $('cua-setup-form').hidden = data.setup !== 'new';
    if ($('cua-setup-form').hidden) $('cua-setup-token').value = '';
    if (data.setup === 'pending') scheduleSetupRefresh();

    const hasAndroid = validDevices.some(d => d.id.startsWith('android:'));
    $('cua-grant-status').textContent = data.setup === 'pending'
      ? (data.online ? 'VPS 已连接，正在检测工具。若持续未启用，请核对 VPS 桥版本。' : 'Joule 已保存配置，等待 VPS 连接。')
      : !data.configured ? (hasAndroid ? '' : '尚未配置桌面反向 Cua 或 Android（ARC）设备。')
      : !data.enabled ? (hasAndroid ? '桌面 Cua 已停用，Android 设备仍可用。' : 'Cua 服务已停用。')
      : !data.online ? (hasAndroid ? '桌面 Cua 节点离线（Android 设备仍可用），桌面仅可撤销已有分配。' : 'Cua 节点离线，可撤销已有分配。')
      : data.error ? '设备目录读取失败，可撤销已有分配。'
      : !data.available ? '请在 Cua 服务中启用 list_spaces 目录。'
      : !data.devices.length ? '控制节点尚未列出设备。'
      : !validDevices.length ? '当前目录的设备 ID 暂不支持分配。'
      : '';

    renderAll();
  } catch (error) {
    if (isCurrent()) {
      if (wasPending || (error instanceof ApiError && error.status === 409)) scheduleSetupRefresh();
      $('cua-grant-status').textContent = '读取失败，请刷新设备与分配。';
      renderAll();
      fail(error);
    }
  }
}

async function enableCua(event: SubmitEvent) {
  event.preventDefault();
  const epoch = cs.epoch, admin = readToken();
  if (!admin || enabling || directory?.setup !== 'new') return;
  const input = $('cua-setup-token'), token = input.value.trim();
  if (!Check(CuaBridgeToken, token)) {
    show('桥令牌需为 32 至 256 位，可用字母、数字及 . _ ~ -。', 'error');
    input.focus();
    return;
  }
  const isCurrent = () => cs.epoch === epoch && readToken() === admin;
  input.value = '';
  enabling = true;
  $('cua-setup-enable').disabled = true;
  try {
    await api('PUT', '/admin/cua/setup', { token }, isCurrent);
  } catch (error) {
    if (isCurrent()) {
      if (error instanceof ApiError && error.status === 409) show('Cua 已有其他配置，请在 MCP 服务中核对。', 'error');
      else fail(error);
    }
  } finally {
    enabling = false;
    $('cua-setup-enable').disabled = false;
    if (isCurrent()) await loadCuaGrants();
  }
}

export function initCuaGrants() {
  if (boundDoc === document) return;
  boundDoc = document;
  clearTimeout(setupTimer);
  clearAndroidForm();
  clearPendingCards();
  directory = undefined;
  draftsBySpace.clear();
  capDrafts.clear();
  sessionFilterBySpace.clear();
  renamingSpaces.clear();
  renameDrafts.clear();
  savingSpaces.clear();
  testingSpaces.clear();
  deletingSpaces.clear();
  testResultsBySpace.clear();
  oauthUrlsBySpace.clear();
  updating.clear();
  activeFilter = 'all';
  searchQuery = '';
  issuingPair = false;
  savingAndroid = false;
  enabling = false;

  $('cua-android-add').addEventListener('click', () => openAndroidPanel());
  $('cua-pair-add').addEventListener('click', () => void issuePendingCard());
  $('cua-bridge-copy').addEventListener('click', async () => {
    const url = directory?.bridgeUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      show('VPS 桥接地址已复制。', 'info');
    } catch {
      show(`VPS 桥接地址：${url}`, 'info');
    }
  });
  $('cua-search').addEventListener('input', event => {
    searchQuery = (event.target as HTMLInputElement).value;
    renderAll();
  });
  $('open-cua-settings').addEventListener('click', () => consoleView('access', 'access-cua-tab'));
  $('cua-setup-form').addEventListener('submit', enableCua);
  $('cua-grant-reload').addEventListener('click', () => void loadCuaGrants());
  document.addEventListener('joule-logout', clearAllCuaState);
}
