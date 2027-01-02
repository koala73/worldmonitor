import { combineAbortSignals, createTimeoutSignal } from '@/services/timeout-signal';
/**
 * Standalone channel management window (LIVE panel: add/remove/reorder channels).
 * Loaded when the app is opened with ?live-channels=1 (e.g. from "Manage channels" button).
 */
import type { LiveChannel } from '@/services/live-channels';
import {
  loadChannelsFromStorage,
  saveChannelsToStorage,
  BUILTIN_IDS,
  customChannelEntry,
  getDefaultLiveChannels,
  getFilteredOptionalChannels,
  getFilteredChannelRegions,
} from '@/services/live-channels';
import { STORAGE_KEYS } from '@/config/variants/base';
import { t } from '@/services/i18n';
import { parseSourceEntry, type Candidate, type EntryProblem } from '@/services/live-video/model';
import { escapeHtml } from '@/utils/sanitize';
import { toApiUrl } from '@/services/runtime';
import { resolveUserCountryCode } from '@/utils/user-location';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { showToast } from '@/utils/toast';
import { closestEventTarget, getEventElement } from '@/utils/event-element';


/**
 * The custom channel a pasted entry describes. Video and channel ids are stable, so the same paste
 * cannot be added twice; an edited HLS channel keeps its id.
 */
function customChannelFor(candidate: Candidate, name: string, current?: LiveChannel): LiveChannel {
  if (candidate.kind === 'channel') return { id: `custom-uc-${candidate.channelId}`, name, channelId: candidate.channelId };
  if (candidate.kind === 'video') return { id: `custom-vid-${candidate.videoId}`, name, videoId: candidate.videoId };
  const id = current?.id.startsWith('custom-hls-') ? current.id : `custom-hls-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  return { id, name, hlsUrl: candidate.url };
}

/** What to paste instead of a source that cannot play: an https stream for an http one, else a channel or video URL. */
function sourceProblemHint(problem: EntryProblem): string {
  return problem === 'not-https'
    ? t('components.liveNews.httpsStreamHint') ?? 'Browsers block insecure (http) streams. Paste a secure (https) stream URL'
    : t('components.liveNews.channelUrlHint') ?? 'Paste a channel URL (youtube.com/channel/UC…) or a live video URL';
}

// Persist active region tab across re-renders
let activeRegionTab = 'na';

function channelInitials(name: string): string {
  return name.split(/[\s-]+/).map((w) => w[0] ?? '').join('').slice(0, 2).toUpperCase();
}

const CHANNEL_NAME_MAX_LENGTH = 100;
const SOURCE_URL_MAX_LENGTH = 2048;

export async function initLiveChannelsWindow(containerEl?: HTMLElement, signal?: AbortSignal): Promise<void> {
  const appEl = containerEl ?? document.getElementById('app');
  if (!appEl || signal?.aborted) return;

  const userCountry = await resolveUserCountryCode();
  if (signal?.aborted || (containerEl && !containerEl.isConnected)) return;
  const filteredChannels = getFilteredOptionalChannels(userCountry);
  const filteredRegions = getFilteredChannelRegions(userCountry);
  const optionalChannelMap = new Map<string, LiveChannel>();
  for (const c of filteredChannels) optionalChannelMap.set(c.id, c);

  let channels: LiveChannel[] = [];

  if (document.getElementById('liveChannelsList')) {
    // Already initialized, just update the list
    channels = loadChannelsFromStorage();
    const listEl = document.getElementById('liveChannelsList') as HTMLElement;
    renderList(listEl);
    return;
  }

  if (!containerEl) {
    document.title = `${t('components.liveNews.manage') ?? 'Channel management'} - World Monitor`;
  }

  channels = loadChannelsFromStorage();
  let suppressRowClick = false;
  let searchQuery = '';
  let hasUnsavedChanges = false;

  function saveChannels(): void {
    const saved = saveChannelsToStorage(channels);
    hasUnsavedChanges = !saved;
    if (!saved) showToast(t('dashboardTabs.newTabPanelsNotSaved'));
  }

  /** Reads current row order from DOM and persists to storage. */
  function applyOrderFromDom(listEl: HTMLElement): void {
    const rows = listEl.querySelectorAll<HTMLElement>('.live-news-manage-row');
    const ids = Array.from(rows).map((el) => el.dataset.channelId).filter((id): id is string => !!id);
    const map = new Map(channels.map((c) => [c.id, c]));
    // A channel another window added mid-drag has no row here yet.
    const unlisted = channels.filter((c) => !ids.includes(c.id));
    channels = [...ids.map((id) => map.get(id)).filter((c): c is LiveChannel => !!c), ...unlisted];
    saveChannels();
  }

  function setupListDnD(listEl: HTMLElement): void {
    let dragging: HTMLElement | null = null;
    let dragStarted = false;
    let startY = 0;
    const THRESHOLD = 6;

    listEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const target = getEventElement(e.target);
      if (!target) return;
      if (target.closest('input, button, textarea, select')) return;
      const row = target.closest('.live-news-manage-row') as HTMLElement | null;
      if (!row || row.classList.contains('live-news-manage-row-editing')) return;
      dragging = row;
      dragStarted = false;
      startY = e.clientY;
      e.preventDefault();
    });

    const listenerOpts = signal ? { signal } : undefined;
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      if (!dragStarted) {
        if (Math.abs(e.clientY - startY) < THRESHOLD) return;
        dragStarted = true;
        dragging.classList.add('live-news-manage-row-dragging');
      }
      const target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.live-news-manage-row') as HTMLElement | null;
      if (!target || target === dragging) return;
      const all = Array.from(listEl.querySelectorAll('.live-news-manage-row'));
      const idx = all.indexOf(dragging);
      const targetIdx = all.indexOf(target);
      if (idx === -1 || targetIdx === -1) return;
      if (idx < targetIdx) {
        target.parentElement?.insertBefore(dragging, target.nextSibling);
      } else {
        target.parentElement?.insertBefore(dragging, target);
      }
    }, listenerOpts);

    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      if (dragStarted && !signal?.aborted && listEl.isConnected) {
        dragging.classList.remove('live-news-manage-row-dragging');
        applyOrderFromDom(listEl);
        suppressRowClick = true;
        setTimeout(() => {
          suppressRowClick = false;
        }, 0);
      }
      dragging = null;
      dragStarted = false;
    }, listenerOpts);

    signal?.addEventListener('abort', () => {
      dragging = null;
      dragStarted = false;
    }, { once: true });
  }

  function renderList(listEl: HTMLElement): void {
    setTrustedHtml(listEl, trustedHtml('', "legacy direct innerHTML migration"));
    for (const ch of channels) {
      const isCustom = !BUILTIN_IDS.has(ch.id);
      const row = document.createElement('div');
      row.className = 'live-news-manage-row';
      row.dataset.channelId = ch.id;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'live-news-manage-row-name';
      nameSpan.textContent = ch.name ?? '';
      row.appendChild(nameSpan);

      const removeX = document.createElement('span');
      removeX.className = 'live-news-manage-row-remove-x';
      removeX.textContent = '✕';
      removeX.addEventListener('click', (e) => {
        e.stopPropagation();
        channels = channels.filter((c) => c.id !== ch.id);
        saveChannels();
        renderList(listEl);
      });
      row.appendChild(removeX);

      if (isCustom) {
        row.addEventListener('click', (e) => {
          if (suppressRowClick || row.classList.contains('live-news-manage-row-dragging')) return;
          if (closestEventTarget(e.target, 'input, button, textarea, select, .live-news-manage-row-remove-x')) return;
          e.preventDefault();
          showEditForm(row, ch, listEl);
        });
      }

      listEl.appendChild(row);
    }
    updateRestoreButton();
  }

  /** Returns default (built-in) channels that are not in the current list. */
  function getMissingDefaultChannels(): LiveChannel[] {
    const currentIds = new Set(channels.map((c) => c.id));
    return getDefaultLiveChannels().filter((c) => !currentIds.has(c.id));
  }

  function updateRestoreButton(): void {
    const btn = document.getElementById('liveChannelsRestoreBtn');
    if (!btn) return;
    const missing = getMissingDefaultChannels();
    (btn as HTMLButtonElement).style.display = missing.length > 0 ? '' : 'none';
  }

  /**
   * Applies edit form state to channels and returns the new array, the parse problem when the edited
   * source is not a channel, video or https stream URL, or null if nothing to save.
   * Used by the Save button in the edit form.
   */
  function applyEditFormToChannels(
    currentCh: LiveChannel,
    formRow: HTMLElement,
    isCustom: boolean,
    displayName: string,
  ): LiveChannel[] | EntryProblem | null {
    const idx = channels.findIndex((c) => c.id === currentCh.id);
    if (idx === -1) return null;

    const next = channels.slice();
    if (isCustom) {
      const sourceRaw = (formRow.querySelector('.live-news-manage-edit-handle') as HTMLInputElement | null)?.value?.trim();
      if (sourceRaw && sourceRaw !== customChannelEntry(currentCh)) {
        const parsed = parseSourceEntry(sourceRaw);
        if (!parsed.ok) return parsed.problem;
        const replacement = customChannelFor(parsed.candidate, displayName, currentCh);
        if (channels.some((c) => c.id === replacement.id && c.id !== currentCh.id)) return null;
        next[idx] = replacement;
        return next;
      }
    }
    next[idx] = { ...currentCh, name: displayName };
    return next;
  }

  function showEditForm(row: HTMLElement, ch: LiveChannel, listEl: HTMLElement): void {
    const isCustom = !BUILTIN_IDS.has(ch.id);
    setTrustedHtml(row, trustedHtml('', "legacy direct innerHTML migration"));
    row.className = 'live-news-manage-row live-news-manage-row-editing';

    const sourceInput = isCustom ? document.createElement('input') : null;
    const editHint = document.createElement('div');
    editHint.className = 'live-news-manage-hint';
    editHint.hidden = true;
    if (sourceInput) {
      sourceInput.type = 'text';
      sourceInput.maxLength = SOURCE_URL_MAX_LENGTH;
      sourceInput.className = 'live-news-manage-edit-handle';
      sourceInput.value = customChannelEntry(ch) ?? '';
      sourceInput.placeholder = t('components.liveNews.channelOrVideoUrl') ?? 'YouTube channel or video URL';
      sourceInput.addEventListener('input', () => {
        sourceInput.classList.remove('invalid');
        editHint.hidden = true;
      });
      row.appendChild(sourceInput);
      row.appendChild(editHint);
    }

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'live-news-manage-edit-name';
    nameInput.maxLength = CHANNEL_NAME_MAX_LENGTH;
    nameInput.value = ch.name ?? '';
    nameInput.placeholder = t('components.liveNews.displayName') ?? 'Display name';
    row.appendChild(nameInput);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'live-news-manage-remove live-news-manage-remove-in-form';
    removeBtn.textContent = t('components.liveNews.remove') ?? 'Remove';
    removeBtn.addEventListener('click', () => {
      channels = channels.filter((c) => c.id !== ch.id);
      saveChannels();
      renderList(listEl);
    });
    row.appendChild(removeBtn);

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'live-news-manage-save';
    saveBtn.textContent = t('components.liveNews.save') ?? 'Save';
    saveBtn.addEventListener('click', () => {
      const displayName = nameInput.value.trim() || ch.name || ch.handle || '';
      const next = applyEditFormToChannels(ch, row, isCustom, displayName);
      if (typeof next === 'string') {
        // Keep the edit open and say why, the same guidance the add form gives.
        sourceInput?.classList.add('invalid');
        editHint.textContent = sourceProblemHint(next);
        editHint.hidden = false;
        return;
      }
      if (next) {
        channels = next;
        saveChannels();
      }
      renderList(listEl);
    });
    row.appendChild(saveBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'live-news-manage-cancel';
    cancelBtn.textContent = t('components.liveNews.cancel') ?? 'Cancel';
    cancelBtn.addEventListener('click', () => {
      renderList(listEl);
    });
    row.appendChild(cancelBtn);
  }

  // ── Available Channels: Tab-based region cards ──

  function renderAvailableChannels(listEl: HTMLElement): void {
    const tabBar = document.getElementById('liveChannelsTabBar');
    const tabContents = document.getElementById('liveChannelsTabContents');
    if (!tabBar || !tabContents) return;

    const currentIds = new Set(channels.map((c) => c.id));
    const term = searchQuery.toLowerCase().trim();

    // Auto-switch to the first tab with matches when searching
    if (term) {
      const activeHasMatch = filteredRegions.some(r => {
        if (r.key !== activeRegionTab) return false;
        return r.channelIds.some(id => {
          const ch = optionalChannelMap.get(id);
          return ch && (ch.name.toLowerCase().includes(term) || ch.handle?.toLowerCase().includes(term));
        });
      });
      if (!activeHasMatch) {
        const firstMatch = filteredRegions.find(r =>
          r.channelIds.some(id => {
            const ch = optionalChannelMap.get(id);
            return ch && (ch.name.toLowerCase().includes(term) || ch.handle?.toLowerCase().includes(term));
          }),
        );
        if (firstMatch) activeRegionTab = firstMatch.key;
      }
    }

    // Render tab buttons
    setTrustedHtml(tabBar, trustedHtml('', "legacy direct innerHTML migration"));
    for (const region of filteredRegions) {
      const regionChannels = region.channelIds
        .map(id => optionalChannelMap.get(id))
        .filter((ch): ch is LiveChannel => !!ch);

      const matchingChannels = term
        ? regionChannels.filter(ch => ch.name.toLowerCase().includes(term) || ch.handle?.toLowerCase().includes(term))
        : regionChannels;

      const addedCount = matchingChannels.filter(ch => currentIds.has(ch.id)).length;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'panel-tab' + (region.key === activeRegionTab ? ' active' : '');
      const label = t(region.labelKey) ?? region.key.toUpperCase();
      btn.textContent = term
        ? `${label} (${matchingChannels.length})`
        : addedCount > 0 ? `${label} (${addedCount})` : label;
      btn.addEventListener('click', () => {
        activeRegionTab = region.key;
        renderAvailableChannels(listEl);
      });
      tabBar.appendChild(btn);
    }

    // Render tab content panels
    setTrustedHtml(tabContents, trustedHtml('', "legacy direct innerHTML migration"));
    for (const region of filteredRegions) {
      const panel = document.createElement('div');
      panel.className = 'live-news-manage-tab-content' + (region.key === activeRegionTab ? ' active' : '');

      const grid = document.createElement('div');
      grid.className = 'live-news-manage-card-grid';

      let matchCount = 0;
      for (const chId of region.channelIds) {
        const ch = optionalChannelMap.get(chId);
        if (!ch) continue;
        if (term && !ch.name.toLowerCase().includes(term) && !ch.handle?.toLowerCase().includes(term)) continue;
        const isAdded = currentIds.has(chId);
        grid.appendChild(createCard(ch, isAdded, listEl));
        matchCount++;
      }

      if (matchCount === 0 && term) {
        const empty = document.createElement('div');
        empty.className = 'live-news-manage-empty';
        empty.textContent = (t('components.liveNews.noResults') ?? 'No channels found matching "{{term}}"').replace('{{term}}', term);
        panel.appendChild(empty);
      } else {
        panel.appendChild(grid);
      }
      tabContents.appendChild(panel);
    }
  }

  function createCard(ch: LiveChannel, isAdded: boolean, listEl: HTMLElement): HTMLElement {
    const card = document.createElement('div');
    card.className = 'live-news-manage-card' + (isAdded ? ' added' : '');

    const icon = document.createElement('div');
    icon.className = 'live-news-manage-card-icon';
    icon.textContent = channelInitials(ch.name);

    const info = document.createElement('div');
    info.className = 'live-news-manage-card-info';
    const nameEl = document.createElement('span');
    nameEl.className = 'live-news-manage-card-name';
    nameEl.textContent = ch.name;
    const handleEl = document.createElement('span');
    handleEl.className = 'live-news-manage-card-handle';
    handleEl.textContent = ch.handle ?? '';
    info.appendChild(nameEl);
    info.appendChild(handleEl);

    const action = document.createElement('span');
    action.className = 'live-news-manage-card-action';
    action.textContent = isAdded ? '✓' : '+';

    card.appendChild(icon);
    card.appendChild(info);
    card.appendChild(action);

    card.addEventListener('mouseenter', () => {
      if (card.classList.contains('added')) action.textContent = '✕';
    });
    card.addEventListener('mouseleave', () => {
      if (card.classList.contains('added')) action.textContent = '✓';
    });

    card.addEventListener('click', () => {
      if (isAdded) {
        channels = channels.filter((c) => c.id !== ch.id);
      } else {
        if (channels.some((c) => c.id === ch.id)) return;
        channels.push({ ...ch });
      }
      saveChannels();
      renderList(listEl);
      renderAvailableChannels(listEl);
    });
    return card;
  }

  // ── Render shell ──

  setTrustedHtml(appEl, trustedHtml(`
    <div class="live-channels-window-shell">
      <div class="live-channels-window-header">
        <span class="live-channels-window-title">${escapeHtml(t('components.liveNews.manage') ?? 'Channel management')}</span>
      </div>
      <div class="live-channels-window-content">
        <div class="live-channels-window-toolbar">
          <button type="button" class="live-news-manage-restore-defaults" id="liveChannelsRestoreBtn" style="display: none;">${escapeHtml(t('components.liveNews.restoreDefaults') ?? 'Restore default channels')}</button>
        </div>
        <div class="live-news-manage-list" id="liveChannelsList"></div>
        <div class="live-news-manage-available-section">
          <div class="live-news-manage-available-header">
            <span class="live-news-manage-add-title">${escapeHtml(t('components.liveNews.availableChannels') ?? 'Available channels')}</span>
            <div class="live-news-manage-search-wrap">
              <span class="live-news-manage-search-icon">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              </span>
              <input type="text" id="liveChannelsSearch" class="live-news-manage-search-input" placeholder="${escapeHtml(t('header.search') ?? 'Search')}..." aria-label="${escapeHtml(t('header.search') ?? 'Search')}" autocomplete="off" />
            </div>
          </div>
          <div class="panel-tabs" id="liveChannelsTabBar"></div>
          <div class="live-news-manage-tab-contents" id="liveChannelsTabContents"></div>
        </div>
        <div class="live-news-manage-add-section">
          <span class="live-news-manage-add-title">${escapeHtml(t('components.liveNews.customChannel') ?? 'Custom channel')}</span>
          <div class="live-news-manage-add">
            <div class="live-news-manage-add-field">
              <label class="live-news-manage-add-label" for="liveChannelsHandle">${escapeHtml(t('components.liveNews.channelOrVideoUrl') ?? 'YouTube channel or video URL')}</label>
              <input type="text" class="live-news-manage-handle" id="liveChannelsHandle" maxlength="${SOURCE_URL_MAX_LENGTH}" placeholder="youtube.com/channel/UC… or youtube.com/watch?v=…" aria-describedby="liveChannelsHandleHint" />
              <div class="live-news-manage-hint" id="liveChannelsHandleHint" hidden></div>
            </div>
            <div class="live-news-manage-add-field">
              <label class="live-news-manage-add-label" for="liveChannelsHlsUrl">${escapeHtml(t('components.liveNews.hlsUrl') ?? 'HLS Stream URL (optional)')}</label>
              <input type="text" class="live-news-manage-handle" id="liveChannelsHlsUrl" maxlength="${SOURCE_URL_MAX_LENGTH}" placeholder="https://example.com/stream.m3u8" />
            </div>
            <div class="live-news-manage-add-field">
              <label class="live-news-manage-add-label" for="liveChannelsName">${escapeHtml(t('components.liveNews.displayName') ?? 'Display name (optional)')}</label>
              <input type="text" class="live-news-manage-name" id="liveChannelsName" maxlength="${CHANNEL_NAME_MAX_LENGTH}" placeholder="" />
            </div>
            <button type="button" class="live-news-manage-add-btn" id="liveChannelsAddBtn">${escapeHtml(t('components.liveNews.addChannel') ?? 'Add channel')}</button>
          </div>
        </div>
      </div>
    </div>
  `, "legacy direct innerHTML migration"));

  const listEl = document.getElementById('liveChannelsList');
  if (!listEl) return;
  setupListDnD(listEl);
  renderList(listEl);
  renderAvailableChannels(listEl);

  // Every change here saves the whole list, so take what another window saved first.
  const onStorage = (e: StorageEvent): void => {
    if (!listEl.isConnected) {
      window.removeEventListener('storage', onStorage);
      return;
    }
    if (e.key !== STORAGE_KEYS.liveChannels || !e.newValue) return;
    if (hasUnsavedChanges) return;
    channels = loadChannelsFromStorage();
    if (listEl.querySelector('.live-news-manage-row-editing, .live-news-manage-row-dragging')) return;
    renderList(listEl);
    renderAvailableChannels(listEl);
  };
  window.addEventListener('storage', onStorage, signal ? { signal } : undefined);

  const sourceHint = document.getElementById('liveChannelsHandleHint');
  const hideSourceHint = () => {
    if (sourceHint) sourceHint.hidden = true;
  };
  const showSourceHint = (problem: EntryProblem) => {
    if (!sourceHint) return;
    sourceHint.textContent = sourceProblemHint(problem);
    sourceHint.hidden = false;
  };

  // Clear validation state on input
  document.getElementById('liveChannelsHandle')?.addEventListener('input', (e) => {
    (e.target as HTMLInputElement).classList.remove('invalid');
    hideSourceHint();
  });
  document.getElementById('liveChannelsHlsUrl')?.addEventListener('input', (e) => {
    (e.target as HTMLInputElement).classList.remove('invalid');
    hideSourceHint();
  });

  document.getElementById('liveChannelsRestoreBtn')?.addEventListener('click', () => {
    const missing = getMissingDefaultChannels();
    if (missing.length === 0) return;
    channels = [...channels, ...missing];
    saveChannels();
    renderList(listEl);
  });

  const addBtn = document.getElementById('liveChannelsAddBtn') as HTMLButtonElement | null;
  addBtn?.addEventListener('click', async () => {
    const handleInput = document.getElementById('liveChannelsHandle') as HTMLInputElement | null;
    const hlsInput = document.getElementById('liveChannelsHlsUrl') as HTMLInputElement | null;
    const nameInput = document.getElementById('liveChannelsName') as HTMLInputElement | null;
    const raw = handleInput?.value?.trim();
    const hlsUrl = hlsInput?.value?.trim();
    if (!raw && !hlsUrl) return;
    if (handleInput) handleInput.classList.remove('invalid');
    if (hlsInput) hlsInput.classList.remove('invalid');
    hideSourceHint();
    const chosenName = nameInput?.value?.trim() || '';

    const addChannel = (channel: LiveChannel) => {
      if (channels.some((c) => c.id === channel.id)) return;
      channels.push(channel);
      saveChannels();
      renderList(listEl);
      if (handleInput) handleInput.value = '';
      if (hlsInput) hlsInput.value = '';
      if (nameInput) nameInput.value = '';
    };

    if (hlsUrl) {
      const parsed = parseSourceEntry(hlsUrl);
      if (!parsed.ok || parsed.candidate.kind !== 'hls') {
        if (hlsInput) {
          hlsInput.classList.add('invalid');
          hlsInput.setAttribute('title', t('components.liveNews.invalidHlsUrl') ?? 'Enter a valid HLS stream URL (.m3u8)');
        }
        if (!parsed.ok && parsed.problem === 'not-https') showSourceHint(parsed.problem);
        return;
      }
      addChannel(customChannelFor(parsed.candidate, chosenName || 'HLS Stream'));
      return;
    }

    if (!raw) return;
    // A handle or bare name has no keyless way to its live video, so ask for a channel or video URL instead.
    const parsed = parseSourceEntry(raw);
    if (!parsed.ok) {
      handleInput?.classList.add('invalid');
      showSourceHint(parsed.problem);
      return;
    }

    const { candidate } = parsed;
    if (candidate.kind !== 'video') {
      addChannel(customChannelFor(candidate, chosenName || (candidate.kind === 'hls' ? 'HLS Stream' : t('components.liveNews.youtubeChannel') ?? 'YouTube channel')));
      return;
    }
    if (channels.some((c) => c.id === `custom-vid-${candidate.videoId}`)) return;

    let resolvedName = chosenName;
    if (!resolvedName) {
      if (addBtn) {
        addBtn.disabled = true;
        addBtn.textContent = t('components.liveNews.verifying') ?? 'Verifying…';
      }
      // Name the video through our oEmbed proxy (YouTube oEmbed has no CORS)
      try {
        const timeoutSignal = createTimeoutSignal(15_000);
        const fetchSignal = combineAbortSignals(signal ? [timeoutSignal, signal] : [timeoutSignal]);
        const res = await fetch(toApiUrl(`/api/youtube/live?videoId=${encodeURIComponent(candidate.videoId)}`), { signal: fetchSignal });
        if (res.ok) {
          const data = await res.json();
          resolvedName = data.channelName || data.title || '';
        }
      } catch { /* use fallback */ }
      if (addBtn) {
        addBtn.disabled = false;
        addBtn.textContent = t('components.liveNews.addChannel') ?? 'Add channel';
      }
      if (signal?.aborted || !listEl.isConnected) return;
    }
    addChannel(customChannelFor(candidate, resolvedName || `Video ${candidate.videoId}`));
  });

  let searchDebounce: ReturnType<typeof setTimeout> | null = null;
  signal?.addEventListener('abort', () => {
    if (searchDebounce) {
      clearTimeout(searchDebounce);
      searchDebounce = null;
    }
  }, { once: true });
  const searchInput = document.getElementById('liveChannelsSearch') as HTMLInputElement | null;
  searchInput?.addEventListener('input', (e) => {
    searchQuery = (e.target as HTMLInputElement).value;
    if (searchDebounce) clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      if (signal?.aborted || !listEl.isConnected) return;
      renderAvailableChannels(listEl);
    }, 150);
  });
}
