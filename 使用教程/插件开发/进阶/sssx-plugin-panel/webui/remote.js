/**
 * sssx-plugin-panel 远程后台组件（ESM，宿主 importmap 注入 react）。
 *
 * 契约（见宿主 src/web/lib/plugin-remote.ts 的 PluginRemoteProps）：
 *   默认导出一个 React 组件，props:
 *     pluginId / accountKey / pagePath / apiBase / moduleBase / navigate / fetch
 * 真实项目里用 Vite 构建成单文件 ESM，并把
 *   react / react-dom / react/jsx-runtime / react-router-dom 设为 external。
 * 这里为了免构建直接用 React.createElement 编写，不依赖 JSX 转换。
 */
import React, { useCallback, useEffect, useState } from 'react';

const h = React.createElement;

const panelStyle = {
  display: 'grid',
  gap: 14,
  padding: 4,
  color: 'inherit',
};
const cardStyle = {
  border: '1px solid rgba(148, 163, 184, 0.35)',
  borderRadius: 12,
  padding: '14px 16px',
  background: 'rgba(255, 255, 255, 0.55)',
};
const gridStyle = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
  gap: 10,
};
const statStyle = {
  borderRadius: 8,
  padding: '8px 10px',
  background: 'rgba(15, 118, 110, 0.08)',
};
const labelStyle = { display: 'grid', gap: 4, fontSize: 12 };
const inputStyle = {
  width: '100%',
  padding: '7px 9px',
  borderRadius: 8,
  border: '1px solid rgba(148, 163, 184, 0.5)',
  font: 'inherit',
  color: 'inherit',
  background: 'rgba(255, 255, 255, 0.85)',
};
const btnStyle = {
  border: '1px solid rgba(15, 118, 110, 0.4)',
  borderRadius: 8,
  padding: '7px 14px',
  font: 'inherit',
  cursor: 'pointer',
  background: '#0f766e',
  color: '#fff',
};

function fmtDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const hh = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = total % 60;
  return `${hh ? `${hh} 小时 ` : ''}${mm ? `${mm} 分钟 ` : ''}${ss} 秒`;
}

export default function PanelRemote({ pluginId, accountKey, pagePath, apiBase, fetch: hostFetch }) {
  const [statsData, setStatsData] = useState(null);
  const [config, setConfig] = useState({
    enableReply: true,
    welcomeText: '',
    replyPrefix: '',
    cooldownMs: 3000,
    targetType: 'group',
    targetId: '',
  });
  const [hooks, setHooks] = useState([]);
  const [sayText, setSayText] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const request = useCallback(async (path, options) => {
    const res = await hostFetch(`${apiBase}${path}`, {
      credentials: 'same-origin',
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options && options.headers) },
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data || data.code !== 0) {
      throw new Error((data && data.message) || `HTTP ${res.status}`);
    }
    return data;
  }, [apiBase, hostFetch]);

  const applyConfig = useCallback((cfg) => {
    const next = cfg || {};
    setConfig({
      enableReply: !!next.enableReply,
      welcomeText: next.welcomeText || '',
      replyPrefix: next.replyPrefix || '',
      cooldownMs: next.cooldownMs == null ? 3000 : next.cooldownMs,
      targetType: next.targetType === 'private' ? 'private' : 'group',
      targetId: next.targetId || '',
    });
  }, []);

  const loadAll = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const statsRes = await request('/stats');
      const data = statsRes.data || {};
      setStatsData(data);
      applyConfig(data.config);
      const hooksRes = await request('/hooks');
      setHooks(hooksRes.data || []);
      setMessage('已读取最新状态与配置');
    } catch (e) {
      setError(`读取失败：${e && e.message ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  }, [applyConfig, request]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const saveConfig = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await request('/config', {
        method: 'POST',
        body: JSON.stringify({
          ...config,
          cooldownMs: Math.max(0, Number(config.cooldownMs) || 0),
        }),
      });
      applyConfig(res.data || config);
      setMessage('配置已保存并立即生效');
    } catch (e) {
      setError(`保存失败：${e && e.message ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  };

  const sendSay = async () => {
    const text = sayText.trim();
    if (!text) {
      setError('先输入要发送的文字');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await request('/say', { method: 'POST', body: JSON.stringify({ text }) });
      setMessage(`已发送：${text}`);
    } catch (e) {
      setError(`发送失败：${e && e.message ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  };

  const s = (statsData && statsData.stats) || {};
  const statItems = [
    ['当前协议模式', (statsData && statsData.ob11Mode) || '-'],
    ['连接 ID', (statsData && statsData.connectionId) || '-'],
    ['已运行', statsData ? fmtDuration(statsData.uptimeMs) : '-'],
    ['收到消息', s.messages || 0],
    ['已回复', s.replies || 0],
    ['路由被调', s.apiCalls || 0],
  ];

  const setField = (key, value) => setConfig((prev) => ({ ...prev, [key]: value }));

  return h(
    'div',
    { style: panelStyle },
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline', justifyContent: 'space-between' } },
      h('h2', { style: { margin: 0, fontSize: 18 } }, '后台面板示例 · 远程 React 模块'),
      h(
        'span',
        { style: { fontSize: 12, opacity: 0.7 } },
        `${pluginId}${accountKey ? ` @ ${accountKey}` : ' · 无账号层'} · page=${pagePath} · ${apiBase}`,
      ),
    ),
    h(
      'div',
      { style: cardStyle },
      h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, '运行状态'),
      h(
        'div',
        { style: gridStyle },
        statItems.map(([label, value]) =>
          h(
            'div',
            { key: label, style: statStyle },
            h('div', { style: { fontSize: 16, fontWeight: 600 } }, String(value)),
            h('div', { style: { fontSize: 12, opacity: 0.7 } }, label),
          ),
        ),
      ),
    ),
    h(
      'div',
      { style: cardStyle },
      h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, '插件配置（保存后立即生效，不重载插件）'),
      h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 10 } },
        h(
          'label',
          { style: { ...labelStyle, flexDirection: 'row', alignItems: 'center', gap: 8 } },
          h('input', {
            type: 'checkbox',
            checked: config.enableReply,
            onChange: (e) => setField('enableReply', e.target.checked),
          }),
          '启用消息回复',
        ),
        h(
          'label',
          { style: labelStyle },
          '欢迎语',
          h('input', {
            style: inputStyle,
            type: 'text',
            value: config.welcomeText,
            onChange: (e) => setField('welcomeText', e.target.value),
          }),
        ),
        h(
          'label',
          { style: labelStyle },
          '回复前缀（留空则不加）',
          h('input', {
            style: inputStyle,
            type: 'text',
            value: config.replyPrefix,
            onChange: (e) => setField('replyPrefix', e.target.value),
          }),
        ),
        h(
          'label',
          { style: labelStyle },
          '回复冷却（毫秒）',
          h('input', {
            style: inputStyle,
            type: 'number',
            min: 0,
            step: 100,
            value: config.cooldownMs,
            onChange: (e) => setField('cooldownMs', e.target.value),
          }),
        ),
        h(
          'label',
          { style: labelStyle },
          '主动发送目标类型',
          h(
            'select',
            {
              style: inputStyle,
              value: config.targetType,
              onChange: (e) => setField('targetType', e.target.value),
            },
            h('option', { value: 'group' }, '群聊 / 频道'),
            h('option', { value: 'private' }, '私聊'),
          ),
        ),
        h(
          'label',
          { style: labelStyle },
          '主动发送目标 ID',
          h('input', {
            style: inputStyle,
            type: 'text',
            value: config.targetId,
            placeholder: 'OneBot 填群号 / QQ 号；官方填 openid',
            onChange: (e) => setField('targetId', e.target.value),
          }),
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' } },
        h('button', { type: 'button', style: btnStyle, disabled: busy, onClick: saveConfig }, '保存配置'),
        h('button', { type: 'button', style: { ...btnStyle, background: 'transparent', color: 'inherit' }, disabled: busy, onClick: loadAll }, '刷新状态 / 重新读取'),
      ),
    ),
    h(
      'div',
      { style: cardStyle },
      h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, '主动发送测试'),
      h(
        'div',
        { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('input', {
          style: { ...inputStyle, flex: '1 1 240px' },
          type: 'text',
          value: sayText,
          placeholder: '输入要发送到目标会话的文字',
          onChange: (e) => setSayText(e.target.value),
        }),
        h('button', { type: 'button', style: btnStyle, disabled: busy, onClick: sendSay }, '发送'),
      ),
    ),
    h(
      'div',
      { style: cardStyle },
      h('h3', { style: { margin: '0 0 10px', fontSize: 14 } }, '免登录 webhook 最近记录'),
      hooks.length === 0
        ? h('div', { style: { fontSize: 12, opacity: 0.7 } }, `还没有记录。外部 POST 到 /plugin/${pluginId}/api/hook 试试。`)
        : h(
            'ul',
            { style: { margin: 0, paddingLeft: 18, display: 'grid', gap: 6, fontSize: 12 } },
            hooks.map((item, idx) =>
              h(
                'li',
                { key: `${item.at || ''}-${idx}` },
                h('code', null, String(item.at || '')),
                ` · UA: ${String(item.ua || '').slice(0, 80) || '-'} · body: ${JSON.stringify(item.body == null ? null : item.body)}`,
              ),
            ),
          ),
    ),
    message || error
      ? h(
          'div',
          { style: { fontSize: 12, color: error ? '#b91c1c' : 'inherit', opacity: error ? 1 : 0.75 } },
          error || message,
        )
      : null,
  );
}
