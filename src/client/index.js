/* global window, fetch, Blob, URL, document, FileReader */
window.__ModuleLoader__.load({
  id: '@qingfeng155/dsh-decklist',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;

    const API_BASE = '/api/dsh-decklist';
    const WRITE_HEADERS = {
      'Content-Type': 'application/json',
      'X-DSH-Decklist-Intent': 'write',
    };

    const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

    const SKIP_REASON_LABELS = {
      'not-installed': '未安装',
      'official-package': '官方插件',
      'self-package': '插件自身',
      'local-spec': '本地路径依赖',
      'invalid-package-name': '非法包名',
      'invalid-version-spec': '非法版本规范',
      'protected-package': '受保护插件',
      'existing-patch-entry': '已存在 Patch 条目',
      'already-installed': '本地已安装',
    };

    const REDACT_REASON_LABELS = {
      'sensitive-key': '敏感字段名',
      'secret-value': '疑似密钥值',
      'local-path': '本机用户路径',
      'url-credentials': 'URL 内嵌凭据',
      'private-url': '内网/本地地址',
    };

    function formatReason(map, reason) {
      return map[reason] || reason || '未知';
    }

    function slugify(text) {
      const cleaned = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[^a-z0-9]+/, '')
        .replace(/-+$/, '')
        .slice(0, 64);
      return cleaned || `deck-${Date.now().toString(36)}`;
    }

    function parseTagsInput(raw) {
      return String(raw || '')
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean);
    }

    function formatTime(iso) {
      if (!iso) return '-';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString();
    }

    /**
     * 安全复制到剪贴板（优先 Clipboard API，受限 WebView 自动降级为 textarea + execCommand）
     */
    async function copyText(text) {
      try {
        if (window?.navigator?.clipboard?.writeText) {
          await window.navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        // 降级走 execCommand
      }
      let ta = null;
      try {
        ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute?.('readonly', '');
        if (ta.style) {
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          ta.style.pointerEvents = 'none';
        }
        document.body?.appendChild?.(ta);
        ta.select?.();
        return Boolean(document.execCommand?.('copy'));
      } catch {
        return false;
      } finally {
        try {
          if (ta) document.body?.removeChild?.(ta);
        } catch {
          // 忽略节点移除异常
        }
      }
    }

    function downloadJson(filename, payload) {
      const blob = new Blob([JSON.stringify(payload, null, 2) + '\n'], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    }

    function DecklistSettingsPage() {
      const [activeTab, setActiveTab] = useState('decks');
      const [profiles, setProfiles] = useState([]);
      const [selectedProfile, setSelectedProfile] = useState('');
      const [overview, setOverview] = useState(null);
      const [snapshots, setSnapshots] = useState([]);
      const [loading, setLoading] = useState(false);
      const [busyAction, setBusyAction] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const overviewSeqRef = useRef(0);
      const snapshotsSeqRef = useRef(0);

      // Tab 1: Decks & Export & Presets
      const [showPresets, setShowPresets] = useState(true);
      const [editorOpen, setEditorOpen] = useState(false);
      const [editorIsEdit, setEditorIsEdit] = useState(false);
      const [editorId, setEditorId] = useState('');
      const [editorName, setEditorName] = useState('');
      const [editorDesc, setEditorDesc] = useState('');
      const [editorTags, setEditorTags] = useState('');
      const [editorPlugins, setEditorPlugins] = useState([]);
      const [confirmDeleteDeckId, setConfirmDeleteDeckId] = useState('');
      const [pendingBundleSwitch, setPendingBundleSwitch] = useState(null);
      const [exportResult, setExportResult] = useState(null);
      const [exportIncludeConfig, setExportIncludeConfig] = useState(true);

      // Tab 2: Import, Plan, Apply, Uninstall
      const [importSource, setImportSource] = useState('');
      const [plan, setPlan] = useState(null);
      const [selectedPackages, setSelectedPackages] = useState({});
      const [forceVersionPackages, setForceVersionPackages] = useState({});
      const [switchAfterApply, setSwitchAfterApply] = useState(false);
      const [manualCommandsOnly, setManualCommandsOnly] = useState(false);
      const [applyResult, setApplyResult] = useState(null);
      const [uninstallMode, setUninstallMode] = useState('disable');
      const [uninstallPreview, setUninstallPreview] = useState(null);

      const activeProfile = selectedProfile || overview?.profile || overview?.defaultProfile || '';
      const activeProfileLabel = activeProfile || 'desktop';
      const plugins = overview?.plugins || [];
      const state = overview?.state || {
        version: 1,
        activeDeckId: null,
        pinned: [],
        decks: [],
        appliedDecks: {},
      };
      const presets = overview?.presets || [];
      const cliAvailable = Boolean(overview?.cliAvailable);

      const optionalPlugins = useMemo(
        () => plugins.filter((p) => !p.official && !p.isSelf),
        [plugins]
      );
      const officialPlugins = useMemo(
        () => plugins.filter((p) => p.official),
        [plugins]
      );
      const selfPlugins = useMemo(
        () => plugins.filter((p) => p.isSelf),
        [plugins]
      );
      const pinnedSet = useMemo(() => new Set(state.pinned || []), [state.pinned]);
      const activeDeck = useMemo(
        () => (state.decks || []).find((d) => d.id === state.activeDeckId) || null,
        [state.decks, state.activeDeckId]
      );
      const appliedDeckEntries = useMemo(
        () => Object.entries(state.appliedDecks || {}),
        [state.appliedDecks]
      );

      const fetchSnapshots = useCallback(async (profileName) => {
        const seq = ++snapshotsSeqRef.current;
        try {
          const qs = profileName ? `?profile=${encodeURIComponent(profileName)}` : '';
          const res = await fetch(`${API_BASE}/snapshots${qs}`, { cache: 'no-store' });
          const data = await res.json();
          if (seq !== snapshotsSeqRef.current) return;
          if (!res.ok || !data.ok) {
            throw new Error(data?.error || `HTTP ${res.status}`);
          }
          setSnapshots(Array.isArray(data.snapshots) ? data.snapshots : []);
        } catch (err) {
          if (seq !== snapshotsSeqRef.current) return;
          setSnapshots([]);
          setError(`加载快照列表失败：${err?.message || String(err)}`);
        }
      }, []);

      const fetchOverview = useCallback(
        async (profileName) => {
          const seq = ++overviewSeqRef.current;
          setLoading(true);
          setError('');
          try {
            const qs = profileName ? `?profile=${encodeURIComponent(profileName)}` : '';
            const res = await fetch(`${API_BASE}/overview${qs}`, { cache: 'no-store' });
            const data = await res.json();
            if (seq !== overviewSeqRef.current) return;
            if (!res.ok || !data.ok) {
              throw new Error(data?.error || `HTTP ${res.status}`);
            }
            setOverview(data);
            if (Array.isArray(data.profiles)) {
              setProfiles(data.profiles);
            }
            const nextProfile = profileName || data.profile || data.defaultProfile || '';
            if (!profileName && nextProfile) {
              setSelectedProfile(nextProfile);
            }
            await fetchSnapshots(nextProfile);
          } catch (err) {
            if (seq !== overviewSeqRef.current) return;
            setError(`加载配装状态失败：${err?.message || String(err)}`);
          } finally {
            if (seq === overviewSeqRef.current) {
              setLoading(false);
            }
          }
        },
        [fetchSnapshots]
      );

      useEffect(() => {
        fetchOverview('');
      }, [fetchOverview]);

      const postJson = useCallback(async (endpoint, payload) => {
        const res = await fetch(`${API_BASE}${endpoint}`, {
          method: 'POST',
          headers: WRITE_HEADERS,
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        return data;
      }, []);

      const handleCopy = useCallback(async (text, label) => {
        const ok = await copyText(text);
        if (ok) {
          setError('');
          setNotice(`已复制${label}`);
        } else {
          setError(`当前环境禁止写入剪贴板，请手动复制：${text}`);
        }
      }, []);

      const handleProfileChange = useCallback(
        (nextProfile) => {
          snapshotsSeqRef.current += 1;
          setSelectedProfile(nextProfile);
          setSnapshots([]);
          setEditorOpen(false);
          setConfirmDeleteDeckId('');
          setPendingBundleSwitch(null);
          setExportResult(null);
          setPlan(null);
          setApplyResult(null);
          setUninstallPreview(null);
          fetchOverview(nextProfile);
        },
        [fetchOverview]
      );

      const handleTogglePin = useCallback(
        async (pkgName) => {
          if (busyAction || !activeProfile) return;
          setBusyAction(`pin:${pkgName}`);
          setError('');
          setNotice('');
          try {
            const current = Array.isArray(state.pinned) ? state.pinned : [];
            const nextPinned = current.includes(pkgName)
              ? current.filter((p) => p !== pkgName)
              : [...current, pkgName];
            await postJson('/decks', {
              profile: activeProfile,
              op: 'pin',
              pinned: nextPinned,
            });
            setNotice(
              current.includes(pkgName)
                ? `已取消常驻锁定：${pkgName}`
                : `已常驻锁定：${pkgName}`
            );
            await fetchOverview(activeProfile);
          } catch (err) {
            setError(`更新锁定插件失败：${err?.message || String(err)}`);
          } finally {
            setBusyAction('');
          }
        },
        [busyAction, activeProfile, state.pinned, postJson, fetchOverview]
      );

      const openNewDeckEditor = useCallback(() => {
        const enabledNames = optionalPlugins
          .filter((p) => p.effectiveEnabled)
          .map((p) => p.name);
        setEditorIsEdit(false);
        setEditorId(`deck-${Date.now().toString(36).slice(-5)}`);
        setEditorName('');
        setEditorDesc('');
        setEditorTags('');
        setEditorPlugins(enabledNames);
        setEditorOpen(true);
        setConfirmDeleteDeckId('');
      }, [optionalPlugins]);

      const openEditDeckEditor = useCallback((deck) => {
        setEditorIsEdit(true);
        setEditorId(deck.id);
        setEditorName(deck.name);
        setEditorDesc(deck.description || '');
        setEditorTags(Array.isArray(deck.tags) ? deck.tags.join(', ') : '');
        setEditorPlugins(Array.isArray(deck.plugins) ? [...deck.plugins] : []);
        setEditorOpen(true);
        setConfirmDeleteDeckId('');
      }, []);

      const toggleEditorPlugin = useCallback((pkgName) => {
        setEditorPlugins((prev) =>
          prev.includes(pkgName) ? prev.filter((p) => p !== pkgName) : [...prev, pkgName]
        );
      }, []);

      const handleSaveDeck = useCallback(async () => {
        if (busyAction || !activeProfile) return;
        const name = editorName.trim();
        const id = (editorId.trim() || slugify(name)).trim();
        if (!name) {
          setError('请填写卡组名称');
          return;
        }
        if (!SLUG_RE.test(id)) {
          setError('卡组 ID 需为字母或数字开头，仅含字母、数字、点、短横线或下划线（≤64 字符）');
          return;
        }
        setBusyAction('save-deck');
        setError('');
        setNotice('');
        try {
          await postJson('/decks', {
            profile: activeProfile,
            op: 'upsert',
            deck: {
              id,
              name,
              description: editorDesc.trim(),
              tags: parseTagsInput(editorTags),
              plugins: editorPlugins,
            },
          });
          setEditorOpen(false);
          setNotice(`已保存卡组「${name}」(${editorPlugins.length} 个插件)`);
          await fetchOverview(activeProfile);
        } catch (err) {
          setError(`保存卡组失败：${err?.message || String(err)}`);
        } finally {
          setBusyAction('');
        }
      }, [
        busyAction,
        activeProfile,
        editorName,
        editorId,
        editorDesc,
        editorTags,
        editorPlugins,
        postJson,
        fetchOverview,
      ]);

      const handleDeleteDeck = useCallback(
        async (deckId) => {
          if (busyAction || !activeProfile) return;
          setBusyAction(`del:${deckId}`);
          setError('');
          setNotice('');
          try {
            await postJson('/decks', {
              profile: activeProfile,
              op: 'delete',
              deckId,
            });
            setConfirmDeleteDeckId('');
            setNotice(`已删除卡组 ${deckId}`);
            await fetchOverview(activeProfile);
          } catch (err) {
            setError(`删除卡组失败：${err?.message || String(err)}`);
          } finally {
            setBusyAction('');
          }
        },
        [busyAction, activeProfile, postJson, fetchOverview]
      );

      const handleSwitchDeck = useCallback(
        async (deckId, allowBundleEdit = false) => {
          if (busyAction || !activeProfile) return;
          setBusyAction(`switch:${deckId}`);
          setError('');
          setNotice('');
          try {
            const data = await postJson('/switch', {
              profile: activeProfile,
              deckId,
              allowBundleEdit,
            });
            const result = data.result || {};
            const restartList = Array.isArray(result.requiresRestartBundleEdit)
              ? result.requiresRestartBundleEdit
              : [];
            if (!allowBundleEdit && restartList.length > 0) {
              setPendingBundleSwitch({
                deckId,
                plugins: restartList,
                summary: result.summary || '',
              });
              setNotice(
                result.summary || `已热切 ${deckId}，另有 ${restartList.length} 个插件需修改 bundles 并重启 DSH`
              );
            } else {
              setPendingBundleSwitch(null);
              setNotice(
                result.summary ||
                  `已切换至卡组「${deckId}」${result.snapshotId ? `（快照 ${result.snapshotId}）` : ''}`
              );
            }
            await fetchOverview(activeProfile);
          } catch (err) {
            setError(`切换卡组失败：${err?.message || String(err)}`);
          } finally {
            setBusyAction('');
          }
        },
        [busyAction, activeProfile, postJson, fetchOverview]
      );

      const handleExportDeck = useCallback(
        async (meta, includeCfg = exportIncludeConfig) => {
          if (busyAction || !activeProfile) return;
          if (Array.isArray(meta.plugins) && meta.plugins.length === 0) {
            setError(`卡组「${meta.name}」未包含任何插件，无法导出`);
            return;
          }
          setBusyAction(`export:${meta.id}`);
          setError('');
          setNotice('');
          try {
            const payload = {
              profile: activeProfile,
              id: meta.id,
              name: meta.name,
              includeConfig: includeCfg,
            };
            if (meta.description) payload.description = meta.description;
            if (Array.isArray(meta.tags) && meta.tags.length > 0) payload.tags = meta.tags;
            if (Array.isArray(meta.plugins) && meta.plugins.length > 0) {
              payload.plugins = meta.plugins;
            }
            const data = await postJson('/export', payload);
            setExportResult({
              meta,
              includeConfig: includeCfg,
              ...data.result,
            });
            const redactionCount = (data.result?.redactions || []).length;
            setNotice(`已生成「${meta.name}」脱敏分享码（自动脱敏 ${redactionCount} 项敏感配置）`);
          } catch (err) {
            setError(`导出失败：${err?.message || String(err)}`);
          } finally {
            setBusyAction('');
          }
        },
        [busyAction, activeProfile, exportIncludeConfig, postJson]
      );

      const handleRunPlan = useCallback(
        async (overrideSource) => {
          const sourceText = (typeof overrideSource === 'string' ? overrideSource : importSource).trim();
          if (!sourceText) {
            setError('请输入 DSHDECK1: 分享码、decklist.v1 JSON 或 https:// 链接');
            return;
          }
          if (busyAction || !activeProfile) return;
          setBusyAction('plan');
          setError('');
          setNotice('');
          setApplyResult(null);
          try {
            const data = await postJson('/plan', {
              profile: activeProfile,
              source: sourceText,
            });
            const nextPlan = data.plan;
            setPlan(nextPlan);
            const nextSelected = {};
            for (const item of nextPlan?.items?.to_install || []) {
              nextSelected[item.package] = true;
            }
            for (const item of nextPlan?.items?.to_enable || []) {
              nextSelected[item.package] = true;
            }
            for (const item of nextPlan?.items?.version_diff || []) {
              nextSelected[item.package] = true;
            }
            for (const item of nextPlan?.items?.already_installed || []) {
              nextSelected[item.package] = true;
            }
            setSelectedPackages(nextSelected);
            setForceVersionPackages({});
            setNotice(
              `预演完成：待安装 ${nextPlan?.summary?.toInstall ?? 0} · 待启用 ${nextPlan?.summary?.toEnable ?? 0} · 冲突 ${nextPlan?.summary?.conflictCount ?? 0}`
            );
          } catch (err) {
            setPlan(null);
            setError(`预演失败：${err?.message || String(err)}`);
          } finally {
            setBusyAction('');
          }
        },
        [importSource, busyAction, activeProfile, postJson]
      );

      const handleSendPresetToPlan = useCallback(
        (preset) => {
          const jsonText = JSON.stringify(preset.decklist, null, 2);
          setImportSource(jsonText);
          setActiveTab('import');
          setPlan(null);
          setApplyResult(null);
          handleRunPlan(jsonText);
        },
        [handleRunPlan]
      );

      const handleLocalJsonFile = useCallback((event) => {
        const file = event?.target?.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          const text = typeof reader.result === 'string' ? reader.result : '';
          setImportSource(text);
          setPlan(null);
          setApplyResult(null);
          setError('');
          setNotice(`已读取本地文件「${file.name}」，点击「预演 Plan」查看变更`);
        };
        reader.onerror = () => {
          setError('读取本地 JSON 文件失败');
        };
        reader.readAsText(file, 'utf-8');
        if (event?.target) event.target.value = '';
      }, []);

      const handleApplyDecklist = useCallback(async () => {
        const sourceText = importSource.trim();
        if (!sourceText) {
          setError('请先输入配方内容并预演');
          return;
        }
        if (busyAction || !activeProfile) return;
        setBusyAction('apply');
        setError('');
        setNotice('');
        try {
          const picked = Object.entries(selectedPackages)
            .filter(([, checked]) => Boolean(checked))
            .map(([pkg]) => pkg);
          const forced = Object.entries(forceVersionPackages)
            .filter(([, checked]) => Boolean(checked))
            .map(([pkg]) => pkg);
          const data = await postJson('/apply', {
            profile: activeProfile,
            source: sourceText,
            selectedPackages: picked,
            forceVersionPackages: forced,
            switchAfterApply,
            manualCommandsOnly,
          });
          setApplyResult(data.result);
          setNotice(data.result?.summary || '配方已安全套用');
          await fetchOverview(activeProfile);
        } catch (err) {
          setError(`套用配方失败：${err?.message || String(err)}`);
        } finally {
          setBusyAction('');
        }
      }, [
        importSource,
        busyAction,
        activeProfile,
        selectedPackages,
        forceVersionPackages,
        switchAfterApply,
        manualCommandsOnly,
        postJson,
        fetchOverview,
      ]);

      const handlePreviewUninstall = useCallback(
        async (deckId, mode = uninstallMode) => {
          if (busyAction || !activeProfile) return;
          setBusyAction(`uninstall-preview:${deckId}`);
          setError('');
          setNotice('');
          try {
            const data = await postJson('/uninstall', {
              profile: activeProfile,
              deckId,
              mode,
              dryRun: true,
            });
            setUninstallPreview(data.result);
          } catch (err) {
            setError(`卸载预演失败：${err?.message || String(err)}`);
          } finally {
            setBusyAction('');
          }
        },
        [busyAction, activeProfile, uninstallMode, postJson]
      );

      const handleConfirmUninstall = useCallback(async () => {
        if (!uninstallPreview || busyAction || !activeProfile) return;
        setBusyAction(`uninstall-exec:${uninstallPreview.deckId}`);
        setError('');
        setNotice('');
        try {
          const data = await postJson('/uninstall', {
            profile: activeProfile,
            deckId: uninstallPreview.deckId,
            mode: uninstallPreview.mode,
            dryRun: false,
          });
          setUninstallPreview(null);
          setNotice(data.result?.summary || `已卸载卡组 ${uninstallPreview.deckId}`);
          await fetchOverview(activeProfile);
        } catch (err) {
          setError(`执行卸载失败：${err?.message || String(err)}`);
        } finally {
          setBusyAction('');
        }
      }, [uninstallPreview, busyAction, activeProfile, postJson, fetchOverview]);

      const handleRollback = useCallback(
        async (snapshotId) => {
          if (!snapshotId || busyAction || !activeProfile) return;
          setBusyAction(`rollback:${snapshotId}`);
          setError('');
          setNotice('');
          try {
            const data = await postJson('/rollback', {
              profile: activeProfile,
              snapshotId,
            });
            const restored = (data.result?.restoredFiles || []).join(', ') || '无';
            setNotice(`已回滚快照 ${snapshotId}（恢复文件：${restored}）`);
            await fetchOverview(activeProfile);
          } catch (err) {
            setError(`回滚失败：${err?.message || String(err)}`);
          } finally {
            setBusyAction('');
          }
        },
        [busyAction, activeProfile, postJson, fetchOverview]
      );

      const cardStyle = {
        border: '1px solid var(--border-color, rgba(128,128,128,0.22))',
        borderRadius: 10,
        padding: 14,
        background: 'var(--bg-secondary, rgba(128,128,128,0.05))',
      };

      const btnStyle = (primary, disabled, danger) => ({
        padding: '6px 12px',
        borderRadius: 7,
        border: primary || danger
          ? 'none'
          : '1px solid var(--border-color, rgba(128,128,128,0.3))',
        background: danger ? '#dc2626' : primary ? '#2563eb' : 'transparent',
        color: primary || danger ? '#fff' : 'inherit',
        cursor: disabled ? 'not-allowed' : 'pointer',
        fontSize: 13,
        fontWeight: 500,
        opacity: disabled ? 0.6 : 1,
      });

      const tabBtnStyle = (active) => ({
        padding: '7px 14px',
        borderRadius: 8,
        border: active
          ? '1px solid #2563eb'
          : '1px solid var(--border-color, rgba(128,128,128,0.25))',
        background: active ? 'rgba(37,99,235,0.12)' : 'transparent',
        color: active ? '#2563eb' : 'inherit',
        fontWeight: active ? 600 : 500,
        fontSize: 13,
        cursor: 'pointer',
      });

      const chipStyle = (bg, fg, border) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 500,
        background: bg,
        color: fg,
        border: `1px solid ${border}`,
      });

      const inputStyle = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 10px',
        borderRadius: 7,
        border: '1px solid var(--border-color, rgba(128,128,128,0.3))',
        background: 'transparent',
        color: 'inherit',
        fontSize: 13,
        fontFamily: 'inherit',
      };

      const editorPluginCandidates = useMemo(() => {
        const names = new Set(optionalPlugins.map((p) => p.name));
        for (const name of editorPlugins) {
          names.add(name);
        }
        return [...names].sort((a, b) => a.localeCompare(b));
      }, [optionalPlugins, editorPlugins]);

      const enabledOptionalCount = optionalPlugins.filter((p) => p.effectiveEnabled).length;
      const planItems = plan?.items || {
        already_installed: [],
        to_enable: [],
        to_install: [],
        version_diff: [],
        config_to_seed: [],
        config_skipped_existing: [],
        skipped_unsafe: [],
      };
      const planConflicts = plan?.conflicts || [];
      const emergencyCmd = `npx @qingfeng155/dsh-decklist snapshots --profile ${activeProfileLabel}`;

      return h(
        'div',
        {
          style: {
            padding: '16px 20px',
            maxWidth: 960,
            fontFamily: 'system-ui, -apple-system, sans-serif',
          },
        },
        // Header
        h(
          'div',
          {
            style: {
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10,
              marginBottom: 14,
            },
          },
          h(
            'div',
            null,
            h(
              'h2',
              { style: { margin: 0, fontSize: 18, fontWeight: 600 } },
              '🃏 DSH Decklist · 场景配装与卡组配方'
            ),
            h(
              'div',
              {
                style: {
                  fontSize: 12,
                  opacity: 0.75,
                  marginTop: 4,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                },
              },
              h('span', null, '零依赖 · 零 Agent Token 税 · 写前强制快照与一键回滚'),
              overview &&
                h(
                  'span',
                  {
                    style: cliAvailable
                      ? chipStyle('rgba(22,163,74,0.12)', '#16a34a', 'rgba(22,163,74,0.35)')
                      : chipStyle('rgba(245,158,11,0.12)', '#d97706', 'rgba(245,158,11,0.35)'),
                  },
                  cliAvailable ? 'DSH CLI 可用' : '未检测到 DSH CLI（安装将给出手动命令）'
                )
            )
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            profiles.length > 0 &&
              h(
                'select',
                {
                  value: activeProfile,
                  onChange: (e) => handleProfileChange(e.target.value),
                  style: {
                    padding: '6px 10px',
                    borderRadius: 7,
                    border: '1px solid var(--border-color, rgba(128,128,128,0.3))',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 13,
                  },
                },
                profiles.map((p) => h('option', { key: p, value: p }, `Profile: ${p}`))
              ),
            h(
              'button',
              {
                type: 'button',
                disabled: loading,
                onClick: () => fetchOverview(activeProfile),
                style: btnStyle(false, loading),
              },
              loading ? '刷新中...' : '刷新'
            )
          )
        ),

        // 3-Tab Switcher
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => setActiveTab('decks'),
              style: tabBtnStyle(activeTab === 'decks'),
            },
            '我的卡组'
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => setActiveTab('import'),
              style: tabBtnStyle(activeTab === 'import'),
            },
            '导入与抄作业'
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => setActiveTab('snapshots'),
              style: tabBtnStyle(activeTab === 'snapshots'),
            },
            `快照回滚 (${snapshots.length})`
          )
        ),

        // Toast Banner
        notice &&
          h(
            'div',
            {
              style: {
                ...cardStyle,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                borderColor: 'rgba(22,163,74,0.45)',
                background: 'rgba(22,163,74,0.1)',
                color: '#16a34a',
                marginBottom: 12,
                fontSize: 13,
              },
            },
            h('span', null, `✓ ${notice}`),
            h(
              'button',
              {
                type: 'button',
                onClick: () => setNotice(''),
                style: {
                  background: 'transparent',
                  border: 'none',
                  color: 'inherit',
                  cursor: 'pointer',
                  fontSize: 14,
                },
              },
              '×'
            )
          ),
        error &&
          h(
            'div',
            {
              style: {
                ...cardStyle,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                borderColor: 'rgba(239,68,68,0.5)',
                background: 'rgba(239,68,68,0.1)',
                color: '#ef4444',
                marginBottom: 12,
                fontSize: 13,
              },
            },
            h('span', null, error),
            h(
              'button',
              {
                type: 'button',
                onClick: () => setError(''),
                style: {
                  background: 'transparent',
                  border: 'none',
                  color: 'inherit',
                  cursor: 'pointer',
                  fontSize: 14,
                },
              },
              '×'
            )
          ),

        // TAB 1: 我的卡组
        activeTab === 'decks' &&
          h(
            React.Fragment,
            null,
            // Active Deck Banner & Pinned Lock Bar
            h(
              'div',
              { style: { ...cardStyle, marginBottom: 14 } },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 10,
                    marginBottom: 10,
                  },
                },
                h(
                  'div',
                  null,
                  h(
                    'div',
                    { style: { fontSize: 14, fontWeight: 600 } },
                    activeDeck
                      ? `当前卡组：${activeDeck.name} (${activeDeck.id})`
                      : state.activeDeckId
                        ? `当前卡组：${state.activeDeckId}`
                        : '当前状态：自定义自由启用（未绑定卡组）'
                  ),
                  h(
                    'div',
                    { style: { fontSize: 12, opacity: 0.72, marginTop: 3 } },
                    `已启用可选插件 ${enabledOptionalCount} / ${optionalPlugins.length} · 官方核心 ${officialPlugins.length} · 自身 ${selfPlugins.length}`
                  )
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: Boolean(busyAction) || !activeProfile,
                      onClick: openNewDeckEditor,
                      style: btnStyle(true, Boolean(busyAction) || !activeProfile),
                    },
                    '+ 从当前启用插件新建卡组'
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: Boolean(busyAction) || !activeProfile,
                      onClick: () =>
                        handleExportDeck({
                          id: slugify(`${activeProfileLabel}-current`),
                          name: `${activeProfileLabel} 当前配装`,
                          description: `Exported from profile ${activeProfileLabel}`,
                          tags: [],
                          plugins: undefined,
                        }),
                      style: btnStyle(false, Boolean(busyAction) || !activeProfile),
                    },
                    '导出当前启用插件'
                  )
                )
              ),
              h(
                'div',
                {
                  style: {
                    paddingTop: 10,
                    borderTop: '1px solid var(--border-color, rgba(128,128,128,0.18))',
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                  },
                },
                h('span', { style: { opacity: 0.75, marginRight: 2 } }, '常驻锁定（切换时永不禁用）：'),
                h(
                  'span',
                  { style: chipStyle('rgba(16,185,129,0.12)', '#059669', 'rgba(16,185,129,0.35)') },
                  `🔒 官方核心 (${officialPlugins.length})`
                ),
                h(
                  'span',
                  { style: chipStyle('rgba(16,185,129,0.12)', '#059669', 'rgba(16,185,129,0.35)') },
                  '🔒 dsh-decklist'
                ),
                optionalPlugins.map((plugin) => {
                  const isPinned = pinnedSet.has(plugin.name);
                  return h(
                    'button',
                    {
                      key: plugin.name,
                      type: 'button',
                      disabled: Boolean(busyAction),
                      onClick: () => handleTogglePin(plugin.name),
                      title: isPinned ? '点击取消常驻锁定' : '点击常驻锁定',
                      style: {
                        ...chipStyle(
                          isPinned ? 'rgba(37,99,235,0.14)' : 'transparent',
                          isPinned ? '#2563eb' : 'inherit',
                          isPinned
                            ? 'rgba(37,99,235,0.45)'
                            : 'var(--border-color, rgba(128,128,128,0.3))'
                        ),
                        cursor: busyAction ? 'not-allowed' : 'pointer',
                        opacity: isPinned ? 1 : 0.75,
                      },
                    },
                    isPinned ? `📌 ${plugin.name}` : `+ ${plugin.name}`
                  );
                })
              )
            ),

            // Restart / bundle edit confirmation prompt
            pendingBundleSwitch &&
              h(
                'div',
                {
                  style: {
                    ...cardStyle,
                    marginBottom: 14,
                    borderColor: 'rgba(245,158,11,0.5)',
                    background: 'rgba(245,158,11,0.1)',
                  },
                },
                h(
                  'div',
                  { style: { fontSize: 13, fontWeight: 600, color: '#b45309', marginBottom: 6 } },
                  `⚠ 卡组「${pendingBundleSwitch.deckId}」包含需要修改 package.json bundles 并重启 DSH 的插件：`
                ),
                h(
                  'div',
                  { style: { fontSize: 12, marginBottom: 10, opacity: 0.9 } },
                  pendingBundleSwitch.plugins.join(', ')
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8 } },
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: Boolean(busyAction),
                      onClick: () => handleSwitchDeck(pendingBundleSwitch.deckId, true),
                      style: btnStyle(true, Boolean(busyAction)),
                    },
                    '确认写入 bundles（需重启 DSH）'
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setPendingBundleSwitch(null),
                      style: btnStyle(false, false),
                    },
                    '暂不修改'
                  )
                )
              ),

            // Inline Deck Editor
            editorOpen &&
              h(
                'div',
                {
                  style: {
                    ...cardStyle,
                    marginBottom: 14,
                    borderColor: 'rgba(37,99,235,0.45)',
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 10,
                    },
                  },
                  h('strong', { style: { fontSize: 14 } }, editorIsEdit ? `编辑卡组：${editorId}` : '新建本地卡组'),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setEditorOpen(false),
                      style: { ...btnStyle(false, false), padding: '3px 8px', fontSize: 12 },
                    },
                    '取消'
                  )
                ),
                h(
                  'div',
                  {
                    style: {
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                      gap: 10,
                      marginBottom: 10,
                    },
                  },
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', null, '卡组名称 *'),
                    h('input', {
                      type: 'text',
                      value: editorName,
                      placeholder: '例如：前端开发主力组',
                      onChange: (e) => setEditorName(e.target.value),
                      style: inputStyle,
                    })
                  ),
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', null, '卡组 ID（英文/数字 slug）'),
                    h('input', {
                      type: 'text',
                      value: editorId,
                      disabled: editorIsEdit,
                      placeholder: 'frontend-dev',
                      onChange: (e) => setEditorId(e.target.value),
                      style: { ...inputStyle, opacity: editorIsEdit ? 0.65 : 1 },
                    })
                  )
                ),
                h(
                  'div',
                  {
                    style: {
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                      gap: 10,
                      marginBottom: 10,
                    },
                  },
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', null, '描述'),
                    h('input', {
                      type: 'text',
                      value: editorDesc,
                      placeholder: '适用场景说明',
                      onChange: (e) => setEditorDesc(e.target.value),
                      style: inputStyle,
                    })
                  ),
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', null, '标签（逗号分隔）'),
                    h('input', {
                      type: 'text',
                      value: editorTags,
                      placeholder: 'coding, debug',
                      onChange: (e) => setEditorTags(e.target.value),
                      style: inputStyle,
                    })
                  )
                ),
                h(
                  'div',
                  { style: { fontSize: 12, marginBottom: 6, fontWeight: 500 } },
                  `勾选要包含的可选插件（已选 ${editorPlugins.length} 个）：`
                ),
                editorPluginCandidates.length === 0
                  ? h('div', { style: { fontSize: 12, opacity: 0.7, marginBottom: 10 } }, '当前 profile 暂无第三方可选插件。')
                  : h(
                      'div',
                      {
                        style: {
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                          gap: 6,
                          marginBottom: 12,
                          maxHeight: 200,
                          overflowY: 'auto',
                        },
                      },
                      editorPluginCandidates.map((pkgName) => {
                        const info = optionalPlugins.find((p) => p.name === pkgName);
                        const checked = editorPlugins.includes(pkgName);
                        return h(
                          'label',
                          {
                            key: pkgName,
                            style: {
                              display: 'flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '5px 8px',
                              borderRadius: 6,
                              border: '1px solid var(--border-color, rgba(128,128,128,0.2))',
                              fontSize: 12,
                              cursor: 'pointer',
                            },
                          },
                          h('input', {
                            type: 'checkbox',
                            checked,
                            onChange: () => toggleEditorPlugin(pkgName),
                          }),
                          h('span', { style: { wordBreak: 'break-all' } }, pkgName),
                          info &&
                            h(
                              'span',
                              { style: { opacity: 0.6, marginLeft: 'auto', fontSize: 11 } },
                              info.installedVersion || info.versionSpec
                            )
                        );
                      })
                    ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8 } },
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: Boolean(busyAction),
                      onClick: handleSaveDeck,
                      style: btnStyle(true, Boolean(busyAction)),
                    },
                    busyAction === 'save-deck' ? '保存中...' : '保存卡组'
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setEditorOpen(false),
                      style: btnStyle(false, false),
                    },
                    '取消'
                  )
                )
              ),

            // Export Modal / Panel
            exportResult &&
              h(
                'div',
                {
                  style: {
                    ...cardStyle,
                    marginBottom: 14,
                    borderColor: 'rgba(37,99,235,0.45)',
                  },
                },
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                      marginBottom: 10,
                    },
                  },
                  h(
                    'strong',
                    { style: { fontSize: 14 } },
                    `📤 脱敏导出：${exportResult.decklist?.name || exportResult.meta?.name}`
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    h(
                      'label',
                      { style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 } },
                      h('input', {
                        type: 'checkbox',
                        checked: exportIncludeConfig,
                        onChange: (e) => {
                          const next = Boolean(e.target.checked);
                          setExportIncludeConfig(next);
                          handleExportDeck(exportResult.meta, next);
                        },
                      }),
                      '附带脱敏配置'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => handleCopy(exportResult.deckCode, '分享码'),
                        style: btnStyle(true, false),
                      },
                      '复制分享码'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () =>
                          downloadJson(
                            `${exportResult.decklist?.id || 'deck'}.decklist.json`,
                            exportResult.decklist
                          ),
                        style: btnStyle(false, false),
                      },
                      '下载 .decklist.json'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => setExportResult(null),
                        style: btnStyle(false, false),
                      },
                      '关闭'
                    )
                  )
                ),
                h('textarea', {
                  readOnly: true,
                  value: exportResult.deckCode || '',
                  rows: 3,
                  style: {
                    ...inputStyle,
                    fontFamily: 'monospace',
                    fontSize: 12,
                    marginBottom: 10,
                    wordBreak: 'break-all',
                  },
                }),
                // Redactions Privacy Audit Table
                h(
                  'div',
                  { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } },
                  `隐私脱敏审计（${(exportResult.redactions || []).length} 项已移除）`
                ),
                (exportResult.redactions || []).length === 0
                  ? h(
                      'div',
                      { style: { fontSize: 12, opacity: 0.7, marginBottom: 8 } },
                      '未检测到敏感字段或本地私有路径。'
                    )
                  : h(
                      'div',
                      { style: { overflowX: 'auto', marginBottom: 10 } },
                      h(
                        'table',
                        { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } },
                        h(
                          'thead',
                          null,
                          h(
                            'tr',
                            { style: { textAlign: 'left', opacity: 0.7 } },
                            h('th', { style: { padding: '4px 8px 4px 0' } }, '插件'),
                            h('th', { style: { padding: '4px 8px' } }, '字段路径'),
                            h('th', { style: { padding: '4px 0 4px 8px' } }, '原因')
                          )
                        ),
                        h(
                          'tbody',
                          null,
                          exportResult.redactions.map((r, idx) =>
                            h(
                              'tr',
                              {
                                key: `${r.plugin}:${r.keyPath}:${idx}`,
                                style: { borderTop: '1px solid rgba(128,128,128,0.16)' },
                              },
                              h('td', { style: { padding: '4px 8px 4px 0' } }, r.plugin),
                              h('td', { style: { padding: '4px 8px', fontFamily: 'monospace' } }, r.keyPath),
                              h(
                                'td',
                                { style: { padding: '4px 0 4px 8px', color: '#d97706' } },
                                formatReason(REDACT_REASON_LABELS, r.reason)
                              )
                            )
                          )
                        )
                      )
                    ),
                // Skipped local warnings
                (exportResult.skippedLocal || []).length > 0 &&
                  h(
                    'div',
                    {
                      style: {
                        fontSize: 12,
                        padding: '8px 10px',
                        borderRadius: 7,
                        background: 'rgba(245,158,11,0.1)',
                        border: '1px solid rgba(245,158,11,0.35)',
                        color: '#b45309',
                      },
                    },
                    h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '已跳过的插件：'),
                    exportResult.skippedLocal.map((item, idx) =>
                      h(
                        'div',
                        { key: `${item.package}:${idx}` },
                        `• ${item.package}${item.versionSpec ? ` (${item.versionSpec})` : ''} — ${formatReason(SKIP_REASON_LABELS, item.reason)}`
                      )
                    )
                  ),
                (exportResult.warnings || []).length > 0 &&
                  h(
                    'div',
                    { style: { fontSize: 12, opacity: 0.8, marginTop: 8 } },
                    exportResult.warnings.map((w, idx) => h('div', { key: idx }, `提示：${w}`))
                  )
              ),

            // Saved Decks Cards Grid
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: 8,
                },
              },
              h(
                'h3',
                { style: { margin: 0, fontSize: 15, fontWeight: 600 } },
                `本地卡组（${(state.decks || []).length}）`
              )
            ),
            (state.decks || []).length === 0
              ? h(
                  'div',
                  {
                    style: {
                      ...cardStyle,
                      textAlign: 'center',
                      padding: 20,
                      fontSize: 13,
                      opacity: 0.78,
                      marginBottom: 14,
                    },
                  },
                  '暂无本地卡组。点击上方「+ 从当前启用插件新建卡组」，或直接试用下方内置起步模板。'
                )
              : h(
                  'div',
                  {
                    style: {
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                      gap: 12,
                      marginBottom: 16,
                    },
                  },
                  state.decks.map((deck) => {
                    const isActive = state.activeDeckId === deck.id;
                    const confirmingDel = confirmDeleteDeckId === deck.id;
                    return h(
                      'div',
                      {
                        key: deck.id,
                        style: {
                          ...cardStyle,
                          borderColor: isActive
                            ? '#2563eb'
                            : 'var(--border-color, rgba(128,128,128,0.22))',
                          boxShadow: isActive ? '0 0 0 1px rgba(37,99,235,0.4)' : 'none',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        },
                      },
                      h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'flex-start',
                            gap: 8,
                          },
                        },
                        h(
                          'div',
                          null,
                          h('div', { style: { fontSize: 14, fontWeight: 600 } }, deck.name),
                          h('div', { style: { fontSize: 11, opacity: 0.65, fontFamily: 'monospace' } }, deck.id)
                        ),
                        isActive &&
                          h(
                            'span',
                            {
                              style: chipStyle(
                                'rgba(37,99,235,0.14)',
                                '#2563eb',
                                'rgba(37,99,235,0.45)'
                              ),
                            },
                            '当前激活'
                          )
                      ),
                      deck.description &&
                        h('div', { style: { fontSize: 12, opacity: 0.85 } }, deck.description),
                      h(
                        'div',
                        { style: { fontSize: 12, opacity: 0.78 } },
                        `包含 ${deck.plugins.length} 个插件` +
                          (Array.isArray(deck.tags) && deck.tags.length > 0
                            ? ` · #${deck.tags.join(' #')}`
                            : '')
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto' } },
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: Boolean(busyAction),
                            onClick: () => handleSwitchDeck(deck.id, false),
                            style: {
                              ...btnStyle(true, Boolean(busyAction)),
                              padding: '5px 10px',
                              fontSize: 12,
                            },
                          },
                          busyAction === `switch:${deck.id}` ? '切换中...' : '一键热切'
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: Boolean(busyAction),
                            onClick: () => openEditDeckEditor(deck),
                            style: {
                              ...btnStyle(false, Boolean(busyAction)),
                              padding: '5px 10px',
                              fontSize: 12,
                            },
                          },
                          '编辑'
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: Boolean(busyAction),
                            onClick: () => handleExportDeck(deck),
                            style: {
                              ...btnStyle(false, Boolean(busyAction)),
                              padding: '5px 10px',
                              fontSize: 12,
                            },
                          },
                          busyAction === `export:${deck.id}` ? '导出中...' : '脱敏导出 / 分享码'
                        ),
                        confirmingDel
                          ? h(
                              'div',
                              { style: { display: 'flex', gap: 4 } },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  disabled: Boolean(busyAction),
                                  onClick: () => handleDeleteDeck(deck.id),
                                  style: {
                                    ...btnStyle(false, Boolean(busyAction), true),
                                    padding: '5px 8px',
                                    fontSize: 12,
                                  },
                                },
                                '确认删除'
                              ),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  onClick: () => setConfirmDeleteDeckId(''),
                                  style: {
                                    ...btnStyle(false, false),
                                    padding: '5px 8px',
                                    fontSize: 12,
                                  },
                                },
                                '取消'
                              )
                            )
                          : h(
                              'button',
                              {
                                type: 'button',
                                disabled: Boolean(busyAction),
                                onClick: () => setConfirmDeleteDeckId(deck.id),
                                style: {
                                  ...btnStyle(false, Boolean(busyAction)),
                                  padding: '5px 10px',
                                  fontSize: 12,
                                  color: '#dc2626',
                                  borderColor: 'rgba(220,38,38,0.4)',
                                },
                              },
                              '删除'
                            )
                      )
                    );
                  })
                ),

            // Collapsible Built-in Starter Templates
            h(
              'div',
              { style: { ...cardStyle, padding: '10px 14px' } },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                  },
                },
                h('strong', { style: { fontSize: 13 } }, `内置起步模板（${presets.length}）`),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setShowPresets(!showPresets),
                    style: { ...btnStyle(false, false), padding: '3px 9px', fontSize: 12 },
                  },
                  showPresets ? '收起' : '展开'
                )
              ),
              showPresets &&
                h(
                  'div',
                  {
                    style: {
                      marginTop: 10,
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                      gap: 10,
                    },
                  },
                  presets.map((preset) => {
                    const isStatic = preset.kind === 'static-decklist';
                    return h(
                      'div',
                      {
                        key: preset.id,
                        style: {
                          padding: 10,
                          borderRadius: 8,
                          border: '1px solid var(--border-color, rgba(128,128,128,0.2))',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        },
                      },
                      h(
                        'div',
                        { style: { display: 'flex', justifyContent: 'space-between', gap: 6 } },
                        h('span', { style: { fontSize: 13, fontWeight: 600 } }, preset.name),
                        h(
                          'span',
                          {
                            style: chipStyle(
                              isStatic ? 'rgba(139,92,246,0.12)' : 'rgba(14,165,233,0.12)',
                              isStatic ? '#7c3aed' : '#0284c7',
                              isStatic ? 'rgba(139,92,246,0.35)' : 'rgba(14,165,233,0.35)'
                            ),
                          },
                          isStatic ? '示例配方' : '动态场景'
                        )
                      ),
                      h('div', { style: { fontSize: 11, opacity: 0.78 } }, preset.description),
                      h(
                        'div',
                        { style: { marginTop: 'auto', paddingTop: 4 } },
                        isStatic
                          ? h(
                              'button',
                              {
                                type: 'button',
                                disabled: Boolean(busyAction),
                                onClick: () => handleSendPresetToPlan(preset),
                                style: {
                                  ...btnStyle(false, Boolean(busyAction)),
                                  padding: '4px 10px',
                                  fontSize: 12,
                                  borderColor: '#7c3aed',
                                  color: '#7c3aed',
                                },
                              },
                              '送入导入页预演'
                            )
                          : h(
                              'button',
                              {
                                type: 'button',
                                disabled: Boolean(busyAction),
                                onClick: () => handleSwitchDeck(preset.id, false),
                                style: {
                                  ...btnStyle(false, Boolean(busyAction)),
                                  padding: '4px 10px',
                                  fontSize: 12,
                                },
                              },
                              `切换 (${(preset.plugins || []).length} 插件)`
                            )
                      )
                    );
                  })
                )
            )
          ),

        // TAB 2: 导入与抄作业
        activeTab === 'import' &&
          h(
            React.Fragment,
            null,
            h(
              'div',
              { style: { ...cardStyle, marginBottom: 14 } },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                    marginBottom: 8,
                  },
                },
                h('strong', { style: { fontSize: 14 } }, '导入配方（分享码 / JSON / HTTPS 链接）'),
                h(
                  'label',
                  {
                    style: {
                      ...btnStyle(false, false),
                      padding: '4px 10px',
                      fontSize: 12,
                      display: 'inline-block',
                    },
                  },
                  '读取本地 .json',
                  h('input', {
                    type: 'file',
                    accept: '.json,application/json',
                    onChange: handleLocalJsonFile,
                    style: { display: 'none' },
                  })
                )
              ),
              h('textarea', {
                value: importSource,
                rows: 5,
                placeholder: '粘贴 DSHDECK1:... 分享码、decklist.v1 JSON 或 https://... 配方地址',
                onChange: (e) => {
                  setImportSource(e.target.value);
                  setPlan(null);
                  setApplyResult(null);
                },
                style: {
                  ...inputStyle,
                  fontFamily: 'monospace',
                  fontSize: 12,
                  marginBottom: 10,
                },
              }),
              h(
                'div',
                { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: Boolean(busyAction) || !activeProfile,
                    onClick: () => handleRunPlan(),
                    style: btnStyle(true, Boolean(busyAction) || !activeProfile),
                  },
                  busyAction === 'plan' ? '预演中...' : '预演 Plan'
                ),
                importSource &&
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => {
                        setImportSource('');
                        setPlan(null);
                        setApplyResult(null);
                      },
                      style: btnStyle(false, false),
                    },
                    '清空'
                  ),
                h(
                  'span',
                  { style: { fontSize: 11, opacity: 0.7 } },
                  '只读预演不会修改任何配置；远程链接仅允许公网 HTTPS。'
                )
              )
            ),

            // Plan Diff Preview
            plan &&
              h(
                'div',
                { style: { ...cardStyle, marginBottom: 14 } },
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                      marginBottom: 10,
                    },
                  },
                  h(
                    'div',
                    null,
                    h(
                      'strong',
                      { style: { fontSize: 14 } },
                      `预演结果：${plan.decklist?.name} (${plan.decklist?.id})`
                    ),
                    h(
                      'div',
                      { style: { fontSize: 12, opacity: 0.75, marginTop: 2 } },
                      `来源：${plan.sourceType} · 总计 ${plan.summary?.total ?? 0} · 已就绪 ${plan.summary?.alreadyInstalled ?? 0} · 待启用 ${plan.summary?.toEnable ?? 0} · 待安装 ${plan.summary?.toInstall ?? 0} · 版本差异 ${plan.summary?.versionDiff ?? 0}`
                    )
                  )
                ),

                // Conflicts
                planConflicts.length > 0 &&
                  h(
                    'div',
                    {
                      style: {
                        padding: '8px 10px',
                        borderRadius: 7,
                        marginBottom: 10,
                        background: 'rgba(239,68,68,0.1)',
                        border: '1px solid rgba(239,68,68,0.4)',
                        color: '#dc2626',
                        fontSize: 12,
                      },
                    },
                    h('div', { style: { fontWeight: 600, marginBottom: 4 } }, `⚠ 检测到 ${planConflicts.length} 项冲突`),
                    planConflicts.map((c, idx) =>
                      h('div', { key: idx }, `• [${c.kind}] ${c.message}`)
                    )
                  ),

                // to_install
                planItems.to_install.length > 0 &&
                  h(
                    'div',
                    { style: { marginBottom: 10 } },
                    h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, `待安装（${planItems.to_install.length}）`),
                    planItems.to_install.map((item) =>
                      h(
                        'label',
                        {
                          key: item.package,
                          style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '3px 0' },
                        },
                        h('input', {
                          type: 'checkbox',
                          checked: selectedPackages[item.package] !== false,
                          onChange: (e) =>
                            setSelectedPackages((prev) => ({
                              ...prev,
                              [item.package]: Boolean(e.target.checked),
                            })),
                        }),
                        h('span', { style: { fontFamily: 'monospace' } }, `${item.package}@${item.version}`),
                        item.optional &&
                          h(
                            'span',
                            { style: chipStyle('rgba(128,128,128,0.12)', 'inherit', 'rgba(128,128,128,0.3)') },
                            '可选'
                          )
                      )
                    )
                  ),

                // to_enable
                planItems.to_enable.length > 0 &&
                  h(
                    'div',
                    { style: { marginBottom: 10 } },
                    h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, `待启用（${planItems.to_enable.length}）`),
                    planItems.to_enable.map((item) =>
                      h(
                        'label',
                        {
                          key: item.package,
                          style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, padding: '3px 0' },
                        },
                        h('input', {
                          type: 'checkbox',
                          checked: selectedPackages[item.package] !== false,
                          onChange: (e) =>
                            setSelectedPackages((prev) => ({
                              ...prev,
                              [item.package]: Boolean(e.target.checked),
                            })),
                        }),
                        h('span', { style: { fontFamily: 'monospace' } }, item.package),
                        h(
                          'span',
                          { style: { opacity: 0.65 } },
                          `已装 ${item.installedVersion || '-'} · ${item.inBundles ? '仅热启用' : '需写入 bundles'}`
                        )
                      )
                    )
                  ),

                // version_diff
                planItems.version_diff.length > 0 &&
                  h(
                    'div',
                    { style: { marginBottom: 10 } },
                    h(
                      'div',
                      { style: { fontSize: 12, fontWeight: 600, marginBottom: 4, color: '#d97706' } },
                      `版本差异（${planItems.version_diff.length}，默认保留本地版本）`
                    ),
                    planItems.version_diff.map((item) =>
                      h(
                        'div',
                        {
                          key: item.package,
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: 8,
                            fontSize: 12,
                            padding: '4px 0',
                          },
                        },
                        h(
                          'span',
                          { style: { fontFamily: 'monospace' } },
                          `${item.package}: 本地 ${item.installedVersion} → 配方 ${item.requestedVersion}`
                        ),
                        h(
                          'label',
                          { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
                          h('input', {
                            type: 'checkbox',
                            checked: Boolean(forceVersionPackages[item.package]),
                            onChange: (e) =>
                              setForceVersionPackages((prev) => ({
                                ...prev,
                                [item.package]: Boolean(e.target.checked),
                              })),
                          }),
                          '强制对齐版本'
                        )
                      )
                    )
                  ),

                // already_installed
                planItems.already_installed.length > 0 &&
                  h(
                    'div',
                    { style: { marginBottom: 10 } },
                    h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4, color: '#16a34a' } }, `已安装且已启用（${planItems.already_installed.length}）`),
                    h(
                      'div',
                      { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                      planItems.already_installed.map((item) =>
                        h(
                          'span',
                          {
                            key: item.package,
                            style: chipStyle('rgba(22,163,74,0.12)', '#16a34a', 'rgba(22,163,74,0.35)'),
                          },
                          `${item.package} (${item.installedVersion})`
                        )
                      )
                    )
                  ),

                // config_to_seed & config_skipped_existing
                planItems.config_to_seed.length > 0 &&
                  h(
                    'div',
                    { style: { marginBottom: 8, fontSize: 12 } },
                    h('div', { style: { fontWeight: 600, marginBottom: 2 } }, `将写入种子配置（${planItems.config_to_seed.length}）`),
                    planItems.config_to_seed.map((item) =>
                      h(
                        'div',
                        { key: item.package, style: { opacity: 0.85 } },
                        `• ${item.package}${item.cordisId ? ` [${item.cordisId}]` : ''}: ${(item.keys || []).join(', ')}`
                      )
                    )
                  ),
                planItems.config_skipped_existing.length > 0 &&
                  h(
                    'div',
                    { style: { marginBottom: 8, fontSize: 12 } },
                    h('div', { style: { fontWeight: 600, marginBottom: 2, opacity: 0.8 } }, `保留本地配置不覆盖（${planItems.config_skipped_existing.length}）`),
                    planItems.config_skipped_existing.map((item) =>
                      h(
                        'div',
                        { key: item.package, style: { opacity: 0.72 } },
                        `• ${item.package} (${formatReason(SKIP_REASON_LABELS, item.reason)}): ${(item.keys || []).join(', ')}`
                      )
                    )
                  ),

                // skipped_unsafe
                planItems.skipped_unsafe.length > 0 &&
                  h(
                    'div',
                    { style: { marginBottom: 10, fontSize: 12, color: '#dc2626' } },
                    h('div', { style: { fontWeight: 600, marginBottom: 2 } }, `已安全拦截（${planItems.skipped_unsafe.length}）`),
                    planItems.skipped_unsafe.map((item) =>
                      h(
                        'div',
                        { key: item.package },
                        `• ${item.package} — ${formatReason(SKIP_REASON_LABELS, item.reason)}`
                      )
                    )
                  )
              ),

            // Apply Action Bar (visible on Import tab so options are clear before/after plan)
            h(
              'div',
              {
                style: {
                  ...cardStyle,
                  marginBottom: 14,
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 10,
                },
              },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 } },
                h(
                  'label',
                  { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: switchAfterApply,
                    onChange: (e) => setSwitchAfterApply(Boolean(e.target.checked)),
                  }),
                  '套用后切为当前独占卡组'
                ),
                h(
                  'label',
                  { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: manualCommandsOnly,
                    onChange: (e) => setManualCommandsOnly(Boolean(e.target.checked)),
                  }),
                  '仅输出手动安装命令（不自动调用 dsh CLI）'
                )
              ),
              h(
                'button',
                {
                  type: 'button',
                  disabled: Boolean(busyAction) || !plan || !activeProfile,
                  onClick: handleApplyDecklist,
                  style: btnStyle(true, Boolean(busyAction) || !plan || !activeProfile),
                },
                busyAction === 'apply' ? '套用中...' : '快照并安全套用'
              )
            ),

            // Apply Result / Manual Commands Box
            applyResult &&
              h(
                'div',
                { style: { ...cardStyle, marginBottom: 14 } },
                h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 6 } }, applyResult.summary),
                applyResult.snapshotId &&
                  h(
                    'div',
                    { style: { fontSize: 12, opacity: 0.78, marginBottom: 6 } },
                    `写前快照 ID：${applyResult.snapshotId}`
                  ),
                applyResult.restartRequired &&
                  h(
                    'div',
                    { style: { fontSize: 12, color: '#d97706', marginBottom: 6 } },
                    '提示：新安装或变更了 bundles，请重启 DSH 使其生效。'
                  ),
                (applyResult.failedInstalls || []).length > 0 &&
                  h(
                    'div',
                    { style: { fontSize: 12, color: '#dc2626', marginBottom: 8 } },
                    h('div', { style: { fontWeight: 600 } }, '部分插件安装失败：'),
                    applyResult.failedInstalls.map((item) =>
                      h('div', { key: item.package }, `• ${item.package}: ${item.error}`)
                    )
                  ),
                (applyResult.manualCommands || []).length > 0 &&
                  h(
                    'div',
                    {
                      style: {
                        padding: 10,
                        borderRadius: 8,
                        border: '1px dashed rgba(37,99,235,0.45)',
                        fontSize: 12,
                      },
                    },
                    h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          marginBottom: 6,
                        },
                      },
                      h('strong', { style: { color: '#2563eb' } }, '手动安装命令（复制至终端执行）'),
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: () =>
                            handleCopy(applyResult.manualCommands.join('\n'), '手动安装命令'),
                          style: { ...btnStyle(false, false), padding: '3px 9px', fontSize: 12 },
                        },
                        '复制全部'
                      )
                    ),
                    h(
                      'pre',
                      {
                        style: {
                          margin: 0,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                          fontFamily: 'monospace',
                          fontSize: 12,
                        },
                      },
                      applyResult.manualCommands.join('\n')
                    )
                  )
              ),

            // Applied Decks Ledger
            h(
              'div',
              { style: cardStyle },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                    marginBottom: 10,
                  },
                },
                h(
                  'strong',
                  { style: { fontSize: 14 } },
                  `已导入的卡组账本（${appliedDeckEntries.length}）`
                ),
                h(
                  'select',
                  {
                    value: uninstallMode,
                    onChange: (e) => {
                      setUninstallMode(e.target.value);
                      setUninstallPreview(null);
                    },
                    style: {
                      padding: '4px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--border-color, rgba(128,128,128,0.3))',
                      background: 'transparent',
                      color: 'inherit',
                      fontSize: 12,
                    },
                  },
                  h('option', { value: 'disable' }, '卸载模式：仅禁用（推荐）'),
                  h('option', { value: 'remove' }, '卸载模式：移除声明（保留 node_modules）')
                )
              ),
              appliedDeckEntries.length === 0
                ? h(
                    'div',
                    { style: { fontSize: 12, opacity: 0.72 } },
                    '暂无通过配方导入的卡组记录。'
                  )
                : h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                    appliedDeckEntries.map(([deckId, entry]) => {
                      const installedCount = (entry?.installedPackages || []).length;
                      const enabledCount = (entry?.enabledPackages || []).length;
                      const totalPkgs = (entry?.packages || []).length;
                      return h(
                        'div',
                        {
                          key: deckId,
                          style: {
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: 8,
                            padding: '8px 10px',
                            borderRadius: 7,
                            background: 'rgba(128,128,128,0.06)',
                            fontSize: 12,
                          },
                        },
                        h(
                          'div',
                          null,
                          h('div', { style: { fontWeight: 600 } }, deckId),
                          h(
                            'div',
                            { style: { opacity: 0.75, marginTop: 2 } },
                            `插件 ${totalPkgs} · 新装 ${installedCount} · 启用 ${enabledCount} · 种子配置 ${(entry?.seededConfigIds || []).length} · ${formatTime(entry?.appliedAt)}`
                          )
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: Boolean(busyAction),
                            onClick: () => handlePreviewUninstall(deckId, uninstallMode),
                            style: {
                              ...btnStyle(false, Boolean(busyAction)),
                              padding: '4px 10px',
                              fontSize: 12,
                              borderColor: 'rgba(220,38,38,0.45)',
                              color: '#dc2626',
                            },
                          },
                          busyAction === `uninstall-preview:${deckId}` ? '预演中...' : '整组卸载'
                        )
                      );
                    })
                  ),
              uninstallPreview &&
                h(
                  'div',
                  {
                    style: {
                      marginTop: 10,
                      padding: 10,
                      borderRadius: 8,
                      border: '1px solid rgba(220,38,38,0.45)',
                      background: 'rgba(220,38,38,0.08)',
                      fontSize: 12,
                    },
                  },
                  h(
                    'div',
                    { style: { fontWeight: 600, color: '#dc2626', marginBottom: 4 } },
                    `卸载预演：${uninstallPreview.deckId}（${uninstallPreview.mode}）`
                  ),
                  h('div', { style: { marginBottom: 6 } }, uninstallPreview.summary),
                  (uninstallPreview.protectedRetained || []).length > 0 &&
                    h(
                      'div',
                      { style: { opacity: 0.85, marginBottom: 4 } },
                      `将保留（受其他卡组/锁定/核心引用）：${uninstallPreview.protectedRetained.join(', ')}`
                    ),
                  uninstallPreview.manualDiskHint &&
                    h(
                      'div',
                      { style: { opacity: 0.85, marginBottom: 6 } },
                      uninstallPreview.manualDiskHint
                    ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8 } },
                    h(
                      'button',
                      {
                        type: 'button',
                        disabled: Boolean(busyAction),
                        onClick: handleConfirmUninstall,
                        style: {
                          ...btnStyle(false, Boolean(busyAction), true),
                          padding: '4px 10px',
                          fontSize: 12,
                        },
                      },
                      '确认执行卸载（自动快照）'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => setUninstallPreview(null),
                        style: { ...btnStyle(false, false), padding: '4px 10px', fontSize: 12 },
                      },
                      '取消'
                    )
                  )
                )
            )
          ),

        // TAB 3: 快照回滚
        activeTab === 'snapshots' &&
          h(
            React.Fragment,
            null,
            h(
              'div',
              { style: { ...cardStyle, marginBottom: 14 } },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 10,
                  },
                },
                h('strong', { style: { fontSize: 14 } }, '写前快照时间线'),
                h(
                  'span',
                  { style: { fontSize: 12, opacity: 0.72 } },
                  '每次热切、套用或卸载前自动备份 package.json / cordis.patch.yml / state.json'
                )
              ),
              snapshots.length === 0
                ? h(
                    'div',
                    { style: { fontSize: 13, opacity: 0.75, padding: '12px 0' } },
                    '暂无快照记录。执行卡组热切、套用配方或整组卸载后会自动生成快照。'
                  )
                : h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                    snapshots.map((s) => {
                      const backedUp = s.files
                        ? Object.entries(s.files)
                            .filter(([, exists]) => Boolean(exists))
                            .map(([file]) => file)
                        : [];
                      return h(
                        'div',
                        {
                          key: s.id,
                          style: {
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: 10,
                            padding: '10px 12px',
                            borderRadius: 8,
                            background: 'rgba(128,128,128,0.06)',
                            fontSize: 12,
                          },
                        },
                        h(
                          'div',
                          null,
                          h(
                            'div',
                            { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                            h(
                              'span',
                              {
                                style: chipStyle(
                                  'rgba(37,99,235,0.12)',
                                  '#2563eb',
                                  'rgba(37,99,235,0.35)'
                                ),
                              },
                              s.action
                            ),
                            h('strong', null, s.summary || s.action)
                          ),
                          h(
                            'div',
                            { style: { opacity: 0.72, marginTop: 4 } },
                            `ID: ${s.id} · 时间: ${formatTime(s.createdAt)} · 已备份: ${backedUp.join(', ') || '无'}`
                          )
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            disabled: Boolean(busyAction),
                            onClick: () => handleRollback(s.id),
                            style: btnStyle(false, Boolean(busyAction)),
                          },
                          busyAction === `rollback:${s.id}` ? '回滚中...' : '一键回滚'
                        )
                      );
                    })
                  )
            ),
            // Emergency Offline CLI footer
            h(
              'div',
              {
                style: {
                  ...cardStyle,
                  padding: '10px 14px',
                  borderStyle: 'dashed',
                  borderColor: 'rgba(37,99,235,0.45)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 8,
                  fontSize: 12,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 } },
                h('strong', { style: { color: '#2563eb' } }, '🚑 离线急救 CLI：'),
                h('span', { style: { opacity: 0.78 } }, 'WebUI 不可用时，在终端查看快照并回滚：'),
                h(
                  'code',
                  {
                    style: {
                      padding: '2px 6px',
                      borderRadius: 4,
                      background: 'rgba(128,128,128,0.12)',
                      fontFamily: 'monospace',
                    },
                  },
                  emergencyCmd
                )
              ),
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => handleCopy(emergencyCmd, '离线快照命令'),
                  style: {
                    ...btnStyle(false, false),
                    padding: '3px 9px',
                    fontSize: 12,
                    borderColor: '#2563eb',
                    color: '#2563eb',
                  },
                },
                '复制命令'
              )
            )
          )
      );
    }

    return {
      name: 'dsh-decklist-client',
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-decklist',
              order: 56,
              label: () => '卡组配装',
              inject: () => ({}),
            },
            DecklistSettingsPage
          )
        );
      },
    };
  },
});
