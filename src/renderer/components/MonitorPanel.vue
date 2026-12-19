<template>
  <div class="mm-root">
    <header class="mm-bar">
      <input v-model="form.name" class="mm-field mm-name" type="text" placeholder="名称（可空）" />
      <input v-model="form.url" class="mm-field mm-url" type="text" placeholder="https://example.com/" @keydown.enter="addMonitor" />
      <select v-model="form.kind" class="mm-field mm-kind" title="判定方式">
        <option v-for="k in KINDS" :key="k.id" :value="k.id">{{ k.label }}</option>
      </select>
      <input v-model="form.value" class="mm-field mm-value" type="text" :placeholder="valuePlaceholder" @keydown.enter="addMonitor" />
      <input v-model="form.intervalMin" class="mm-field mm-interval" type="number" min="1" max="1440" title="轮询间隔（分钟）" />
      <button class="mm-plus" type="button" :disabled="adding" title="添加监控项" @click="addMonitor">＋</button>
    </header>

    <div class="mm-sub">
      <span class="mm-count">{{ monitors.length }} 项 · 默认间隔</span>
      <input v-model="defaultInterval" class="mm-field mm-interval" type="number" min="1" max="1440" @change="saveSettings" />
      <span class="mm-count">分钟</span>
      <button class="mm-link" type="button" :disabled="checkingAll" @click="checkAll">{{ checkingAll ? '检查中…' : '全部立即检查' }}</button>
      <span class="mm-spacer" />
      <span class="mm-hint">{{ hint }}</span>
    </div>

    <ul class="mm-list">
      <li v-for="m in monitors" :key="m.id" class="mm-row">
        <span class="mm-status" :class="statusClass(m)">{{ statusText(m) }}</span>
        <span class="mm-row-name">{{ m.name }}</span>
        <span class="mm-row-url" :title="m.url">{{ m.url }}</span>
        <span class="mm-row-meta">{{ expectLabel(m) }}</span>
        <span class="mm-row-meta">{{ m.intervalMin }} 分钟</span>
        <span class="mm-row-meta">{{ shortTime(m.lastCheckedAt) }}</span>
        <span class="mm-row-reason" :title="m.lastReason">{{ m.lastReason }}</span>
        <span class="mm-row-actions">
          <button class="mm-link" type="button" :disabled="busyId === m.id" @click="checkNow(m)">
            {{ busyId === m.id ? '检查中…' : '立即检查' }}
          </button>
          <button class="mm-link" type="button" @click="toggleEnabled(m)">{{ m.enabled ? '停用' : '启用' }}</button>
          <button class="mm-link mm-danger" type="button" @click="removeMonitor(m)">删除</button>
        </span>
      </li>
      <li v-if="!monitors.length" class="mm-empty">
        还没有监控项。在上方填 URL 回车即可添加，例如 https://example.com/ （默认判定 2xx）。
      </li>
    </ul>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { invoke, notify, onIpc } from '../api';

const KINDS = [
  { id: 'status', label: '状态码' },
  { id: 'contains', label: '包含文本' },
  { id: 'notContains', label: '不包含文本' },
  { id: 'regex', label: '正则匹配' }
];

const monitors = ref([]);
const settings = ref({ defaultIntervalMin: 5 });
const defaultInterval = ref(5);
const hint = ref('');

const form = ref({ name: '', url: '', kind: 'status', value: '', intervalMin: '' });
const adding = ref(false);
const busyId = ref(null);
const checkingAll = ref(false);

let unsubscribe = null;

const valuePlaceholder = computed(() => {
  if (form.value.kind === 'status') return '2xx';
  if (form.value.kind === 'regex') return '正则表达式';
  return '要匹配的文本';
});

function applyState(state) {
  monitors.value = Array.isArray(state?.monitors) ? state.monitors : [];
  settings.value = state?.settings || { defaultIntervalMin: 5 };
  defaultInterval.value = settings.value.defaultIntervalMin ?? 5;
}

async function reload() {
  try {
    applyState(await invoke('monitor:state'));
  } catch (err) {
    notify(err?.message || '加载监控项失败', 'error');
  }
}

async function addMonitor() {
  const url = form.value.url.trim();
  if (!url) {
    notify('请填写 URL', 'error');
    return;
  }
  adding.value = true;
  try {
    const input = {
      name: form.value.name.trim(),
      url,
      expect: { kind: form.value.kind, value: form.value.value.trim() || (form.value.kind === 'status' ? '2xx' : '') }
    };
    if (form.value.intervalMin !== '' && Number(form.value.intervalMin) > 0) {
      input.intervalMin = Number(form.value.intervalMin);
    }
    await invoke('monitor:add', input);
    form.value = { name: '', url: '', kind: form.value.kind, value: '', intervalMin: '' };
    hint.value = '已添加，稍后自动巡检';
    await reload();
  } catch (err) {
    notify(err?.message || '添加失败', 'error');
  } finally {
    adding.value = false;
  }
}

async function removeMonitor(m) {
  try {
    await invoke('monitor:remove', m.id);
    hint.value = `已删除 ${m.name}`;
    await reload();
  } catch (err) {
    notify(err?.message || '删除失败', 'error');
  }
}

async function toggleEnabled(m) {
  try {
    await invoke('monitor:update', { id: m.id, patch: { enabled: !m.enabled } });
    await reload();
  } catch (err) {
    notify(err?.message || '更新失败', 'error');
  }
}

async function checkNow(m) {
  busyId.value = m.id;
  try {
    const res = await invoke('monitor:checkNow', m.id);
    const status = res?.result?.status === 'ok' ? '正常' : '异常';
    hint.value = `${m.name}：${status}${res?.result?.reason ? `（${res.result.reason}）` : ''}`;
    await reload();
  } catch (err) {
    notify(err?.message || '检查失败', 'error');
  } finally {
    busyId.value = null;
  }
}

async function checkAll() {
  checkingAll.value = true;
  try {
    await invoke('monitor:checkAll');
    hint.value = '已完成全部检查';
    await reload();
  } catch (err) {
    notify(err?.message || '检查失败', 'error');
  } finally {
    checkingAll.value = false;
  }
}

async function saveSettings() {
  try {
    const res = await invoke('monitor:settings', { defaultIntervalMin: Number(defaultInterval.value) });
    settings.value = res?.settings || settings.value;
    defaultInterval.value = settings.value.defaultIntervalMin;
    hint.value = `默认间隔已设为 ${defaultInterval.value} 分钟`;
  } catch (err) {
    notify(err?.message || '保存设置失败', 'error');
  }
}

function statusText(m) {
  if (m.lastStatus === 'ok') return '正常';
  if (m.lastStatus === 'fail') return '异常';
  return '未检查';
}

function statusClass(m) {
  if (m.lastStatus === 'ok') return 'ok';
  if (m.lastStatus === 'fail') return 'fail';
  return 'idle';
}

function expectLabel(m) {
  const kind = KINDS.find((k) => k.id === m.expect?.kind)?.label || m.expect?.kind || '状态码';
  return `${kind} ${m.expect?.value ?? ''}`.trim();
}

function shortTime(iso) {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return String(iso);
  const diff = Date.now() - ts;
  if (diff >= 0 && diff < 60_000) return '刚刚';
  if (diff >= 0 && diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

onMounted(async () => {
  await reload();
  unsubscribe = onIpc('monitor:changed', (state) => applyState(state));
});

onUnmounted(() => {
  try {
    unsubscribe?.();
  } catch {
    // ignore
  }
});
</script>
