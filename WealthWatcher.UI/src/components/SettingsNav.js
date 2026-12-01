/**
 * Settings page chrome: the section list (with a short status beside each
 * section), the active-section highlight and the "Find a setting" filter.
 * Sections are the existing collapsible panes; navigation uses the router's
 * `#settings?panel=<pane-id>` deep links so expanding and scrolling stay in
 * one place.
 */

const STATUS_REFRESH_DELAY_MS = 120;

/** Normalises text for a forgiving, case-insensitive substring match. */
export function normalizeSearchText(value) {
    return String(value ?? '')
        .toLowerCase()
        .replace(/[£$€,]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Returns which sections match a query. An empty query matches everything.
 * @param {{id: string, text: string}[]} sections
 * @param {string} query
 * @returns {Set<string>}
 */
export function matchSettingsSections(sections, query) {
    const needle = normalizeSearchText(query);
    const matches = new Set();
    for (const section of sections) {
        if (!needle || normalizeSearchText(section.text).includes(needle)) matches.add(section.id);
    }
    return matches;
}

/** Short status shown beside a section in the list. */
export function describeSectionStatus(sectionId, facts = {}) {
    switch (sectionId) {
    case 'general-settings':
        return facts.privacy ? 'Privacy on' : '';
    case 'asset-catalog': {
        const count = Number(facts.assetCount);
        if (!Number.isFinite(count)) return '';
        const attention = Number(facts.attentionCount) || 0;
        if (attention > 0) return `${attention} to fix`;
        return `${count} ${count === 1 ? 'asset' : 'assets'}`;
    }
    case 'integrations': {
        const count = Number(facts.connectionCount) || 0;
        return count > 0 ? `${count} connected` : 'None';
    }
    case 'fire-settings':
    case 'milestones':
        if (facts.enabled === undefined) return '';
        return facts.enabled ? 'On' : 'Off';
    case 'about':
        return facts.version || '';
    default:
        return '';
    }
}

function isChecked(id) {
    return document.getElementById(id)?.checked === true;
}

function readFacts(sectionId) {
    switch (sectionId) {
    case 'general-settings':
        return { privacy: document.body?.classList?.contains('obfuscated') === true };
    case 'asset-catalog': {
        const board = document.getElementById('catalog-board');
        if (!board || !board.children.length) return {};
        const rows = board.querySelectorAll('.catalog-list-row, .catalog-asset');
        const attention = board.querySelectorAll('.catalog-list-row-attention').length;
        return { assetCount: rows.length, attentionCount: attention };
    }
    case 'integrations':
        return { connectionCount: document.querySelectorAll('#integration-connections .integration-connection').length };
    case 'fire-settings':
        return document.getElementById('fire-setting-enabled') ? { enabled: isChecked('fire-setting-enabled') } : {};
    case 'milestones':
        return document.getElementById('milestones-setting-enabled') ? { enabled: isChecked('milestones-setting-enabled') } : {};
    case 'about': {
        const version = document.getElementById('app-bar-version-number')?.textContent?.trim() || '';
        return { version: /\d/.test(version) ? version : '' };
    }
    default:
        return {};
    }
}

function isSectionAvailable(section) {
    if (!section) return false;
    if (section.hidden) return false;
    const style = globalThis.getComputedStyle?.(section);
    return !style || style.display !== 'none';
}

let statusTimer = null;

/** Refreshes the status text and availability of every section link. */
export function refreshSettingsNav() {
    const nav = document.getElementById('settings-nav');
    if (!nav) return;
    nav.querySelectorAll('[data-settings-nav]').forEach(link => {
        const sectionId = link.dataset.settingsNav;
        const section = document.querySelector(`[data-settings-section="${sectionId}"]`);
        link.hidden = !isSectionAvailable(section);
        const status = link.querySelector('[data-settings-status]');
        if (!status) return;
        const facts = readFacts(sectionId);
        const text = describeSectionStatus(sectionId, facts);
        if (status.textContent !== text) status.textContent = text;
        status.classList.toggle('is-on', facts.enabled === true || facts.privacy === true);
        status.classList.toggle('is-attention', Number(facts.attentionCount) > 0);
    });

    const aboutVersion = document.getElementById('settings-about-version');
    if (aboutVersion) {
        const { version } = readFacts('about');
        const text = version || 'version unavailable';
        if (aboutVersion.textContent !== text) aboutVersion.textContent = text;
    }
}

function scheduleRefresh() {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(refreshSettingsNav, STATUS_REFRESH_DELAY_MS);
}

function setActiveLink(sectionId) {
    document.querySelectorAll('#settings-nav [data-settings-nav]').forEach(link => {
        if (link.dataset.settingsNav === sectionId) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
    });
}

function applySearch(query) {
    const sections = Array.from(document.querySelectorAll('#settings-sections [data-settings-section]'));
    const matches = matchSettingsSections(
        sections.map(section => ({ id: section.dataset.settingsSection, text: section.textContent })),
        query
    );
    const filtering = normalizeSearchText(query) !== '';
    let visible = 0;
    sections.forEach(section => {
        const match = matches.has(section.dataset.settingsSection);
        section.classList.toggle('is-filtered-out', filtering && !match);
        // Reveal matches inside collapsed panes without changing the saved state.
        section.classList.toggle('is-search-match', filtering && match);
        if (match && isSectionAvailable(section)) visible += 1;
    });
    const empty = document.getElementById('settings-search-empty');
    if (empty) {
        empty.hidden = !filtering || visible > 0;
        empty.textContent = filtering && visible === 0 ? `No settings match "${String(query).trim()}".` : '';
    }
}

/** Binds the settings chrome once. Safe to call repeatedly. */
export function setupSettingsNav() {
    const view = document.getElementById('settings-view');
    const nav = document.getElementById('settings-nav');
    if (!view || !nav || view.dataset.settingsNavInit === 'true') return;
    view.dataset.settingsNavInit = 'true';

    const search = document.getElementById('settings-search');
    search?.addEventListener('input', event => applySearch(event.target.value));
    search?.addEventListener('search', event => applySearch(event.target.value));

    nav.addEventListener('click', event => {
        const link = event.target.closest?.('[data-settings-nav]');
        if (link) setActiveLink(link.dataset.settingsNav);
    });

    if (typeof globalThis.IntersectionObserver === 'function') {
        const sectionObserver = new IntersectionObserver(entries => {
            const visible = entries
                .filter(entry => entry.isIntersecting)
                .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
            if (visible[0]) setActiveLink(visible[0].target.dataset.settingsSection);
        }, { rootMargin: '-80px 0px -60% 0px' });
        view.querySelectorAll('[data-settings-section]').forEach(section => sectionObserver.observe(section));
    }

    view.addEventListener('change', scheduleRefresh);
    if (typeof globalThis.MutationObserver === 'function') {
        const statusObserver = new MutationObserver(scheduleRefresh);
        statusObserver.observe(view, { childList: true, subtree: true });
        const version = document.getElementById('app-bar-version-number');
        if (version) statusObserver.observe(version, { childList: true, characterData: true, subtree: true });
        if (document.body) statusObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }

    refreshSettingsNav();
}
