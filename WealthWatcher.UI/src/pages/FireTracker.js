import { store } from '../store/store.js';
import { formatter } from '../utils/formatters.js';
import { escapeHtml, safeCssColor } from '../utils/html.js';
import { isFeatureEnabled } from '../utils/featureFlags.js';
import { fallbackSeriesColor } from '../utils/chartTheme.js';
import { PAGE_STATUS, setPageStatus } from '../components/PageState.js';
import {
    calculateFireSummary,
    getIncludedFireAssetIds
} from '../components/FireModel.js';
import { calculateMilestoneProgress } from '../components/Milestones.js';
import { formatProjectionDate } from '../components/FireStatusSummary.js';
import { loadForecastSnapshot } from './ForecastV2.js';

export { getCurrentWindfallsAmount } from '../components/FireModel.js';

/** Withdrawal rates offered by the what-if selector, in percent. */
export const FIRE_WHAT_IF_SWR_OPTIONS = Object.freeze([3, 3.5, 4, 4.5, 5]);

const FIRE_SETTINGS_HREF = '#settings?panel=fire-settings&focus=fire-tracker-settings';
const MILESTONE_SETTINGS_HREF = '#settings?panel=milestones&focus=milestone-new-target';

// Client-side what-if state. It is never persisted: saved FIRE settings stay
// owned by Settings, and every what-if view offers a reset back to them.
const fireWhatIf = { swr: null, excludeProperty: false };
let fireControlsBound = false;
let fireProjectionRequest = 0;
let lastRenderedWhatIf = false;

export function getFireWhatIfState() {
    return { ...fireWhatIf };
}

export function setFireWhatIf(changes = {}) {
    if ('swr' in changes) {
        const swr = Number(changes.swr);
        fireWhatIf.swr = Number.isFinite(swr) && swr > 0 ? swr : null;
    }
    if ('excludeProperty' in changes) fireWhatIf.excludeProperty = changes.excludeProperty === true;
    return getFireWhatIfState();
}

export function resetFireWhatIf() {
    fireWhatIf.swr = null;
    fireWhatIf.excludeProperty = false;
    return getFireWhatIfState();
}

function getCategoryDefinitions() {
    return Array.isArray(store.state.CATEGORIES) ? store.state.CATEGORIES : [];
}

function normalizeId(value) {
    return String(value ?? '').trim().toLowerCase();
}

function findCategoryDefinition(id, definitions = getCategoryDefinitions()) {
    const normalized = normalizeId(id);
    return definitions.find(definition => [definition?.Id, definition?.id, definition?.Key, definition?.key]
        .some(candidate => normalizeId(candidate) === normalized)) || null;
}

/**
 * Property-like categories hold value that pays no income until it is sold,
 * which is why the tracker offers a what-if view without them.
 */
export function isPropertyCategory(id, definition = findCategoryDefinition(id)) {
    const values = [id, definition?.AssetGroupCode, definition?.ValueShape, definition?.Shape]
        .map(normalizeId);
    return values.some(value => value === 'property' || value === 'properties');
}

function formatShortCurrency(value) {
    const amount = Number(value) || 0;
    if (Math.abs(amount) >= 1e6) return `£${(amount / 1e6).toFixed(2).replace(/\.?0+$/, '')}m`;
    if (Math.abs(amount) >= 1e3) return `£${Math.round(amount / 1e3)}k`;
    return `£${Math.round(amount)}`;
}

function formatWholeCurrency(value) {
    return `£${Math.round(Number(value) || 0).toLocaleString('en-GB')}`;
}

function formatPercent(value, digits = 1) {
    return `${(Number(value) || 0).toFixed(digits)}%`;
}

/**
 * Builds the FIRE settings used for display. The saved settings are the base;
 * an active what-if can change the withdrawal rate or leave property out.
 */
export function buildFireWhatIfSettings(saved = {}, whatIf = fireWhatIf, definitions = getCategoryDefinitions()) {
    const settings = { ...(saved || {}) };
    if (whatIf.swr !== null && whatIf.swr !== undefined) settings.swr = whatIf.swr;
    if (whatIf.excludeProperty) {
        settings.includedAssets = getIncludedFireAssetIds(saved || {}, definitions)
            .filter(id => !isPropertyCategory(id, findCategoryDefinition(id, definitions)));
    }
    return settings;
}

function isWhatIfActive(savedSwr) {
    return (fireWhatIf.swr !== null && fireWhatIf.swr !== savedSwr) || fireWhatIf.excludeProperty;
}

function getElement(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
}

function setText(id, value) {
    const element = getElement(id);
    if (element) element.innerText = value;
    return element;
}

function setHtml(id, markup) {
    const element = getElement(id);
    if (element) element.innerHTML = markup;
    return element;
}

export function renderFireView() {
    const targetIncomeInput = document.getElementById('fire-setting-income');
    const swrInput = document.getElementById('fire-setting-swr');
    const includeStatePensionCb = document.getElementById('fire-setting-include-state-pension');
    const statePensionAmountInput = document.getElementById('fire-setting-state-pension');

    const saved = store.state.fireSettings || {};
    const categories = store.state.categories || {};
    const definitions = getCategoryDefinitions();
    const savedSummary = calculateFireSummary({ categories, fire: saved, categoryDefinitions: definitions });

    // Settings inputs always reflect the saved values, never a what-if.
    if (targetIncomeInput) targetIncomeInput.value = savedSummary.targetIncome.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (swrInput) swrInput.value = savedSummary.swr;
    if (includeStatePensionCb) includeStatePensionCb.checked = savedSummary.includeStatePension;
    if (statePensionAmountInput) statePensionAmountInput.value = savedSummary.statePensionAmount.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    const savedIncluded = new Set(savedSummary.includedAssets);
    document.querySelectorAll('input[name="fire-assets"]').forEach(cb => {
        cb.checked = savedIncluded.has(String(cb.value).trim().toLowerCase());
    });

    if (!savedSummary.hasTrackingData) {
        setPageStatus('fire-view', PAGE_STATUS.EMPTY);
        clearTrackerReadyState();
        renderTrackerEmptyState();
        return;
    }
    setPageStatus('fire-view', PAGE_STATUS.READY);
    showTrackerReadyState();
    bindFireControls();

    const fireSummary = calculateFireSummary({
        categories,
        fire: buildFireWhatIfSettings(saved, fireWhatIf, definitions),
        categoryDefinitions: definitions
    });
    const whatIfActive = isWhatIfActive(savedSummary.swr);
    lastRenderedWhatIf = whatIfActive;
    const {
        target: targetNumber,
        investableAssets,
        currentPassiveIncome,
        remaining,
        completion,
        swr,
        targetIncome,
        includeStatePension,
        statePensionAmount
    } = fireSummary;

    // Legacy-compatible figures (ids kept for other modules and tests).
    setText('fire-target-display', formatter.format(targetNumber));
    setText('fire-current-assets', formatter.format(investableAssets));
    setText('fire-remaining', formatter.format(remaining));
    setText('fire-percent', completion.toFixed(1) + '%');
    setText('fire-swr-display', swr.toFixed(1) + '%');
    setText('fire-target-income', formatter.format(targetIncome));

    const displayedIncome = fireSummary.displayedIncome ?? currentPassiveIncome;
    setText('fire-current-income', formatter.format(displayedIncome));
    setText('fire-current-income-desc', includeStatePension
        ? `Portfolio income at ${swr.toFixed(1)}% plus State Pension`
        : `Today, at ${swr.toFixed(1)}% of FIRE assets`);

    const fill = document.getElementById('fire-progress-fill');
    if (fill?.style) fill.style.width = completion + '%';

    renderFireHeadline(fireSummary, whatIfActive);
    renderFireMeter(fireSummary, saved, definitions);
    renderFireTargetSum(fireSummary, savedSummary.swr, whatIfActive);
    renderFireIncome(fireSummary, displayedIncome);
    renderFirePropertyInsight(savedSummary, saved, definitions);
    renderFireMilestones(categories);
    renderFireProjection(whatIfActive);

    const whatIfBar = getElement('fire-what-if-bar');
    if (whatIfBar) whatIfBar.hidden = !whatIfActive;

    const forecastLink = getElement('fire-forecast-link');
    if (forecastLink) forecastLink.hidden = !isFeatureEnabled('forecast');

    if (typeof document.querySelectorAll === 'function') {
        const obfuscated = globalThis.window?.isObfuscated === true;
        document.querySelectorAll('#fire-view .obfuscate-val').forEach(el => el.classList?.toggle?.('obfuscated', obfuscated));
    }
}

function renderFireHeadline(summary, whatIfActive) {
    const headline = getElement('fire-headline');
    if (headline) {
        const target = `<span class="obfuscate-val">${escapeHtml(formatShortCurrency(summary.target))}</span>`;
        if (!summary.configured) {
            headline.innerHTML = 'Finish setting up your FIRE target';
        } else if (summary.targetReached) {
            headline.innerHTML = `You have reached your ${target} FIRE target`;
        } else {
            headline.innerHTML = `${escapeHtml(formatPercent(summary.completion))} of the way to a ${target} FIRE target`;
        }
    }

    const subline = getElement('fire-subline');
    if (!subline) return;
    if (!summary.configured) {
        subline.innerHTML = 'Set a target income and withdrawal rate, then choose which assets count towards FIRE.';
        return;
    }
    const remaining = summary.targetReached
        ? 'Nothing left to go.'
        : `<span class="obfuscate-val">${escapeHtml(formatWholeCurrency(summary.remaining))}</span> to go.`;
    subline.innerHTML = whatIfActive
        ? `${remaining} This is a what-if view; your saved settings are unchanged.`
        : `${remaining} <span id="fire-subline-projection"></span>`;
}

function getIncludedParts(summary, saved, definitions) {
    const categories = Object.fromEntries(Object.entries(store.state.categories || {})
        .map(([key, value]) => [normalizeId(key), Number(value)]));
    const savedIncluded = getIncludedFireAssetIds(saved, definitions);
    const active = new Set(summary.includedAssets);

    const parts = savedIncluded
        .filter(id => Number.isFinite(categories[id]))
        .map((id, index) => {
            const definition = findCategoryDefinition(id, definitions);
            return {
                id,
                label: definition?.Label || definition?.DisplayName || id,
                value: categories[id],
                color: safeCssColor(definition?.Color, fallbackSeriesColor(index)),
                included: active.has(id)
            };
        });
    if (summary.activeWindfallsAmount > 0) {
        parts.push({ id: 'windfalls', label: 'Windfalls received', value: summary.activeWindfallsAmount, color: '#8d9aab', included: true });
    }

    const excluded = Object.entries(categories)
        .filter(([id, value]) => !savedIncluded.includes(id) && Number.isFinite(value) && value > 0)
        .map(([id, value], index) => {
            const definition = findCategoryDefinition(id, definitions);
            return {
                id,
                label: definition?.Label || definition?.DisplayName || id,
                value,
                color: safeCssColor(definition?.Color, fallbackSeriesColor(parts.length + index)),
                included: false,
                notSelected: true
            };
        });
    return { parts, excluded };
}

function renderFireMeter(summary, saved, definitions) {
    const { parts, excluded } = getIncludedParts(summary, saved, definitions);
    const target = summary.target > 0 ? summary.target : Math.max(summary.investableAssets, 1);
    const included = parts.filter(part => part.included && part.value > 0);
    const filled = included.reduce((sum, part) => sum + part.value, 0) || 1;

    const meter = getElement('fire-meter');
    meter?.setAttribute?.('aria-valuenow', summary.completion.toFixed(1));
    meter?.setAttribute?.('aria-valuetext', `${summary.completion.toFixed(1)}% of the FIRE target`);

    setHtml('fire-progress-fill', included.map(part => `<i title="${escapeHtml(part.label)}" style="flex-grow:${(part.value / filled).toFixed(4)};background:${part.color}"></i>`).join(''));

    setHtml('fire-meter-target', `of <span class="obfuscate-val">${escapeHtml(formatWholeCurrency(target))}</span>`);
    setHtml('fire-meter-ticks', [0, 1, 2, 3, 4].map(step => {
        const value = (target / 4) * step;
        return `<span style="left:${step * 25}%">${step ? `<span class="obfuscate-val">${escapeHtml(formatShortCurrency(value))}</span>` : '£0'}</span>`;
    }).join(''));

    const legendItems = [...parts, ...excluded].map(part => {
        const state = part.included ? '' : ' is-off';
        const note = part.notSelected ? ' title="Not selected as a FIRE asset in Settings"'
            : part.included ? '' : ' title="Left out in this what-if view"';
        return `<span class="fire-legend-item${state}"${note}><i class="ww-sw" style="background:${part.color}"></i>${escapeHtml(part.label)} <em class="ww-num obfuscate-val">${escapeHtml(formatWholeCurrency(part.value))}</em></span>`;
    });
    setHtml('fire-meter-legend', legendItems.join(''));

    const toggleRow = getElement('fire-what-if-property-row');
    const propertyParts = parts.filter(part => isPropertyCategory(part.id, findCategoryDefinition(part.id, definitions)));
    if (toggleRow) toggleRow.hidden = propertyParts.length === 0;
    const toggleLabel = getElement('fire-what-if-property-label');
    if (toggleLabel && propertyParts.length) {
        toggleLabel.innerText = `Count ${propertyParts.map(part => part.label).join(' and ')} towards FIRE`;
    }
    const toggle = getElement('fire-what-if-property');
    if (toggle) toggle.checked = !fireWhatIf.excludeProperty;
}

function renderFireTargetSum(summary, savedSwr, whatIfActive) {
    const annual = summary.target * (summary.swr / 100);
    setText('fire-annual-income', `${formatWholeCurrency(annual)} a year`);

    const pensionRow = getElement('fire-sum-pension');
    if (pensionRow) pensionRow.hidden = !summary.includeStatePension;
    setText('fire-state-pension-monthly', `−${formatter.format(Math.max(0, summary.statePensionAmount) / 12)}`);

    const options = [...new Set([...FIRE_WHAT_IF_SWR_OPTIONS, savedSwr].filter(rate => rate > 0))].sort((a, b) => a - b);
    const monthly = summary.includeStatePension
        ? Math.max(0, summary.targetIncome - Math.max(0, summary.statePensionAmount) / 12)
        : Math.max(0, summary.targetIncome);
    const assets = summary.investableAssets;
    setHtml('fire-swr-options', options.map(rate => {
        const target = (monthly * 12) / (rate / 100);
        const progress = target > 0 ? Math.min(100, (assets / target) * 100) : 100;
        const pressed = rate === summary.swr;
        const savedTag = rate === savedSwr ? '<small>saved</small>' : '';
        return `<button type="button" class="fire-swr-row" data-fire-swr="${rate}" aria-pressed="${pressed}">
            <span class="ww-num">${rate.toFixed(1)}%${savedTag}</span>
            <span class="fire-swr-bar" aria-hidden="true"><i style="width:${progress.toFixed(1)}%"></i></span>
            <span class="ww-num obfuscate-val">${escapeHtml(formatShortCurrency(target))}</span>
            <span class="ww-num">${progress.toFixed(0)}%</span>
        </button>`;
    }).join(''));

    const sumTitle = getElement('fire-sum-note');
    if (sumTitle) sumTitle.hidden = !whatIfActive;
}

function renderFireIncome(summary, displayedIncome) {
    const target = Math.max(0, summary.targetIncome);
    setText('fire-income-target', `${formatter.format(target)} / month`);
    const bar = getElement('fire-income-bar');
    if (bar?.style) bar.style.width = `${target > 0 ? Math.min(100, (displayedIncome / target) * 100) : 100}%`;
    const shortfall = target - displayedIncome;
    const gapEl = setText('fire-income-gap', shortfall > 0
        ? `−${formatter.format(shortfall)}`
        : `+${formatter.format(-shortfall)}`);
    gapEl?.classList?.toggle?.('ww-down', shortfall > 0);
    gapEl?.classList?.toggle?.('ww-up', shortfall <= 0);
    setText('fire-income-gap-label', shortfall > 0 ? 'Monthly shortfall' : 'Monthly surplus');
}

function renderFirePropertyInsight(savedSummary, saved, definitions) {
    const panel = getElement('fire-property-insight');
    if (!panel) return;
    const { parts } = getIncludedParts(savedSummary, saved, definitions);
    const property = parts.filter(part => part.included && isPropertyCategory(part.id, findCategoryDefinition(part.id, definitions)));
    const propertyValue = property.reduce((sum, part) => sum + part.value, 0);
    const share = savedSummary.investableAssets > 0 ? (propertyValue / savedSummary.investableAssets) * 100 : 0;
    if (!savedSummary.configured || propertyValue <= 0 || share < 10) {
        panel.hidden = true;
        return;
    }
    const withoutAssets = savedSummary.investableAssets - propertyValue;
    const withoutCompletion = savedSummary.target > 0 ? Math.min(100, (withoutAssets / savedSummary.target) * 100) : 0;
    const withoutIncome = savedSummary.swr > 0 ? (withoutAssets * savedSummary.swr / 100) / 12 : 0;
    const names = property.map(part => part.label).join(' and ');
    panel.hidden = false;
    panel.innerHTML = `
        <h2 class="ww-panel-title">${escapeHtml(names)} is ${share.toFixed(0)}% of your FIRE assets</h2>
        <p>${escapeHtml(names)} (<span class="obfuscate-val">${escapeHtml(formatWholeCurrency(propertyValue))}</span>) counts towards FIRE but pays no income unless you sell or downsize. Without it you are ${withoutCompletion.toFixed(1)}% of the way, with <span class="obfuscate-val">${escapeHtml(formatWholeCurrency(withoutIncome))}</span> a month today. Use the switch above to compare.</p>`;
}

function renderFireMilestones(categories) {
    const panel = getElement('fire-milestones-body');
    if (!panel) return;
    const targets = store.state.milestoneSettings?.targets || [];
    const enabled = isFeatureEnabled('milestones');
    const netWorth = Object.values(categories || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
    const progress = calculateMilestoneProgress(netWorth, targets);

    if (!enabled || !progress.targets?.length) {
        panel.innerHTML = `
            <div class="fire-milestones-empty">
                <p>Milestones mark the round numbers on the way to FIRE, measured against your whole net worth, and show on the Dashboard. ${enabled ? 'None are set up yet.' : 'They are turned off.'}</p>
                <a class="action-btn primary" href="${MILESTONE_SETTINGS_HREF}">Set up milestones</a>
            </div>`;
        return;
    }

    const chips = progress.targets.map(target => {
        const reached = netWorth >= target;
        const next = target === progress.nextTarget;
        const state = reached ? ' is-reached' : next ? ' is-next' : '';
        return `<li class="fire-milestone${state}"><span class="ww-num obfuscate-val">${escapeHtml(formatShortCurrency(target))}</span><small>${reached ? 'Reached' : next ? 'Next' : 'Ahead'}</small></li>`;
    }).join('');
    const nextLine = progress.state === 'complete'
        ? '<p class="fire-milestone-next">Every milestone is reached.</p>'
        : `<p class="fire-milestone-next"><span class="obfuscate-val">${escapeHtml(formatWholeCurrency(progress.remaining))}</span> to the next milestone (${progress.progress.toFixed(0)}% of the way from the last one).</p>
           <div class="ww-progress" role="progressbar" aria-label="Progress to the next milestone" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress.progress}"><i style="width:${progress.progress}%"></i></div>`;
    panel.innerHTML = `<ul class="fire-milestone-list">${chips}</ul>${nextLine}`;
}

function describeProjection(snapshot) {
    if (!snapshot) return { value: '—', detail: 'Checking the forecast.' };
    switch (snapshot.status) {
        case 'projected': return { value: formatProjectionDate(snapshot.date), detail: 'On the current forecast.' };
        case 'achieved': return { value: 'Reached', detail: 'Your FIRE assets already meet the target.' };
        case 'unreachable': return { value: 'Not reached', detail: 'The forecast never reaches the target.' };
        case 'disabled': return { value: '—', detail: 'Forecast is turned off.' };
        case 'pending': return { value: '—', detail: 'Checking the forecast.' };
        default: return { value: '—', detail: 'No forecast date available.' };
    }
}

function applyProjection(snapshot, whatIfActive) {
    const { value, detail } = describeProjection(snapshot);
    setText('fire-projected-date', whatIfActive ? '—' : value);
    setText('fire-projected-detail', whatIfActive ? 'Save the change in Settings to update the forecast.' : detail);
    const inline = getElement('fire-subline-projection');
    if (inline && !whatIfActive) {
        inline.innerText = snapshot?.status === 'projected'
            ? `On the current forecast you get there in ${formatProjectionDate(snapshot.date)}.`
            : '';
    }
}

function renderFireProjection(whatIfActive) {
    if (!getElement('fire-projected-date')) return;
    applyProjection(store.state.fireStatusForecast, whatIfActive);
    // Only fetch in a real browser document; the dashboard usually has the
    // snapshot cached already, so this resolves without a new request.
    if (whatIfActive || typeof document.querySelector !== 'function') return;
    if (!isFeatureEnabled('forecast')) {
        applyProjection({ status: 'disabled' }, false);
        return;
    }
    const requestId = ++fireProjectionRequest;
    void loadForecastSnapshot().then(snapshot => {
        if (requestId !== fireProjectionRequest || lastRenderedWhatIf) return;
        applyProjection(snapshot, false);
    }).catch(() => {});
}

function bindFireControls() {
    if (fireControlsBound || typeof document.querySelector !== 'function') return;
    const view = getElement('fire-view');
    if (!view?.addEventListener) return;
    fireControlsBound = true;

    view.addEventListener('click', event => {
        const swrButton = event.target?.closest?.('[data-fire-swr]');
        if (swrButton) {
            setFireWhatIf({ swr: Number(swrButton.dataset.fireSwr) });
            renderFireView();
            document.querySelector(`[data-fire-swr="${swrButton.dataset.fireSwr}"]`)?.focus?.();
            return;
        }
        if (event.target?.closest?.('[data-fire-what-if-reset]')) {
            resetFireWhatIf();
            renderFireView();
        }
    });
    view.addEventListener('change', event => {
        if (event.target?.id !== 'fire-what-if-property') return;
        setFireWhatIf({ excludeProperty: !event.target.checked });
        renderFireView();
    });
}

function showTrackerReadyState() {
    const view = document.getElementById('fire-view');
    if (!view) return;

    const trackerHeader = typeof view.querySelector === 'function'
        ? view.querySelector('header')
        : null;
    const trackerDashboard = typeof view.querySelector === 'function'
        ? view.querySelector('.fire-dashboard')
        : null;

    if (trackerHeader) trackerHeader.hidden = false;
    if (trackerDashboard) trackerDashboard.hidden = false;

    const emptyState = document.getElementById('fire-empty-state');
    if (emptyState) emptyState.hidden = true;
}

function clearTrackerReadyState() {
    const view = document.getElementById('fire-view');
    if (!view) return;

    const trackerHeader = typeof view.querySelector === 'function'
        ? view.querySelector('header')
        : null;
    const trackerDashboard = typeof view.querySelector === 'function'
        ? view.querySelector('.fire-dashboard')
        : null;
    if (trackerHeader) trackerHeader.hidden = true;
    if (trackerDashboard) trackerDashboard.hidden = true;

    ['fire-target-display', 'fire-current-assets', 'fire-remaining', 'fire-percent',
        'fire-swr-display', 'fire-target-income', 'fire-current-income', 'fire-current-income-desc',
        'fire-projected-date', 'fire-projected-detail']
        .forEach(id => {
            const element = document.getElementById(id);
            if (element) element.innerText = '';
        });
    ['fire-headline', 'fire-subline', 'fire-meter-legend', 'fire-meter-ticks', 'fire-swr-options']
        .forEach(id => {
            const element = document.getElementById(id);
            if (element) element.innerHTML = '';
        });
    const progressFill = document.getElementById('fire-progress-fill');
    if (progressFill?.style) progressFill.style.width = '0%';
    if (progressFill) progressFill.innerHTML = '';
}

function renderTrackerEmptyState() {
    const view = document.getElementById('fire-view');
    if (!view) return;

    if (typeof document.createElement !== 'function') return;

    let emptyState = document.getElementById('fire-empty-state');
    if (!emptyState) {
        emptyState = document.createElement('div');
        emptyState.id = 'fire-empty-state';
        emptyState.className = 'catalog-workspace presentation-empty-state fire-empty-state';
        emptyState.setAttribute?.('role', 'status');
        emptyState.innerHTML = `
            <div class="presentation-empty-state-layout">
                <div class="presentation-empty-copy">
                    <span class="presentation-empty-kicker">FIRE tracker</span>
                    <h2>Turn progress into momentum.</h2>
                    <p>No tracking data yet. See how close your current portfolio is to your FIRE target, with the assets and windfalls you choose to include.</p>
                    <p class="presentation-empty-note">Add portfolio data and choose the assets to include in Settings to replace this illustrative example with your live progress.</p>
                    <a class="action-btn" href="${FIRE_SETTINGS_HREF}" aria-controls="fire-settings-pane">Open FIRE Settings</a>
                </div>
                <div class="presentation-preview tracker-preview" role="img" aria-label="Illustrative example of a configured FIRE tracker">
                    <div class="presentation-preview-header">
                        <div>
                            <span class="presentation-preview-label">Illustrative example</span>
                            <strong>FIRE progress</strong>
                        </div>
                        <span class="presentation-preview-status">Illustrative projection</span>
                    </div>
                    <div class="tracker-preview-main">
                        <div class="tracker-preview-ring" aria-hidden="true"><div><strong>68%</strong><span>complete</span></div></div>
                        <div class="tracker-preview-copy"><span>Investable assets</span><strong>£634,280</strong><small>of £934,325 target</small><div class="tracker-preview-bar"><i></i></div></div>
                    </div>
                    <div class="tracker-preview-stats">
                        <div><span>Remaining</span><strong>£300,045</strong></div>
                        <div><span>Est. income</span><strong>£2,114/mo</strong></div>
                        <div><span>Target date</span><strong>Jun 2042</strong></div>
                    </div>
                </div>
            </div>`;
        if (typeof view.prepend === 'function') view.prepend(emptyState);
        else if (typeof view.insertBefore === 'function') view.insertBefore(emptyState, view.firstChild || null);
        else view.appendChild(emptyState);
    }

    emptyState.hidden = false;
}
