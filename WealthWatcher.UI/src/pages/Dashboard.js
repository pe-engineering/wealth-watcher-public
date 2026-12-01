import { store } from '../store/store.js';
import { fetchCached, API_BASE_URL, apiRequest } from '../api/apiClient.js';
import { formatter } from '../utils/formatters.js';
import { renderFireView } from './FireTracker.js';
import { requestConfirmation, requestNotification } from '../components/ConfirmationModal.js';
import { showToast } from '../components/Toast.js';
import { setPageLoading } from '../components/PageLoading.js';
import { PAGE_STATUS, setPageStatus } from '../components/PageState.js';
import {
    bindPeriodPicker,
    normalizePeriod,
    syncAggregatePeriodPickers
} from '../components/PeriodPicker.js';
import {
    applyAggregatePeriodSelection,
    hydrateAggregatePeriodPreference
} from '../utils/aggregatePeriodPreference.js';
import { escapeHtml, safeCssColor } from '../utils/html.js';
import {
    buildFireStatusViewModel,
    clearFireStatusSummary,
    renderFireStatusSummary,
    renderPendingFireStatusSummary
} from '../components/FireStatusSummary.js';
import { calculateFireSummary } from '../components/FireModel.js';
import { loadForecastSnapshot } from './ForecastV2.js';
import { renderAccessibleChartData } from '../components/AccessibleChartData.js';
import { calculateInvestedShare, getAggregateBreakdown, getCurrentAggregateValue } from '../components/DashboardModel.js';
import pluralize from 'pluralize';
import { chartTheme, themedScale, themedTooltip } from '../utils/chartTheme.js';

let charts = {};
let xrayChartInstance = null;
let netWorthChartInstance = null;
let dashboardLoadPromise = null;
let dashboardLoadPeriod = null;
let dashboardReloadPending = false;
let dashboardHasData = false;
let dashboardPageState = PAGE_STATUS.LOADING;
let dashboardPageError = null;
let dashboardActionsSetup = false;
let collapsedAssetGroupKeys = new Set();
let refreshDashboardData = async () => {};
let fireStatusRequestId = 0;

export function setupDashboardActions({ refresh } = {}) {
    if (refresh) refreshDashboardData = refresh;
    if (dashboardActionsSetup) return;
    dashboardActionsSetup = true;

    document.addEventListener('click', async event => {
        closeDashboardMenus(event.target);
        const action = event.target?.closest?.('[data-dashboard-action]');
        if (!action) return;

        const actionName = action.dataset.dashboardAction;
        action.closest?.('.ww-menu')?.removeAttribute?.('open');
        if (actionName === 'retry') {
            event.preventDefault();
            await loadDashboard({ force: true });
            return;
        }

        if (actionName === 'jump-holdings') {
            // In-page anchor: keep the hash router on #dashboard.
            event.preventDefault();
            document.getElementById('lane-sections')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
            return;
        }

        if (actionName === 'add-holding') {
            event.preventDefault();
            const firstCategory = (store.state.CATEGORIES || []).find(category =>
                normalizeCode(category?.Id) && normalizeCode(category?.Id) !== 'unclassified');
            window.openQuickAdd?.(firstCategory?.Id || '', '', null, null);
            return;
        }

        if (actionName === 'entry') {
            event.preventDefault();
            if (action.dataset.categoryId === 'property') {
                const propertyName = action.dataset.entryName || '';
                const property = propertyName
                    ? {
                        Id: action.dataset.entryId,
                        Name: propertyName,
                        Value: Number(action.dataset.entryValue),
                        Mortgage: Number(action.dataset.entryMortgage)
                    }
                    : null;
                window.openPropertyEntry?.(property);
                return;
            }
            window.openQuickAdd?.(
                action.dataset.categoryId,
                action.dataset.entryName || '',
                action.dataset.entryValue === '' ? null : Number(action.dataset.entryValue),
                null);
            return;
        }

        if (actionName === 'archive-child') {
            event.preventDefault();
            event.stopPropagation();
            await archiveDashboardChild(
                action.dataset.assetId,
                action.dataset.assetName,
                action.dataset.categoryId);
            return;
        }

        if (actionName === 'archive-property') {
            event.preventDefault();
            event.stopPropagation();
            await archiveDashboardProperty(action.dataset.propertyId, action.dataset.propertyName);
            return;
        }

        if (actionName !== 'archive') return;

        event.preventDefault();
        event.stopPropagation();
        await archiveDashboardAsset(action.dataset.classificationValueId, action.dataset.assetName);
    });

    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeDashboardMenus(null);
    });
}

/** Closes open row menus except the one containing the event target. */
function closeDashboardMenus(target) {
    if (typeof document.querySelectorAll !== 'function') return;
    const keep = target?.closest?.('.ww-menu');
    Array.from(document.querySelectorAll('#dashboard-view .ww-menu[open]') || []).forEach(menu => {
        if (menu !== keep) menu.removeAttribute?.('open');
    });
}

async function archiveDashboardAsset(valueId, name) {
    if (!valueId) return;
    await archiveDashboardResource({
        url: `${API_BASE_URL}/classification-values/${encodeURIComponent(valueId)}`,
        method: 'DELETE',
        name,
        errorTitle: 'Unable to archive asset'
    });
}

async function archiveDashboardChild(assetId, name, categoryId) {
    const resolvedAssetId = assetId || await resolveDashboardAssetId(categoryId, name);
    if (!resolvedAssetId) {
        await requestNotification({
            title: 'Unable to archive asset',
            message: `No active asset was found for ${name || 'this entry'}.`
        });
        return;
    }

    await archiveDashboardResource({
        url: `${API_BASE_URL}/assets/${encodeURIComponent(resolvedAssetId)}`,
        method: 'PATCH',
        body: { Archived: true },
        name,
        errorTitle: 'Unable to archive asset'
    });
}

async function archiveDashboardProperty(propertyId, name) {
    if (!propertyId) {
        await requestNotification({
            title: 'Unable to archive property',
            message: 'This property does not have an active definition to archive.'
        });
        return;
    }

    await archiveDashboardResource({
        url: `${API_BASE_URL}/properties/${encodeURIComponent(propertyId)}`,
        method: 'PATCH',
        body: { Archived: true },
        name,
        errorTitle: 'Unable to archive property'
    });
}

async function archiveDashboardResource({ url, method, body, name, errorTitle }) {
    if (!await requestConfirmation({
        title: `Archive ${name || 'asset'}?`,
        message: `Archive ${name || 'this asset'}? Existing history will be retained and the asset can be restored later.`,
        confirmLabel: 'Archive asset'
    })) return;

    try {
        const options = { method };
        if (body) {
            options.headers = { 'Content-Type': 'application/json' };
            options.body = JSON.stringify(body);
        }
        const response = await apiRequest(url, options);
        if (isDemoActionDisabled(response)) return;
        if (!response.ok) {
            await requestNotification({
                title: errorTitle,
                message: await readApiError(response, 'The asset could not be archived.')
            });
            return;
        }

        store.clearCache();
        await refreshDashboardData();
        showToast({
            title: 'Asset archived',
            message: `${name || 'The asset'} was archived successfully.`,
            type: 'success',
            key: 'dashboard-archive'
        });
    } catch (error) {
        console.error(error);
        await requestNotification({
            title: errorTitle,
            message: 'There was a problem communicating with the API.'
        });
    }
}

async function readApiError(response, fallback) {
    if (typeof response?.text !== 'function') return fallback;
    const responseText = await response.text();
    if (!responseText) return fallback;
    try {
        const body = JSON.parse(responseText);
        return body?.Error || body?.error || fallback;
    } catch {
        return responseText.slice(0, 300) || fallback;
    }
}

export function setupPeriodListeners() {
    const selectedPeriod = hydrateAggregatePeriodPreference(store.state);
    syncAggregatePeriodPickers(selectedPeriod);
    bindPeriodPicker('period-picker', {
        selectedPeriod,
        onChange: async period => {
            const nextPeriod = applyAggregatePeriodSelection(period, store.state);
            syncAggregatePeriodPickers(nextPeriod);
            store.state.isDashboardLoaded = false;
            await loadDashboard({ force: true });
            store.state.isDashboardLoaded = true;
        }
    });
}

export async function forceSync() {
    const btn = document.getElementById('btn-force-sync');
    if (!btn) return;
    
    const svg = btn.querySelector('svg');
    if (svg) svg.style.animation = 'spin 1s linear infinite';
    btn.disabled = true;
    
    try {
        const res = await apiRequest(`${API_BASE_URL}/sync`, { method: 'POST' });
        if (isDemoActionDisabled(res)) return;
        if (res.ok) {
            store.clearCache();
            await loadDashboard();
            store.state.isDashboardLoaded = true;
            showToast({
                title: 'Sync complete',
                message: 'The dashboard has been refreshed with the latest data.',
                type: 'success',
                key: 'dashboard-sync'
            });
        } else {
            await requestNotification({
                title: 'Sync failed',
                message: 'The latest data could not be synced.'
            });
        }
    } catch (e) {
        console.error(e);
        await requestNotification({
            title: 'Sync error',
            message: 'There was a problem communicating with the API.'
        });
    } finally {
        if (svg) svg.style.animation = '';
        btn.disabled = false;
    }
}

function isDemoActionDisabled(response) {
    return response == null
        || response.demoDisabled === true
        || response.actionDisabled === true
        || response.disabled === true;
}

export function loadDashboard({ force = false } = {}) {
    if (dashboardLoadPromise) {
        if (force || dashboardLoadPeriod !== store.state.currentPeriod) {
            dashboardReloadPending = true;
        }
        return dashboardLoadPromise;
    }

    dashboardHasData = false;
    dashboardPageState = PAGE_STATUS.LOADING;
    dashboardPageError = null;
    fireStatusRequestId += 1;
    clearFireStatusSummary();
    setPageLoading('dashboard-view', true);
    renderDashboardPageState();
    dashboardLoadPromise = (async () => {
        try {
            do {
                dashboardReloadPending = false;
                dashboardLoadPeriod = store.state.currentPeriod;
                await loadDashboardInternal();
            } while (dashboardReloadPending || dashboardLoadPeriod !== store.state.currentPeriod);
        } catch (error) {
            dashboardPageState = PAGE_STATUS.ERROR;
            dashboardPageError = error;
            const selectedPeriod = normalizePeriod(store.state.currentPeriod);
            if (dashboardLoadPeriod === selectedPeriod) {
                store.state.dashboardLoadedPeriod = selectedPeriod;
                store.state.isDashboardLoaded = true;
            }
            console.error('Dashboard load failed:', error);
        }
    })().finally(() => {
        setPageLoading('dashboard-view', false);
        renderDashboardPageState();
        dashboardLoadPromise = null;
        dashboardLoadPeriod = null;
    });

    return dashboardLoadPromise;
}

async function loadDashboardInternal() {
    const currentFireStatusRequestId = ++fireStatusRequestId;
    const selectedPeriod = normalizePeriod(store.state.currentPeriod);
    store.state.currentPeriod = selectedPeriod;

    destroyDashboardCharts();
    store.state.categories = {};
    const assetGroupDescriptors = getAssetGroupDescriptors();

    const dashboardTimeZone = selectedPeriod === '1D'
        ? `&timeZone=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')}`
        : '';
    const dashboardUrl = `${API_BASE_URL}/dashboard?period=${encodeURIComponent(selectedPeriod)}${dashboardTimeZone}`;
    const dashboardResponse = await requestDashboardData(dashboardUrl);
    const results = (dashboardResponse?.Categories || []).map(category => ({
        cat: {
            Id: category.Id,
            Label: category.Label,
            Color: category.Color,
            DisplayOrder: category.DisplayOrder,
            AssetGroupId: category.AssetGroupId,
            AssetGroupCode: category.AssetGroupCode,
            ClassificationValueId: category.ClassificationValueId
        },
        data: category.Aggregate || category
    }));
    let globalTotal = 0;
    let globalPast = 0;
    let contributors = [];
    const visibleResults = results.filter(({ cat, data }) => !shouldHideDashboardCategory(cat, data));
    dashboardHasData = visibleResults.some(({ data }) =>
        data?.Current || (Array.isArray(data?.Data) && data.Data.length > 0));
    if (!dashboardHasData) {
        dashboardPageState = PAGE_STATUS.EMPTY;
        store.state.dashboardLoadedPeriod = selectedPeriod;
        store.state.isDashboardLoaded = true;
        clearDashboardLiveContent();
        return;
    }

    dashboardPageState = PAGE_STATUS.READY;
    const visibleAssetGroupDescriptors = getVisibleAssetGroupDescriptors(
        assetGroupDescriptors,
        visibleResults.map(result => result.cat));
    renderAssetGroupSections(visibleAssetGroupDescriptors);
    renderUnclassifiedAssetBanner(getActiveUnclassifiedAssetCount());
    // The banner may rewrite lane-sections, so resolve the live grids before rendering cards.
    const assetGroupTargets = new Map(visibleAssetGroupDescriptors.map(descriptor => [
        descriptor.key,
        document.getElementById(descriptor.gridId)
    ]));
    const assetGroupTotals = new Map(visibleAssetGroupDescriptors.map(descriptor => [descriptor.key, 0]));
    const assetGroupPast = new Map(visibleAssetGroupDescriptors.map(descriptor => [descriptor.key, 0]));
    const assetGroupCounts = new Map(visibleAssetGroupDescriptors.map(descriptor => [descriptor.key, 0]));
    let latestSync = null;

    const globalTimeline = new Map();
    visibleResults.forEach(({data}) => {
        const history = data?.Data || [];
        history.forEach(h => {
            const current = globalTimeline.get(h.Time) || 0;
            globalTimeline.set(h.Time, current + h.Value);
        });
    });

    const sortedTimeline = Array.from(globalTimeline.entries()).sort((a,b) => a[0].localeCompare(b[0]));
    
    let firstValidDate = null;
    for (let [date, val] of sortedTimeline) {
        if (val > 0) {
            firstValidDate = date;
            break;
        }
    }
    
    if (!firstValidDate && sortedTimeline.length > 0) {
        firstValidDate = sortedTimeline[0][0];
    }

    // Categories can start at different hours (midnight or market open).
    // Sum the same baselines used by the cards so no category is omitted.
    visibleResults.forEach(({cat, data}) => {
        const history = data?.Data || [];
        const isManual = data?.IsManual;
        const lastSync = data?.LastSyncDateTime ? new Date(data.LastSyncDateTime) : null;
        if (lastSync && !Number.isNaN(lastSync.getTime()) && (!latestSync || lastSync > latestSync)) {
            latestSync = lastSync;
        }

        let currentVal = 0;
        let pastVal = 0;
        let currentInvested = 0;
        let pastInvested = 0;

        const currentPoint = data?.Current || history.at(-1);
        currentVal = getCurrentAggregateValue(data);
        currentInvested = Number(currentPoint?.Invested) || 0;
        if (history.length > 0) {
            if (firstValidDate) {
                const pastEntry = history.find(h => h.Time === firstValidDate);
                if (pastEntry) {
                    pastVal = pastEntry.Value;
                    pastInvested = pastEntry.Invested || 0;
                } else {
                    pastVal = history[0].Value;
                    pastInvested = history[0].Invested || 0;
                }
            } else {
                pastVal = history[0].Value;
                pastInvested = history[0].Invested || 0;
            }
        }

        globalTotal += currentVal;
        globalPast += pastVal;
        
        const catId = cat.Id.toLowerCase();
        store.state.categories[catId] = (store.state.categories[catId] || 0) + currentVal;

        const delta = currentVal - pastVal;
        const deltaInvested = currentInvested - pastInvested;
        const insightChildren = normalizeCode(cat.Id) === 'property'
            ? buildPropertyInsightContributors(currentPoint, firstValidDate
                ? history.find(point => point.Time === firstValidDate) || history[0]
                : history[0], cat.Color)
            : [];
        contributors.push({ name: cat.Label, delta: delta, deltaInvested: deltaInvested, currentVal: currentVal, color: cat.Color, insightChildren });

        const groupParts = getCategoryGroupParts(cat, data, assetGroupDescriptors);
        groupParts.forEach((part, index) => {
            const partHistory = part.history;
            const partCurrentVal = Number(part.current?.Value ?? partHistory.at(-1)?.Value) || 0;
            const partPastEntry = firstValidDate
                ? partHistory.find(point => point.Time === firstValidDate) || partHistory[0]
                : partHistory[0];
            const partPastVal = Number(partPastEntry?.Value) || 0;
            const partCurrentInvested = Number(part.current?.Invested ?? partHistory.at(-1)?.Invested) || 0;
            const partPastInvested = Number(partPastEntry?.Invested) || 0;
            const partDelta = partCurrentVal - partPastVal;
            const partAssetGroup = part.descriptor || resolveAssetGroupDescriptor(cat, assetGroupDescriptors);
            assetGroupTotals.set(
                partAssetGroup.key,
                (assetGroupTotals.get(partAssetGroup.key) || 0) + partCurrentVal);
            assetGroupPast.set(
                partAssetGroup.key,
                (assetGroupPast.get(partAssetGroup.key) || 0) + partPastVal);
            assetGroupCounts.set(
                partAssetGroup.key,
                (assetGroupCounts.get(partAssetGroup.key) || 0) + countDashboardHoldings(cat, part));

            renderCard(
                cat,
                partCurrentVal,
                partPastVal,
                partDelta,
                partHistory,
                part.breakdown,
                lastSync,
                isManual,
                part.propertyDetails,
                part.investmentDetails,
                selectedPeriod,
                assetGroupTargets.get(partAssetGroup.key),
                groupParts.length > 1 ? `${cat.Id}-${partAssetGroup.key}` : cat.Id);
        });
    });

    const ytdResults = (dashboardResponse?.YtdCategories || [])
        .filter(category => visibleResults.some(result =>
            String(result.cat.Id).toLowerCase() === String(category.Id).toLowerCase()))
        .map(category => category.Aggregate || category);
    let ytdStartVal = Number(dashboardResponse?.YtdStartTotal);
    if (!Number.isFinite(ytdStartVal)) {
        ytdStartVal = 0;
        ytdResults.forEach(data => {
            if (data?.Data && data.Data.length > 0) ytdStartVal += Number(data.Data[0].Value) || 0;
        });
    }

    assetGroupDescriptors.forEach(descriptor => {
        const total = assetGroupTotals.get(descriptor.key) || 0;
        const totalElement = document.getElementById(descriptor.totalId);
        if (totalElement) totalElement.innerText = formatter.format(total);
        renderAssetGroupMeta(descriptor, {
            total,
            past: assetGroupPast.get(descriptor.key) || 0,
            count: assetGroupCounts.get(descriptor.key) || 0
        });
    });

    const ytdDelta = globalTotal - (ytdStartVal || 0);
    const ytdScorecard = document.getElementById('ytd-scorecard');
    if (ytdScorecard) {
        if (selectedPeriod !== 'YTD' && Number.isFinite(ytdDelta)) {
            const perc = ytdStartVal > 0 ? (ytdDelta / ytdStartVal) * 100 : 0;
            ytdScorecard.innerHTML = `<b class="${ytdDelta < 0 ? 'ww-down' : 'ww-up'}">${escapeHtml(formatSignedMoney(ytdDelta))}</b><span>${escapeHtml(formatSignedPercent(perc))} year to date</span>`;
            ytdScorecard.hidden = false;
        } else {
            ytdScorecard.innerHTML = '';
            ytdScorecard.hidden = true;
        }
    }

    updateGlobalHeader(globalTotal, globalPast, contributors, selectedPeriod);
    renderNetWorthChart(visibleResults, selectedPeriod);
    renderDashboardSyncStatus(latestSync);
    renderDashboardFireStatus(globalTotal, currentFireStatusRequestId);
    renderXrayChart();

    store.state.dashboardLoadedPeriod = selectedPeriod;
    store.state.isDashboardLoaded = true;
    
    if (window.location.hash === '#fire') {
        renderFireView();
    }
}

async function requestDashboardData(url) {
    let response;
    try {
        response = await apiRequest(url);
    } catch (error) {
        throw new Error('The dashboard request could not be completed.', { cause: error });
    }

    if (!response?.ok) {
        const status = response?.status ? ` (${response.status})` : '';
        throw new Error(`The dashboard request failed${status}.`);
    }

    let payload;
    try {
        payload = await response.json();
    } catch (error) {
        throw new Error('The dashboard response could not be read.', { cause: error });
    }

    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.Categories)) {
        throw new Error('The dashboard response was not in the expected format.');
    }

    return payload;
}

function clearDashboardLiveContent() {
    const laneSections = document.getElementById('lane-sections');
    if (laneSections) laneSections.innerHTML = '';
    fireStatusRequestId += 1;
    clearFireStatusSummary();
}

function getDashboardFireSummary() {
    return calculateFireSummary({
        categories: store.state.categories || {},
        fire: store.state.fireSettings || {},
        categoryDefinitions: Array.isArray(store.state.CATEGORIES) ? store.state.CATEGORIES : []
    });
}

function renderDashboardFireStatus(holisticNetWorth, requestId) {
    const fireSummary = getDashboardFireSummary();
    renderPendingFireStatusSummary({ holisticNetWorth, fireSummary });

    if (fireSummary.state !== 'ready') return;
    if (!store.state.featureSettings?.forecast || !store.state.featureSettings?.fire) {
        renderFireStatusSummary(buildFireStatusViewModel({
            holisticNetWorth,
            fireSummary,
            projection: { status: 'disabled' }
        }));
        return;
    }

    void loadForecastSnapshot().then(projection => {
        if (requestId !== fireStatusRequestId || dashboardPageState !== PAGE_STATUS.READY) return;
        renderFireStatusSummary(buildFireStatusViewModel({
            holisticNetWorth,
            fireSummary: getDashboardFireSummary(),
            projection
        }));
    });
}

export function refreshDashboardFireStatus() {
    if (dashboardPageState !== PAGE_STATUS.READY) return Promise.resolve();
    return loadDashboard({ force: true });
}

globalThis.refreshDashboardFireStatus = refreshDashboardFireStatus;

function insertDashboardState(view, stateElement) {
    if (!view || !stateElement) return;
    const header = view.querySelector?.(':scope > header') || view.querySelector?.('header');
    if (header && typeof view.insertBefore === 'function') {
        view.insertBefore(stateElement, header.nextElementSibling || null);
    } else if (typeof view.prepend === 'function') {
        view.prepend(stateElement);
    } else if (typeof view.insertBefore === 'function') {
        view.insertBefore(stateElement, view.firstChild || null);
    } else if (typeof view.appendChild === 'function') {
        view.appendChild(stateElement);
    }
}

function createDashboardEmptyState(view) {
    if (typeof document.createElement !== 'function') return null;

    const emptyState = document.createElement('div');
    emptyState.id = 'dashboard-empty-state';
    emptyState.className = 'catalog-workspace presentation-empty-state dashboard-empty-state';
    emptyState.setAttribute?.('role', 'status');
    emptyState.setAttribute?.('data-page-empty', '');
    emptyState.innerHTML = `
        <div class="presentation-empty-state-layout">
            <div class="presentation-empty-copy">
                <span class="presentation-empty-kicker">Portfolio dashboard</span>
                <h2>Make your whole picture visible.</h2>
                <p>No portfolio data yet. Add your first asset to see net worth, allocation, and the changes shaping your wealth in one calm view.</p>
                <p class="presentation-empty-note">The illustrative preview is not your data. Add an asset in Settings, then record a value or connect an integration to replace it with your live dashboard.</p>
                <a class="action-btn" href="#settings?panel=asset-catalog&focus=catalog-add-asset-button" aria-controls="asset-catalog-pane">Add your first asset</a>
            </div>
            <div class="presentation-preview dashboard-preview" role="img" aria-label="Illustrative static preview of a configured wealth dashboard; not your data">
                <div class="presentation-preview-header">
                    <div>
                        <span class="presentation-preview-label">Illustrative preview</span>
                        <strong>Wealth Watcher</strong>
                    </div>
                    <span class="presentation-preview-status">Month example</span>
                </div>
                <div class="dashboard-preview-toolbar" aria-hidden="true">
                    <div class="dashboard-preview-periods"><span>Day</span><span>Week</span><span class="active">Month</span><span>3 Months</span><span title="Year To Date">YTD</span><span>MAX</span></div>
                    <div class="dashboard-preview-actions"><i>↻</i><i>◌</i></div>
                </div>
                <div class="dashboard-preview-total">
                    <span>Holistic net worth</span>
                    <strong>£428,640</strong>
                    <small>+£12,480 <b>(3.0%)</b> this month</small>
                    <em>YTD: +£12,480 (3.0%)</em>
                    <div class="dashboard-preview-proportion" aria-hidden="true"><i class="preview-dot-cash"></i><i class="preview-dot-investments"></i><i class="preview-dot-property"></i></div>
                </div>
                <div class="dashboard-preview-lanes">
                    <div class="dashboard-preview-lane-heading"><span>Liquid Assets</span><strong>£297,360</strong></div>
                    <div class="dashboard-preview-card-grid">
                        <div class="dashboard-preview-asset-card">
                            <div class="dashboard-preview-card-header"><span><i class="preview-dot preview-dot-cash"></i>Cash <b class="dashboard-preview-freshness"></b></span><strong>+£2,160</strong></div>
                            <div class="dashboard-preview-card-value">£82,400</div>
                            <svg class="dashboard-preview-sparkline" viewBox="0 0 180 32" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,25 20,22 42,24 64,16 86,19 108,11 132,14 156,7 180,9"></polyline></svg>
                            <div class="dashboard-preview-card-breakdown"><span>Current Account</span><strong>£82,400</strong></div>
                        </div>
                        <div class="dashboard-preview-asset-card">
                            <div class="dashboard-preview-card-header"><span><i class="preview-dot preview-dot-investments"></i>Investments <b class="dashboard-preview-freshness"></b></span><strong>+£10,320</strong></div>
                            <div class="dashboard-preview-card-value">£214,960</div>
                            <svg class="dashboard-preview-sparkline dashboard-preview-sparkline-investments" viewBox="0 0 180 32" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,27 18,25 39,24 58,20 79,22 98,16 120,17 141,10 160,12 180,4"></polyline></svg>
                            <div class="dashboard-preview-card-breakdown"><span>Global Index Fund</span><strong>£214,960</strong></div>
                        </div>
                    </div>
                    <div class="dashboard-preview-lane-heading"><span>Illiquid Assets</span><strong>£131,280</strong></div>
                    <div class="dashboard-preview-asset-card dashboard-preview-property-card">
                        <div class="dashboard-preview-card-header"><span><i class="preview-dot preview-dot-property"></i>Properties <b class="dashboard-preview-freshness"></b></span><strong>+£0</strong></div>
                        <div class="dashboard-preview-card-value">£131,280</div>
                        <div class="dashboard-preview-card-breakdown"><span>Home</span><strong>£131,280</strong></div>
                    </div>
                </div>
            </div>
        </div>`;
    insertDashboardState(view, emptyState);
    return emptyState;
}

function createDashboardErrorState(view) {
    if (typeof document.createElement !== 'function') return null;

    const errorState = document.createElement('div');
    errorState.id = 'dashboard-error-state';
    errorState.className = 'catalog-workspace presentation-empty-state dashboard-error-state';
    errorState.setAttribute?.('role', 'alert');
    errorState.setAttribute?.('data-page-error', '');
    errorState.innerHTML = `
        <div class="presentation-empty-state-layout">
            <div class="presentation-empty-copy">
                <span class="presentation-empty-kicker">Portfolio dashboard</span>
                <h2>We couldn’t load your dashboard.</h2>
                <p>There was a problem retrieving your portfolio data. Try again, and if the problem continues check your connection or API status.</p>
                <button class="action-btn" type="button" data-dashboard-action="retry">Try again</button>
            </div>
        </div>`;
    insertDashboardState(view, errorState);
    return errorState;
}

function renderDashboardPageState() {
    const view = document.getElementById('dashboard-view');
    if (!view || typeof document.createElement !== 'function') return;

    setPageStatus(view, dashboardPageState);

    const header = view.querySelector?.(':scope > header') || view.querySelector?.('header');
    const laneSections = document.getElementById('lane-sections');
    const fireStatusCard = document.getElementById('fire-status-dashboard-card');
    const readySections = DASHBOARD_READY_SECTION_IDS
        .map(id => document.getElementById(id))
        .filter(Boolean);
    readySections.forEach(section => {
        section.hidden = dashboardPageState !== PAGE_STATUS.READY;
    });
    let emptyState = document.getElementById('dashboard-empty-state');
    let errorState = document.getElementById('dashboard-error-state');

    if (dashboardPageState === PAGE_STATUS.EMPTY && !emptyState) emptyState = createDashboardEmptyState(view);
    if (dashboardPageState === PAGE_STATUS.ERROR && !errorState) errorState = createDashboardErrorState(view);

    if (dashboardPageState === PAGE_STATUS.LOADING) {
        if (header) header.hidden = false;
        if (laneSections) laneSections.hidden = true;
        if (fireStatusCard) fireStatusCard.hidden = true;
    } else if (dashboardPageState === PAGE_STATUS.READY) {
        if (header) header.hidden = false;
        if (laneSections) laneSections.hidden = false;
    } else {
        clearDashboardLiveContent();
        if (header) header.hidden = true;
        if (laneSections) laneSections.hidden = true;
        if (fireStatusCard) fireStatusCard.hidden = true;
    }

    if (emptyState) emptyState.hidden = dashboardPageState !== PAGE_STATUS.EMPTY;
    if (errorState) errorState.hidden = dashboardPageState !== PAGE_STATUS.ERROR;
}

function shouldHideDashboardCategory(category, data) {
    if (store.state.assetsLoaded === true && !findAssetForCategory(category)) return true;
    return store.state.generalSettings?.showZeroValuesOnDashboard !== true && getCurrentAggregateValue(data) === 0;
}

function getAssetGroupDescriptors() {
    const assetGroup = (store.state.classificationGroups || [])
        .find(group => normalizeCode(getRecordValue(group, 'Key')) === 'asset-group');
    const assetGroupValues = assetGroup
        ? (Array.isArray(getRecordValue(assetGroup, 'Values')) ? getRecordValue(assetGroup, 'Values') : [])
            .sort((left, right) => (getRecordValue(left, 'DisplayOrder') || 0) - (getRecordValue(right, 'DisplayOrder') || 0))
            .map(value => ({
                key: `value:${getRecordValue(value, 'Id')}`,
                valueId: String(getRecordValue(value, 'Id')),
                valueKey: normalizeCode(getRecordValue(value, 'Key') || getRecordValue(value, 'Code')),
                title: getRecordValue(value, 'DisplayName') || getRecordValue(value, 'Key'),
                color: getRecordValue(value, 'Color') || '#64748b'
            }))
        : [];

    if (assetGroupValues.length === 0) {
        return [
            { key: 'unassigned', valueId: null, title: '', groupName: '', gridId: 'liquid-grid', totalId: 'liquid-total' }
        ];
    }

    const descriptors = assetGroupValues.map((value, index) => ({
        ...value,
        gridId: value.valueKey === 'liquid' ? 'liquid-grid' : value.valueKey === 'illiquid' ? 'illiquid-grid' : `lane-grid-${index}`,
        totalId: value.valueKey === 'liquid' ? 'liquid-total' : value.valueKey === 'illiquid' ? 'illiquid-total' : `lane-total-${index}`
    }));
    descriptors.push({
        key: 'unassigned',
        valueId: null,
        title: 'No asset group',
        groupName: '',
        gridId: `lane-grid-unassigned`,
        totalId: `lane-total-unassigned`
    });
    return descriptors;
}

function getVisibleAssetGroupDescriptors(descriptors, categories) {
    const visibleKeys = new Set();
    (Array.isArray(categories) ? categories : []).forEach(category => {
        getAssetGroupDescriptorsForCategory(category, descriptors)
            .forEach(descriptor => visibleKeys.add(descriptor.key));
    });
    return descriptors.filter(descriptor => visibleKeys.has(descriptor.key));
}

export function getActiveUnclassifiedAssetCount() {
    return (Array.isArray(store.state.assets) ? store.state.assets : [])
        .filter(asset => !asset?.ArchivedAt && isUnclassifiedAsset(asset))
        .length;
}

function isUnclassifiedAsset(asset) {
    if (normalizeCode(getRecordValue(asset, 'AssetKindCode')) === 'unclassified') return true;

    const kindId = getRecordValue(asset, 'AssetKindId');
    const kindGroup = (store.state.classificationGroups || [])
        .find(group => normalizeCode(getRecordValue(group, 'Key')) === 'asset-kind');
    const kind = (getRecordValue(kindGroup, 'Values') || []).find(value =>
        (kindId && String(getRecordValue(value, 'Id')) === String(kindId)) ||
        normalizeCode(getRecordValue(value, 'Key') || getRecordValue(value, 'Code')) === 'unclassified');
    if (normalizeCode(getRecordValue(kind, 'Key') || getRecordValue(kind, 'Code')) === 'unclassified') return true;

    const classifications = getRecordValue(asset, 'Classifications');
    return Array.isArray(classifications) && classifications.some(value =>
        normalizeCode(getRecordValue(value, 'Key') || getRecordValue(value, 'Code')) === 'unclassified');
}

export function renderUnclassifiedAssetBanner(count) {
    const laneSections = document.getElementById('lane-sections');
    if (!laneSections) return;

    if (count <= 1) {
        laneSections.innerHTML = laneSections.innerHTML
            .replace(/<aside id="unclassified-assets-banner"[\s\S]*?<\/aside>/, '');
        return;
    }
    const banner = `<aside id="unclassified-assets-banner" class="dashboard-alert unclassified-assets-banner" role="alert" aria-labelledby="unclassified-assets-banner-title">
        <strong id="unclassified-assets-banner-title">${count} assets are Unclassified</strong>
        <span>Assign each asset an Asset Kind so your dashboard stays organised.</span>
        <a href="#settings">Review Asset Kinds in Settings</a>
    </aside>`;
    laneSections.innerHTML = banner + laneSections.innerHTML;
}

function renderAssetGroupSections(descriptors) {
    const assetGroupSections = document.getElementById('lane-sections');
    if (!assetGroupSections) {
        return new Map(descriptors.map(descriptor => [descriptor.key, document.getElementById(descriptor.gridId)]));
    }

    const existingSections = typeof assetGroupSections.querySelectorAll === 'function'
        ? assetGroupSections.querySelectorAll('[data-asset-group-key]')
        : [];
    existingSections.forEach(section => {
        if (section.open) collapsedAssetGroupKeys.delete(section.dataset.assetGroupKey);
        else collapsedAssetGroupKeys.add(section.dataset.assetGroupKey);
    });

    assetGroupSections.innerHTML = descriptors.map(descriptor => {
        const title = descriptor.title || 'Assets';
        const openAttribute = collapsedAssetGroupKeys.has(descriptor.key) ? '' : ' open';
        const dotColor = safeCssColor(descriptor.color, chartTheme.faint);
        return `<details class="ww-group asset-group-section lane-section dash-group" data-asset-group-key="${escapeHtml(descriptor.key)}"${openAttribute}>
            <summary class="asset-group-summary dash-group-summary">
                <i class="ww-group-dot" style="background: ${dotColor}" aria-hidden="true"></i>
                <span class="ww-group-name">${escapeHtml(title)}<small id="${escapeHtml(descriptor.totalId)}-meta"></small></span>
                <span id="${escapeHtml(descriptor.totalId)}-change" class="dash-group-change ww-num ww-hide-sm obfuscate-val"></span>
                <span id="${escapeHtml(descriptor.totalId)}" class="ww-group-value obfuscate-val lane-total"></span>
                <svg class="ww-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>
            </summary>
            <div class="grid-container dash-cat-list" id="${escapeHtml(descriptor.gridId)}"></div>
        </details>`;
    }).join('');

    const renderedSections = typeof assetGroupSections.querySelectorAll === 'function'
        ? assetGroupSections.querySelectorAll('details[data-asset-group-key]')
        : [];
    renderedSections.forEach(section => {
        section.addEventListener?.('toggle', () => {
            if (section.open) collapsedAssetGroupKeys.delete(section.dataset.assetGroupKey);
            else collapsedAssetGroupKeys.add(section.dataset.assetGroupKey);
        });
    });

    return new Map(descriptors.map(descriptor => [descriptor.key, document.getElementById(descriptor.gridId)]));
}

function findAssetsForCategory(category) {
    const kindId = getRecordValue(category, 'ClassificationValueId') || getRecordValue(category, 'AssetKindId');
    const kindCode = normalizeCode(getRecordValue(category, 'Id') || getRecordValue(category, 'AssetKindCode'));
    return (store.state.assets || []).filter(asset => {
        if (kindId && String(getRecordValue(asset, 'AssetKindId')) === String(kindId)) return true;
        if (kindCode && normalizeCode(getRecordValue(asset, 'AssetKindCode')) === kindCode) return true;
        const classifications = getRecordValue(asset, 'Classifications');
        return kindId && Array.isArray(classifications) && classifications.some(classification =>
            String(getRecordValue(classification, 'Id')) === String(kindId));
    });
}

function findAssetForCategory(category) {
    return findAssetsForCategory(category)[0] || null;
}

function resolveAssetGroupDescriptorForAsset(asset, category, descriptors) {
    const hasExplicitAssetGroup = asset && (
        getRecordValue(asset, 'AssetGroupAssignmentSet') === true ||
        (getRecordValue(asset, 'AssetGroupAssignmentSet') === undefined &&
            Object.prototype.hasOwnProperty.call(asset, 'AssetGroupId')));
    if (hasExplicitAssetGroup) {
        const assetGroupValueId = getRecordValue(asset, 'AssetGroupId');
        if (assetGroupValueId) {
            const mapped = descriptors.find(descriptor => descriptor.valueId === String(assetGroupValueId));
            if (mapped) return mapped;
        }
        return descriptors.find(descriptor => descriptor.key === 'unassigned') || descriptors[descriptors.length - 1];
    }

    return resolveCategoryAssetGroupDescriptor(category, descriptors, asset);
}

function getAssetGroupDescriptorsForCategory(category, descriptors) {
    const assets = findAssetsForCategory(category);
    const candidates = assets.length > 0
        ? assets.map(asset => resolveAssetGroupDescriptorForAsset(asset, category, descriptors))
        : [resolveCategoryAssetGroupDescriptor(category, descriptors)];
    const defaultDescriptor = resolveCategoryAssetGroupDescriptor(category, descriptors);
    if (assets.length > 1 && candidates.length > 1 && defaultDescriptor &&
        !candidates.some(descriptor => descriptor?.key === defaultDescriptor.key)) {
        candidates.push(defaultDescriptor);
    }
    const unique = new Map(candidates
        .filter(Boolean)
        .map(descriptor => [descriptor.key, descriptor]));
    return [...unique.values()];
}

function resolveAssetGroupDescriptor(category, descriptors) {
    const categoryGroups = getAssetGroupDescriptorsForCategory(category, descriptors);
    if (categoryGroups.length === 1) return categoryGroups[0];
    return resolveCategoryAssetGroupDescriptor(category, descriptors);
}

function resolveCategoryAssetGroupDescriptor(category, descriptors, fallbackAsset = null) {

    const assetGroupValueId = getRecordValue(category, 'AssetGroupId') || getRecordValue(category, 'AssetClassValueId');
    if (assetGroupValueId) {
        const mapped = descriptors.find(descriptor => descriptor.valueId === String(assetGroupValueId));
        if (mapped) return mapped;
    }

    const assetGroupValueKey = normalizeCode(
        getRecordValue(category, 'AssetGroupCode') || getRecordValue(category, 'AssetClassValueKey'));
    if (assetGroupValueKey) {
        const mapped = descriptors.find(descriptor => descriptor.valueKey === assetGroupValueKey);
        if (mapped) return mapped;
    }

    const kindId = getRecordValue(category, 'ClassificationValueId') || getRecordValue(category, 'AssetKindId');
    const kindCode = normalizeCode(getRecordValue(category, 'Id') || getRecordValue(category, 'AssetKindCode'));
    const assetKindGroup = (store.state.classificationGroups || [])
        .find(group => normalizeCode(getRecordValue(group, 'Key')) === 'asset-kind');
    const assetKind = (getRecordValue(assetKindGroup, 'Values') || []).find(value =>
        (kindId && String(getRecordValue(value, 'Id')) === String(kindId)) ||
        (kindCode && normalizeCode(getRecordValue(value, 'Key') || getRecordValue(value, 'Code')) === kindCode));
    const mappedKindGroupId = getRecordValue(assetKind, 'AssetGroupId');
    const mappedKindGroupCode = normalizeCode(getRecordValue(assetKind, 'AssetGroupCode'));
    const mapped = descriptors.find(descriptor =>
        (mappedKindGroupId && descriptor.valueId === String(mappedKindGroupId)) ||
        (mappedKindGroupCode && descriptor.valueKey === mappedKindGroupCode));
    if (mapped) return mapped;

    const assetGroupCode = normalizeCode(
        getRecordValue(category, 'AssetGroupCode') || getRecordValue(fallbackAsset, 'AssetGroupCode'));
    if (assetGroupCode) {
        const assetMapped = descriptors.find(descriptor => descriptor.valueKey === assetGroupCode);
        if (assetMapped) return assetMapped;
    }

    if (assetKind) {
        const parentValueId = getRecordValue(assetKind, 'ParentValueId');
        const parentMapped = descriptors.find(descriptor => descriptor.valueId === String(parentValueId));
        if (parentMapped) return parentMapped;
    }

    if (kindId) {
        const assetClassification = getRecordValue(fallbackAsset, 'Classifications');
        const groupClassification = Array.isArray(assetClassification)
            ? assetClassification.find(value => normalizeCode(getRecordValue(value, 'GroupKey')) === 'asset-group')
            : null;
        const classificationMapped = descriptors.find(descriptor =>
            descriptor.valueId === String(getRecordValue(groupClassification, 'Id')) ||
            descriptor.valueKey === normalizeCode(getRecordValue(groupClassification, 'Key')));
        if (classificationMapped) return classificationMapped;
    }

    const unassigned = descriptors.find(descriptor => descriptor.key === 'unassigned');
    if (unassigned) return unassigned;
    return descriptors[descriptors.length - 1];
}

function getAssetDisplayName(asset) {
    return getRecordValue(asset, 'DisplayName') || getRecordValue(asset, 'Name') || '';
}

function findUniqueAssetForBreakdownName(category, name) {
    const normalizedName = normalizeCode(String(name || '').replace(/\s+\(undeployed\)$/i, ''));
    if (!normalizedName) return null;

    const matches = findAssetsForCategory(category).filter(asset =>
        normalizeCode(getAssetDisplayName(asset)) === normalizedName);
    return matches.length === 1 ? matches[0] : null;
}

function splitBreakdownByAssetGroup(breakdown, category, descriptors, fallbackDescriptor) {
    const groups = new Map();
    Object.entries(breakdown || {}).forEach(([name, rawValue]) => {
        const value = Number(rawValue);
        if (!Number.isFinite(value)) return;

        const asset = findUniqueAssetForBreakdownName(category, name);
        const descriptor = asset
            ? resolveAssetGroupDescriptorForAsset(asset, category, descriptors)
            : fallbackDescriptor;
        if (!descriptor) return;

        const group = groups.get(descriptor.key) || { value: 0, breakdown: {} };
        group.value += value;
        group.breakdown[name] = value;
        groups.set(descriptor.key, group);
    });
    return groups;
}

function getInvestmentDetailsForBreakdown(investmentDetails, breakdown) {
    if (!investmentDetails || typeof investmentDetails !== 'object') return investmentDetails;
    const names = new Set(Object.keys(breakdown || {}).map(name => normalizeCode(name.replace(/\s+\(undeployed\)$/i, ''))));
    const matching = Object.entries(investmentDetails)
        .filter(([name]) => names.has(normalizeCode(name.replace(/\s+\(undeployed\)$/i, ''))));
    return matching.length > 0 ? Object.fromEntries(matching) : undefined;
}

function getPropertyDetailsForGroup(propertyDetails, category, descriptor, fallbackDescriptor, descriptors) {
    const properties = Array.isArray(propertyDetails?.Properties) ? propertyDetails.Properties : [];
    if (properties.length === 0) return propertyDetails;

    const assets = findAssetsForCategory(category);
    const selected = properties.filter(property => {
        const asset = assets.find(candidate =>
            String(getRecordValue(candidate, 'Id')) === String(getRecordValue(property, 'Id')));
        const propertyGroup = asset
            ? resolveAssetGroupDescriptorForAsset(asset, category, descriptors)
            : fallbackDescriptor;
        return propertyGroup?.key === descriptor.key;
    });
    const value = selected.reduce((total, property) => total + (Number(property.Value) || 0), 0);
    const mortgage = selected.reduce((total, property) => total + (Number(property.Mortgage) || 0), 0);
    return {
        ...propertyDetails,
        Properties: selected,
        Totals: {
            Value: value,
            Mortgage: mortgage,
            Equity: value - mortgage
        }
    };
}

function getCategoryGroupParts(category, data, descriptors) {
    const history = Array.isArray(data?.Data) ? data.Data : [];
    const groupDescriptors = getAssetGroupDescriptorsForCategory(category, descriptors);
    const fallbackDescriptor = resolveCategoryAssetGroupDescriptor(category, descriptors);
    if (groupDescriptors.length <= 1) {
        const latestPoint = history[history.length - 1];
        return [{
            descriptor: groupDescriptors[0] || fallbackDescriptor,
            history,
            current: data?.Current,
            breakdown: data?.LatestBreakdown || getAggregateBreakdown(latestPoint) || {},
            propertyDetails: data?.PropertyDetails,
            investmentDetails: data?.InvestmentDetails
        }];
    }

    const groupedHistory = new Map(groupDescriptors.map(descriptor => [descriptor.key, []]));
    history.forEach((point, index) => {
        const pointBreakdown = getAggregateBreakdown(point)
            || (index === history.length - 1 && data?.LatestBreakdown ? data.LatestBreakdown : null);
        const grouped = pointBreakdown && Object.keys(pointBreakdown).length > 0
            ? splitBreakdownByAssetGroup(pointBreakdown, category, descriptors, fallbackDescriptor)
            : new Map([[fallbackDescriptor.key, {
                value: Number(point.Value) || 0,
                breakdown: {}
            }]]);
            const sourceValue = Number(point.Value) || 0;
            const sourceInvested = Number(point.Invested) || 0;

        groupDescriptors.forEach(descriptor => {
            const group = grouped.get(descriptor.key);
            const value = group?.value || 0;
                const invested = calculateInvestedShare(sourceValue, sourceInvested, value);
                groupedHistory.get(descriptor.key).push({
                ...point,
                Value: value,
                Invested: Number.isFinite(invested) ? invested : 0,
                Breakdown: group?.breakdown || {}
            });
        });
    });

    const latestBreakdown = data?.LatestBreakdown && Object.keys(data.LatestBreakdown).length > 0
        ? splitBreakdownByAssetGroup(data.LatestBreakdown, category, descriptors, fallbackDescriptor)
        : new Map();

    const currentGroups = data?.Current
        ? splitBreakdownByAssetGroup(data.Current.Breakdown || {}, category, descriptors, fallbackDescriptor)
        : null;

    return groupDescriptors
        .map(descriptor => {
            const partHistory = groupedHistory.get(descriptor.key) || [];
            const partBreakdown = latestBreakdown.get(descriptor.key)?.breakdown
                || partHistory.at(-1)?.Breakdown
                || {};
            return {
                descriptor,
                history: partHistory,
                current: currentGroups ? {
                    ...data.Current,
                    Value: currentGroups.get(descriptor.key)?.value || 0,
                    Invested: calculateInvestedShare(data.Current.Value, data.Current.Invested,
                        currentGroups.get(descriptor.key)?.value || 0),
                    Breakdown: currentGroups.get(descriptor.key)?.breakdown || {}
                } : null,
                breakdown: partBreakdown,
                propertyDetails: getPropertyDetailsForGroup(
                    data?.PropertyDetails,
                    category,
                    descriptor,
                    fallbackDescriptor,
                    descriptors),
                investmentDetails: getInvestmentDetailsForBreakdown(data?.InvestmentDetails, partBreakdown)
            };
        })
        .filter(part => store.state.generalSettings?.showZeroValuesOnDashboard === true
            || Number(part.current?.Value ?? part.history.at(-1)?.Value) !== 0
            || Object.keys(part.breakdown).length > 0);
}

function normalizeCode(value) {
    return String(value || '').trim().toLowerCase();
}

function getRecordValue(record, propertyName) {
    if (!record) return undefined;
    return record[propertyName];
}

function updateGlobalHeader(total, past, contributors, period = store.state.currentPeriod) {
    const totalElement = document.getElementById('global-total');
    totalElement.innerHTML = formatMoneyFigure(total);
    const diff = total - past;
    const perc = past !== 0 ? (diff / past) * 100 : 0;
    const periodPhrase = getDashboardPeriodPhrase(period);

    const deltaEl = document.getElementById('global-delta');
    deltaEl.innerText = `${diff>=0?'+':''}${formatter.format(diff)} (${perc.toFixed(2)}%)`;
    deltaEl.className = `global-delta ${diff < 0 ? 'neg ww-down' : 'ww-up'} obfuscate-val`;
    const periodElement = document.getElementById('global-delta-period');
    if (periodElement) periodElement.innerText = periodPhrase;
    const moversTitle = document.getElementById('dashboard-movers-title');
    if (moversTitle) moversTitle.innerText = `What moved ${periodPhrase}`;

    renderDashboardMovers(contributors, diff);
    renderDashboardAllocation(contributors, total);
}

function renderDashboardMovers(contributors, diff) {
    const explainerEl = document.getElementById('delta-explainer');
    if (!explainerEl) return;
    const movers = contributors
        .flatMap(contributor => contributor.insightChildren?.length ? contributor.insightChildren : [contributor])
        .filter(contributor => Number.isFinite(contributor.delta) && Math.abs(contributor.delta) >= 0.5)
        .sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta))
        .slice(0, DASHBOARD_MOVER_LIMIT);

    if (movers.length === 0 || Math.abs(diff) < 0.005 && movers.every(mover => Math.abs(mover.delta) < 1)) {
        explainerEl.innerHTML = '<p class="dash-movers-empty">No change over this period.</p>';
        return;
    }

    explainerEl.innerHTML = `<ol class="dash-movers-items">${movers.map(mover => {
        const reason = describeDashboardMover(mover);
        return `<li class="dash-mover">
            <span class="dash-mover-name"><i class="ww-sw" style="background: ${safeCssColor(mover.color, chartTheme.accent)}" aria-hidden="true"></i>${escapeHtml(mover.name)}</span>
            <b class="dash-mover-delta ww-num obfuscate-val ${mover.delta < 0 ? 'ww-down' : 'ww-up'}">${escapeHtml(formatSignedMoney(mover.delta, wholePoundFormatter))}</b>
            ${reason ? `<small class="obfuscate-val">${escapeHtml(reason)}</small>` : ''}
        </li>`;
    }).join('')}</ol>`;
}

/** One plain line explaining a mover: the property note, or market vs contributions. */
function describeDashboardMover(mover) {
    if (mover.explanation) return mover.explanation;
    const invested = Number(mover.deltaInvested) || 0;
    if (Math.abs(invested) < 0.5) return '';
    const organic = mover.delta - invested;
    const parts = [];
    if (Math.abs(organic) >= 0.5) parts.push(`Market ${formatSignedMoney(organic, wholePoundFormatter)}`);
    parts.push(`${invested > 0 ? 'Contributions' : 'Withdrawals'} ${formatSignedMoney(invested, wholePoundFormatter)}`);
    return parts.join(' · ');
}

function renderDashboardAllocation(contributors, total) {
    const propBar = document.getElementById('proportion-bar');
    const rowsElement = document.getElementById('dashboard-allocation-rows');
    const sorted = [...contributors]
        .filter(contributor => contributor.currentVal > 0)
        .sort((a, b) => b.currentVal - a.currentVal);

    if (propBar) {
        propBar.innerHTML = '';
        if (total > 0) {
            sorted.forEach(c => {
                const width = (c.currentVal / total) * 100;
                const segment = document.createElement('div');
                segment.className = 'prop-segment';
                segment.style.width = `${width}%`;
                segment.style.backgroundColor = safeCssColor(c.color, chartTheme.accent);
                segment.title = `${c.name}: ${formatter.format(c.currentVal)}`;
                propBar.appendChild(segment);
            });
        }
    }

    if (rowsElement) {
        rowsElement.innerHTML = sorted.map(c => {
            const share = total > 0 ? (c.currentVal / total) * 100 : 0;
            return `<div class="dash-alloc-row">
                <span class="dash-alloc-name"><i class="ww-sw" style="background: ${safeCssColor(c.color, chartTheme.accent)}" aria-hidden="true"></i>${escapeHtml(c.name)}</span>
                <span class="ww-num obfuscate-val">${escapeHtml(wholePoundFormatter.format(c.currentVal))}</span>
                <span class="ww-num dash-alloc-share">${share.toFixed(1)}%</span>
                <span class="ww-num obfuscate-val dash-alloc-change ${c.delta < 0 ? 'ww-down' : 'ww-up'}">${escapeHtml(formatSignedMoney(c.delta, wholePoundFormatter))}</span>
            </div>`;
        }).join('');
    }
}

export function buildPropertyInsightContributors(currentPoint, pastPoint, color) {
    const currentValues = currentPoint?.PropertyValues;
    const pastValues = pastPoint?.PropertyValues;
    if (!currentValues || !pastValues) return [];

    const currentEquity = currentPoint?.Breakdown || {};
    const pastEquity = pastPoint?.Breakdown || {};
    const names = new Set([
        ...Object.keys(currentValues),
        ...Object.keys(pastValues),
        ...Object.keys(currentEquity),
        ...Object.keys(pastEquity)
    ]);
    const contributors = [];
    names.forEach(name => {
        const valueDelta = Number(currentValues[name] || 0) - Number(pastValues[name] || 0);
        const equityDelta = Number(currentEquity[name] || 0) - Number(pastEquity[name] || 0);
        const financingDelta = equityDelta - valueDelta;
        if (Math.abs(valueDelta) >= 0.01) {
            contributors.push({
                name: `${name} value`,
                delta: valueDelta,
                deltaInvested: 0,
                color,
                explanation: 'Change in the property’s gross value.'
            });
        }
        if (Math.abs(financingDelta) >= 0.01) {
            contributors.push({
                name: `${name} equity`,
                delta: financingDelta,
                deltaInvested: 0,
                color: '#e2e8f0',
                explanation: 'Equity gained or released through a change in the linked mortgage balance.'
            });
        }
    });
    return contributors;
}

function getPropertyField(property, name, fallback = 0) {
    return property?.[name] ?? property?.[name.charAt(0).toLowerCase() + name.slice(1)] ?? fallback;
}

function getPropertyEntries(propertyDetails) {
    const rawProperties = Array.isArray(propertyDetails?.Properties)
        ? propertyDetails.Properties
        : propertyDetails?.Name
            ? [propertyDetails]
            : [];
    return rawProperties.slice().sort((a, b) =>
        String(getPropertyField(a, 'Name', 'Property')).localeCompare(String(getPropertyField(b, 'Name', 'Property'))));
}

function renderDashboardEntryAction({ categoryId, name = '', value = null, mortgage = null, entryId = '' }) {
    const hasValue = value !== null && value !== undefined;
    const hasMortgage = mortgage !== null && mortgage !== undefined;
    const entryLabel = name ? `Add entry for ${name}` : 'Add entry';
    return `<button type="button" class="property-action-btn asset-entry-action" data-dashboard-action="entry" data-category-id="${escapeHtml(categoryId)}" data-entry-name="${escapeHtml(name)}" data-entry-id="${escapeHtml(entryId)}" data-entry-value="${hasValue ? Number(value) : ''}"${hasMortgage ? ` data-entry-mortgage="${Number(mortgage)}"` : ''} aria-label="${escapeHtml(entryLabel)}" title="Add entry">Add entry</button>`;
}

function renderDashboardArchiveAction({ action, name, idAttribute, id, categoryId = '', propertyName = '', icon = false, className = '' }) {
    const identifier = idAttribute
        ? ` ${idAttribute}="${escapeHtml(id || '')}"`
        : '';
    const category = categoryId
        ? ` data-category-id="${escapeHtml(categoryId)}"`
        : '';
    const property = propertyName
        ? ` data-property-name="${escapeHtml(propertyName)}"`
        : '';
    const label = `Archive ${name || 'asset'}`;
    void icon;
    return `<button type="button" class="asset-archive-action is-danger${className ? ` ${className}` : ''}" role="menuitem" data-dashboard-action="${escapeHtml(action)}"${identifier}${category}${property} data-asset-name="${escapeHtml(name || '')}" aria-label="${escapeHtml(label)}">Archive</button>`;
}

/**
 * Row actions: a quiet visible "Add entry" (hidden on phones) and a ⋯ menu
 * holding Add entry and the destructive Archive, so archive is never one
 * stray tap away.
 */
function renderDashboardRowActions({ name, entry, archive }) {
    const menuEntry = entry.replace('class="property-action-btn asset-entry-action"', 'class="asset-entry-action dash-menu-entry" role="menuitem"');
    return `<span class="dash-row-actions">
        ${entry}
        <details class="ww-menu dash-row-menu">
            <summary aria-label="${escapeHtml(`More actions for ${name || 'asset'}`)}" title="More actions">⋯</summary>
            <div class="ww-menu-list" role="menu">
                ${menuEntry}
                <hr>
                ${archive}
            </div>
        </details>
    </span>`;
}

function renderPropertyPanel(propertyDetails) {
    const properties = getPropertyEntries(propertyDetails);

    if (properties.length === 0) {
        return '<div class="property-empty-state">No properties added yet.</div>';
    }

    let html = `
        <div class="property-table dash-property-table" role="table" aria-label="Properties">
            <div class="property-table-row property-table-header" role="row">
                <span role="columnheader">Property</span>
                <span role="columnheader">Value</span>
                <span role="columnheader">Mortgage</span>
                <span role="columnheader" class="dash-col-secondary">Loan to value</span>
                <span role="columnheader">Equity</span>
                <span role="columnheader" aria-label="Actions"></span>
            </div>`;

    for (const property of properties) {
        const id = getPropertyField(property, 'Id', '');
        const name = getPropertyField(property, 'Name', 'Property');
        const value = Number(getPropertyField(property, 'Value', 0));
        const mortgage = Number(getPropertyField(property, 'Mortgage', 0));
        const equity = Number(getPropertyField(property, 'Equity', value - mortgage));
        const loanToValue = value > 0 ? Math.max(0, Math.min(100, (mortgage / value) * 100)) : 0;

        html += `
            <div class="property-table-row" role="row">
                <span class="property-name" role="cell" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
                <span class="property-number obfuscate-val" role="cell">${formatter.format(value)}</span>
                <span class="property-number ww-down obfuscate-val" role="cell">${mortgage > 0 ? '−' : ''}${formatter.format(mortgage)}</span>
                <span class="property-number dash-col-secondary obfuscate-val" role="cell"><span class="dash-ltv" aria-hidden="true"><i style="width: ${loanToValue.toFixed(1)}%"></i></span>${loanToValue.toFixed(1)}%</span>
                <span class="property-number dash-equity obfuscate-val" role="cell">${formatter.format(equity)}</span>
                <span class="property-actions" role="cell">
                    ${renderDashboardRowActions({
                        name,
                        entry: renderDashboardEntryAction({ categoryId: 'property', name, value, mortgage, entryId: id }),
                        archive: renderDashboardArchiveAction({ action: 'archive-property', name, idAttribute: 'data-property-id', id, propertyName: name, className: 'property-archive-btn' })
                    })}
                </span>
            </div>`;
    }

    html += `
        </div>`;

    return html;
}

function renderCard(cat, currentVal, pastVal, delta, history, breakdown, lastSync, isManual, propertyDetails, investmentDetails, selectedPeriod, container, renderKey = cat.Id) {
    if (!container) return;
    const chartKey = String(renderKey || cat.Id).replace(/[^a-zA-Z0-9_-]/g, '-');
    
    let freshClass = 'fresh-good';
    if (lastSync) {
        const hoursAgo = (new Date() - lastSync) / (1000 * 60 * 60);
        if (isManual) {
            if (hoursAgo > 24 * 30) freshClass = 'fresh-bad';
            else if (hoursAgo > 24 * 14) freshClass = 'fresh-warn';
        } else {
            if (hoursAgo > 72) freshClass = 'fresh-bad';
            else if (hoursAgo > 24) freshClass = 'fresh-warn';
        }
    } else {
        freshClass = 'fresh-bad';
    }

    const breakdownEntries = breakdown && typeof breakdown === 'object' ? breakdown : {};
    const propertyEntries = getPropertyEntries(propertyDetails);
    const showSparklines = store.state.generalSettings?.showSparklines !== false;
    const chartHistory = aggregateAssetCardHistory(history, selectedPeriod);
    const isPropertyCard = normalizeCode(cat.Id) === 'property';

    let breakdownHtml = '<div class="breakdown-list">';
    
    let undeployedFunds = 0;
    if (breakdownEntries) {
        Object.keys(breakdownEntries).forEach(name => {
            if (name.toLowerCase().includes('(undeployed)') && breakdownEntries[name] > 0) {
                undeployedFunds += breakdownEntries[name];
            }
        });
    }

    if (undeployedFunds > 0) {
        breakdownHtml += `
            <div class="dash-notice" role="note">
                <svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="2" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                <span><strong>Uninvested cash</strong> <span class="obfuscate-val">${formatter.format(undeployedFunds)}</span> is sitting undeployed in this account.</span>
            </div>`;
    }

    if (cat.Id === 'property') {
        breakdownHtml += renderPropertyPanel(propertyDetails);
    } else {
        Object.keys(breakdownEntries).forEach(name => {
            const val = breakdownEntries[name];
            if (store.state.generalSettings?.showZeroValuesOnDashboard !== true && Number(val) === 0) {
                return;
            }
            const assetHistory = getBreakdownHistory(history, name);
            const sparkline = showSparklines
                ? renderSparkline(assetHistory, cat.Color, `${name} trend`)
                : '';
            const childAssetId = findDashboardAssetId(cat, name);
            const archiveChild = renderDashboardArchiveAction({
                action: 'archive-child',
                name,
                idAttribute: 'data-asset-id',
                id: childAssetId,
                categoryId: cat.Id,
                className: 'breakdown-archive-btn'
            });
            const rowChange = assetHistory.length > 1 ? Number(val) - assetHistory[0] : null;
            const changeHtml = rowChange === null || !Number.isFinite(rowChange)
                ? '<span class="breakdown-change"></span>'
                : `<span class="breakdown-change ww-num obfuscate-val ${rowChange < 0 ? 'ww-down' : 'ww-up'}">${escapeHtml(formatSignedMoney(rowChange, wholePoundFormatter))}</span>`;
            breakdownHtml += `
                <div class="breakdown-item${showSparklines ? '' : ' no-sparkline'}">
                    <span class="breakdown-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
                    <span class="breakdown-val obfuscate-val">${formatter.format(val)}</span>
                    ${sparkline}
                    ${changeHtml}
                    ${renderDashboardRowActions({
                        name,
                        entry: renderDashboardEntryAction({ categoryId: cat.Id, name, value: val }),
                        archive: archiveChild
                    })}
                </div>`;
        });
        
        if (cat.Id === 'investments' && investmentDetails) {
            let allPositions = {};
            Object.values(investmentDetails).forEach(accPositions => {
                accPositions.forEach(p => {
                    const name = p.name || p.Name || p.ticker || p.Ticker;
                    const v = p.currentValue || p.CurrentValue;
                    if (!allPositions[name]) allPositions[name] = { ticker: name, value: 0 };
                    allPositions[name].value += v;
                });
            });
            window.investmentXrayData = Object.values(allPositions).sort((a,b) => b.value - a.value);
            
            breakdownHtml += `
                <div class="xray-container dash-xray">
                    <div class="dash-xray-title">Portfolio X-ray</div>
                    <div class="dash-xray-body">
                        <div class="dash-xray-chart">
                            <canvas id="xray-chart" role="img" aria-label="Investment portfolio composition"></canvas>
                        </div>
                        <div id="xray-legend" class="dash-xray-legend"></div>
                    </div>
                </div>`;
        }
    }
    breakdownHtml += '</div>';

    const safeDelta = Number.isFinite(delta) ? delta : 0;
    const safePastVal = Number.isFinite(pastVal) ? pastVal : 0;
    const calculatedPercentage = safePastVal !== 0 ? (safeDelta / safePastVal) * 100 : 0;
    const deltaPercentage = Number.isFinite(calculatedPercentage) ? calculatedPercentage : 0;
    const deltaSign = safeDelta >= 0 ? '+' : '';
    const displayLabel = cat.Id === 'property' ? 'Properties' : String(cat.Label || cat.Id || 'Assets');
    const cardColor = safeCssColor(cat.Color, chartTheme.accent);
    const lastSyncLabel = `Last Synced: ${lastSync ? lastSync.toLocaleString() : 'Never'}`;
    const addLabel = `Add ${getDashboardAssetName(cat)}`;
    const cardActions = `
        <div class="card-header-actions dashboard-card-actions" data-dashboard-card-actions>
            <button type="button" class="property-action-btn asset-entry-action card-entry-btn" data-dashboard-action="entry" data-category-id="${escapeHtml(cat.Id)}" data-entry-name="" data-entry-value="" aria-label="${escapeHtml(addLabel)}" title="${escapeHtml(addLabel)}">${escapeHtml(addLabel)}</button>
        </div>`;
    const headerLayout = "grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: 'heading actions';";

    const cardHtml = `
        <div class="card glass-panel dash-cat" data-cat="${escapeHtml(cat.Id)}" style="--cat-color: ${cardColor}">
            <div class="card-header dashboard-card-header${showSparklines ? '' : ' no-sparkline'}" data-dashboard-card-header style="${headerLayout}">
                <div class="card-heading">
                    <span class="card-label">
                        ${escapeHtml(displayLabel)}
                        <div class="freshness-badge ${freshClass}" title="${escapeHtml(lastSyncLabel)}"></div>
                    </span>
                    <div class="card-delta ${safeDelta < 0 ? 'neg' : ''} obfuscate-val">${deltaSign}${formatter.format(safeDelta)} (${deltaPercentage.toFixed(2)}%)</div>
                </div>
                ${cardActions}
            </div>
            <div class="card-overview${showSparklines ? '' : ' no-chart'}">
                <div class="card-value obfuscate-val">${formatter.format(currentVal)}</div>
                ${showSparklines ? `<div class="mini-chart-container" aria-label="${escapeHtml(displayLabel)} trend"><canvas id="chart-${escapeHtml(chartKey)}" role="img" aria-label="${escapeHtml(displayLabel)} trend"></canvas></div>` : ''}
            </div>
            ${showSparklines ? `<details class="chart-data-alternative" data-dashboard-chart-data><summary>View ${escapeHtml(displayLabel)} trend data</summary></details>` : ''}
            ${breakdownHtml}
        </div>
    `;
    
    container.innerHTML += cardHtml;
    const renderedCard = container.lastElementChild;
    const accessibleHeaders = isPropertyCard
        ? [{ key: 'date', label: 'Date' }, { key: 'grossValue', label: 'Property value' }, { key: 'equity', label: 'Equity' }, { key: 'mortgage', label: 'Mortgage value' }]
        : [{ key: 'date', label: 'Date' }, { key: 'value', label: 'Value' }];
    renderAccessibleChartData(renderedCard?.querySelector?.('[data-dashboard-chart-data]'), {
        summary: `View ${displayLabel} trend data`,
        headers: accessibleHeaders,
        rows: chartHistory.map(point => ({
            date: point?.Time,
            value: Number(point?.Value ?? 0),
            grossValue: Number(point?.GrossValue ?? point?.Value ?? 0),
            equity: Number(point?.Equity ?? point?.Value ?? 0),
            mortgage: getPropertyMortgageValue(point)
        })),
        formatCell: (row, key) => key === 'date'
            ? formatDashboardTooltipTitle(row.date, selectedPeriod)
            : (globalThis.window?.isObfuscated ? '£***' : formatter.format(row[key]))
    });

    setTimeout(() => {
        const ctx = document.getElementById(`chart-${chartKey}`);
        if (!ctx || store.state.generalSettings?.showSparklines === false) return;
        if(charts[chartKey]) charts[chartKey].destroy();
        charts[chartKey] = new Chart(ctx, {
            type: 'line',
            data: {
                labels: chartHistory.map(h => h.Time),
                datasets: buildAssetCardChartSeries(cat.Id, chartHistory, cardColor)
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                plugins: { 
                    legend: {
                        display: isPropertyCard,
                        align: 'end',
                        labels: { color: chartTheme.muted, usePointStyle: true, pointStyle: 'line', boxWidth: 18, boxHeight: 2, font: { size: 11 } }
                    },
                    tooltip: themedTooltip({
                        enabled: true,
                        displayColors: false,
                        callbacks: {
                            title: contexts => formatDashboardTooltipTitle(
                                chartHistory[contexts[0]?.dataIndex]?.Time,
                                selectedPeriod),
                            label: function(context) {
                                if (window.isObfuscated) return `${context.dataset.label || 'Total'}: £***`;
                                if (isPropertyCard) return `${context.dataset.label}: ${formatter.format(context.raw)}`;
                                const dataPoint = chartHistory[context.dataIndex];
                                let lines = [`Total: ${formatter.format(context.raw)}`];
                                if (dataPoint && dataPoint.Breakdown) {
                                    lines.push('------------------------');
                                    Object.keys(dataPoint.Breakdown).forEach(k => {
                                        lines.push(`${k}: ${formatter.format(dataPoint.Breakdown[k])}`);
                                    });
                                }
                                return lines;
                            }
                        }
                    })
                },
                scales: { x: { display: false }, y: { display: false } }
            }
        });
    }, 0);
}

function getPropertyMortgageValue(point) {
    return Number(point?.GrossValue ?? point?.Value ?? 0)
        - Number(point?.Equity ?? point?.Value ?? 0);
}

export function buildAssetCardChartSeries(categoryId, history, cardColor) {
    const points = Array.isArray(history) ? history : [];
    const common = {
        borderWidth: 2,
        backgroundColor: 'transparent',
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0.4
    };
    if (normalizeCode(categoryId) === 'property') {
        return [
            {
                ...common,
                label: 'Property value',
                data: points.map(point => Number(point?.GrossValue ?? point?.Value ?? 0)),
                borderColor: cardColor
            },
            {
                ...common,
                label: 'Equity',
                data: points.map(point => Number(point?.Equity ?? point?.Value ?? 0)),
                borderColor: chartTheme.ink
            },
            {
                ...common,
                label: 'Mortgage value',
                data: points.map(getPropertyMortgageValue),
                borderColor: chartTheme.down
            }
        ];
    }
    return [{
        ...common,
        label: 'Total',
        data: points.map(point => Number(point?.Value ?? 0)),
        borderColor: cardColor
    }];
}

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

export function formatDashboardTooltipTitle(value, period = store.state.currentPeriod) {
    if (!value) return '';
    const date = parseDashboardDate(value);
    if (Number.isNaN(date.getTime())) return String(value);

    if (normalizePeriod(period) === '1D') {
        return formatDashboardHourlyInterval(date);
    }

    return new Intl.DateTimeFormat('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
    }).format(date);
}

function parseDashboardDate(value) {
    if (value instanceof Date) return new Date(value.getTime());
    const text = String(value);
    const localDateValue = text.includes('T')
        ? text.replace(/\.(\d{3})\d+/, '.$1')
        : `${text}T00:00:00`;
    return new Date(localDateValue);
}

function formatDashboardHourlyInterval(start) {
    const formatOptions = {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    };
    const timeFormatter = new Intl.DateTimeFormat(undefined, formatOptions);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const startLabel = timeFormatter.format(start);
    const endLabel = timeFormatter.format(end);

    if (startLabel !== endLabel) return `${startLabel}\u2013${endLabel}`;

    const zoneFormatter = new Intl.DateTimeFormat(undefined, {
        ...formatOptions,
        timeZoneName: 'short'
    });
    return `${zoneFormatter.format(start)}\u2013${zoneFormatter.format(end)}`;
}

/**
 * Keeps dashboard asset charts readable at every range without changing the
 * denser History-page timeline. Short ranges retain daily closes; longer
 * ranges use progressively wider closing buckets, preferring a real provider
 * or manual observation over a carried-forward point within each bucket.
 */
export function aggregateAssetCardHistory(history, period = '1M') {
    const points = (Array.isArray(history) ? history : [])
        .map((point, index) => ({ point, index, timestamp: Date.parse(point?.Time) }))
        .filter(item => Number.isFinite(item.timestamp) && Number.isFinite(Number(item.point?.Value)))
        .sort((left, right) => left.timestamp - right.timestamp || left.index - right.index);

    if (points.length <= 2) return points.map(item => item.point);

    const normalizedPeriod = normalizePeriod(period);
    const spanDays = Math.max(1, Math.ceil((points.at(-1).timestamp - points[0].timestamp) / DAY_IN_MILLISECONDS));
    const bucketDays = normalizedPeriod === '3M'
        ? 2
        : normalizedPeriod === 'YTD' || normalizedPeriod === '1Y'
            ? 7
            : normalizedPeriod === 'MAX'
                ? Math.max(1, Math.ceil(spanDays / 90))
                : 1;

    if (bucketDays === 1) return points.map(item => item.point);

    const origin = points[0].timestamp;
    const buckets = new Map();
    for (const item of points) {
        const bucket = Math.floor((item.timestamp - origin) / (bucketDays * DAY_IN_MILLISECONDS));
        const current = buckets.get(bucket);
        if (!current || item.point?.HasObservation === true || current.point?.HasObservation !== true) {
            buckets.set(bucket, item);
        }
    }

    const aggregated = [...buckets.values()]
        .sort((left, right) => left.timestamp - right.timestamp)
        .map(item => item.point);
    const lastPoint = points.at(-1).point;
    if (aggregated.at(-1) !== lastPoint) aggregated.push(lastPoint);
    return aggregated;
}

export function getDashboardAssetName(category) {
    const categoryId = String(getRecordValue(category, 'Id') || '').toLowerCase();
    const configuredName = String(
        getRecordValue(category, 'SingularName') ||
        getRecordValue(category, 'ActionName') ||
        '').trim();
    if (configuredName) return configuredName;

    const label = String(getRecordValue(category, 'Label') || categoryId || 'Asset').trim();
    return pluralize.singular(label) || label;
}

function findDashboardAssetId(category, name) {
    const categoryValueId = getRecordValue(category, 'ClassificationValueId');
    const normalizedName = String(name || '').trim().toLowerCase();
    if (!normalizedName) return '';

    const matchingAsset = (store.state.assets || []).find(asset => {
        const assetName = String(getRecordValue(asset, 'DisplayName') || getRecordValue(asset, 'Name') || '').trim().toLowerCase();
        if (assetName !== normalizedName) return false;

        if (!categoryValueId) return true;
        const classifications = getRecordValue(asset, 'Classifications');
        return Array.isArray(classifications) && classifications.some(classification =>
            String(getRecordValue(classification, 'Id')) === String(categoryValueId));
    });

    return String(getRecordValue(matchingAsset, 'Id') || '');
}

async function resolveDashboardAssetId(categoryId, name) {
    if (!categoryId || !name) return '';

    const category = (store.state.CATEGORIES || []).find(candidate =>
        String(getRecordValue(candidate, 'Id') || '').toLowerCase() === String(categoryId).toLowerCase());
    const categoryValueId = getRecordValue(category, 'ClassificationValueId');
    const url = categoryValueId
        ? `${API_BASE_URL}/assets?classificationValueId=${encodeURIComponent(categoryValueId)}`
        : `${API_BASE_URL}/wealth/${encodeURIComponent(categoryId)}/names`;
    const assets = await fetchCached(url, null, { ttlMs: 30 * 60 * 1000, tags: ['catalogue'] });
    if (!Array.isArray(assets)) return '';

    const normalizedName = String(name).trim().toLowerCase();
    const matchingAsset = assets.find(asset =>
        String(getRecordValue(asset, 'DisplayName') || getRecordValue(asset, 'Name') || '').trim().toLowerCase() === normalizedName);
    return String(getRecordValue(matchingAsset, 'Id') || '');
}

function destroyDashboardCharts() {
    Object.values(charts).forEach(chart => chart?.destroy?.());
    charts = {};
    if (netWorthChartInstance) {
        netWorthChartInstance.destroy?.();
        netWorthChartInstance = null;
    }
    if (xrayChartInstance) {
        xrayChartInstance.destroy();
        xrayChartInstance = null;
    }
}

function getBreakdownHistory(history, name) {
    return (Array.isArray(history) ? history : [])
        .map(point => {
            const pointBreakdown = point?.Breakdown || point?.breakdown || {};
            const value = pointBreakdown[name] ?? pointBreakdown[String(name)];
            return Number.isFinite(Number(value)) ? Number(value) : 0;
        });
}

function renderSparkline(values, color, label) {
    if (!Array.isArray(values) || values.length < 2) return '';
    const width = 88;
    const height = 24;
    const padding = 2;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = max - min || 1;
    const points = values.map((value, index) => {
        const x = values.length === 1 ? width / 2 : (index / (values.length - 1)) * (width - padding * 2) + padding;
        const y = height - padding - ((value - min) / range) * (height - padding * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<svg class="breakdown-sparkline" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(label)}" preserveAspectRatio="none"><polyline points="${points}" fill="none" stroke="${safeCssColor(color, chartTheme.accent)}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></polyline></svg>`;
}

function renderXrayChart() {
    if (!window.investmentXrayData || window.investmentXrayData.length === 0) return;
    
    const ctx = document.getElementById('xray-chart');
    if (!ctx) return;

    if (xrayChartInstance) {
        xrayChartInstance.destroy();
    }

    const data = window.investmentXrayData.slice(0, 7);
    const otherVal = window.investmentXrayData.slice(7).reduce((sum, p) => sum + p.value, 0);
    
    const fullLabels = data.map(d => d.ticker);
    const values = data.map(d => d.value);
    
    if (otherVal > 0) {
        fullLabels.push('Other');
        values.push(otherVal);
    }
    
    const colors = [...chartTheme.categorical, '#7f8ea3', chartTheme.faint];
    const totalValue = values.reduce((sum, value) => sum + (Number(value) || 0), 0);

    xrayChartInstance = new Chart(ctx, {
        type: 'doughnut',
        data: {
            labels: fullLabels,
            datasets: [{
                data: values,
                backgroundColor: colors.slice(0, fullLabels.length),
                borderColor: chartTheme.surface,
                borderWidth: 2,
                hoverOffset: 4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: '72%',
            plugins: {
                legend: { display: false },
                tooltip: {
                    ...themedTooltip(),
                    callbacks: {
                        label: function(context) {
                            if (window.isObfuscated) return ` ${context.label}: £***`;
                            return ` ${context.label}: ${formatter.format(context.raw)}`;
                        }
                    }
                }
            }
        }
    });

    const legendContainer = document.getElementById('xray-legend');
    if (legendContainer) {
        let legendHtml = '';
        fullLabels.forEach((label, i) => {
            const color = colors[i % colors.length];
            const value = values[i];
            const share = totalValue > 0 ? (Number(value) || 0) / totalValue * 100 : 0;
            legendHtml += `
                <div class="dash-xray-item" title="${escapeHtml(label)}">
                    <i class="ww-sw" style="background: ${safeCssColor(color)}" aria-hidden="true"></i>
                    <span class="dash-xray-name">${escapeHtml(label)}</span>
                    <span class="ww-num dash-xray-share">${share.toFixed(1)}%</span>
                </div>
            `;
        });
        legendContainer.innerHTML = legendHtml;
    }
}

// --- v2 dashboard helpers ---

const DASHBOARD_READY_SECTION_IDS = Object.freeze(['dashboard-trend', 'dashboard-insights', 'dashboard-holdings']);
const DASHBOARD_MOVER_LIMIT = 5;
const DASHBOARD_PERIOD_PHRASES = Object.freeze({
    '1D': 'today',
    '1W': 'this week',
    '1M': 'this month',
    '3M': 'over 3 months',
    YTD: 'year to date',
    MAX: 'all time'
});
const wholePoundFormatter = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 0 });
const compactPoundFormatter = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', notation: 'compact', maximumFractionDigits: 1 });

export function getDashboardPeriodPhrase(period) {
    return DASHBOARD_PERIOD_PHRASES[normalizePeriod(period)] || 'this period';
}

/** Headline figure with the pence de-emphasised so the pounds read first. */
export function formatMoneyFigure(value) {
    const text = formatter.format(Number.isFinite(Number(value)) ? Number(value) : 0);
    const decimalIndex = text.lastIndexOf('.');
    if (decimalIndex < 0) return escapeHtml(text);
    return `${escapeHtml(text.slice(0, decimalIndex))}<small>${escapeHtml(text.slice(decimalIndex))}</small>`;
}

function formatSignedMoney(value, numberFormatter = formatter) {
    const number = Number(value) || 0;
    return `${number >= 0 ? '+' : '−'}${numberFormatter.format(Math.abs(number))}`;
}

function formatSignedPercent(value) {
    const number = Number.isFinite(Number(value)) ? Number(value) : 0;
    return `${number >= 0 ? '+' : '−'}${Math.abs(number).toFixed(1)}%`;
}

function countDashboardHoldings(category, part) {
    if (normalizeCode(category?.Id) === 'property') return getPropertyEntries(part?.propertyDetails).length;
    const showZero = store.state.generalSettings?.showZeroValuesOnDashboard === true;
    return Object.entries(part?.breakdown || {})
        .filter(([, value]) => showZero || Number(value) !== 0)
        .length;
}

function renderAssetGroupMeta(descriptor, { total, past, count }) {
    const metaElement = document.getElementById(`${descriptor.totalId}-meta`);
    if (metaElement) metaElement.innerText = count > 0 ? `${count} ${pluralize('holding', count)}` : '';

    const changeElement = document.getElementById(`${descriptor.totalId}-change`);
    if (!changeElement) return;
    const delta = total - past;
    const percentage = past !== 0 ? (delta / past) * 100 : 0;
    changeElement.innerText = `${formatSignedMoney(delta, wholePoundFormatter)} · ${formatSignedPercent(percentage)}`;
    changeElement.className = `dash-group-change ww-num ww-hide-sm obfuscate-val ${delta < 0 ? 'ww-down' : 'ww-up'}`;
}

export function formatRelativeSyncTime(date, now = new Date()) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return 'Never synced';
    const minutes = Math.max(0, Math.round((now - date) / 60000));
    if (minutes < 1) return 'Synced just now';
    if (minutes < 60) return `Synced ${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `Synced ${hours} ${pluralize('hour', hours)} ago`;
    const days = Math.round(hours / 24);
    return `Synced ${days} ${pluralize('day', days)} ago`;
}

function renderDashboardSyncStatus(latestSync) {
    const element = document.getElementById('dashboard-sync-status');
    if (!element) return;
    if (!latestSync) {
        element.hidden = true;
        return;
    }
    const hoursAgo = (Date.now() - latestSync.getTime()) / (60 * 60 * 1000);
    element.innerText = formatRelativeSyncTime(latestSync);
    element.title = `Latest sync: ${latestSync.toLocaleString()}`;
    element.className = `ww-fresh dash-sync-status${hoursAgo > 72 ? ' is-old' : hoursAgo > 24 ? ' is-stale' : ''}`;
    element.hidden = false;
}

/**
 * Net worth over the selected range. Categories report on their own
 * timestamps (market hours, manual entries), so each one is carried forward
 * across the union of timestamps rather than summed point-by-point, which
 * would show false dips where a category has no point.
 */
export function buildNetWorthSeries(results) {
    const series = (Array.isArray(results) ? results : []).map(({ cat, data }) => {
        const points = [...(Array.isArray(data?.Data) ? data.Data : [])];
        if (data?.Current?.Time && Number.isFinite(Number(data.Current.Value))) points.push(data.Current);
        const byTime = new Map();
        points.forEach(point => {
            const timestamp = Date.parse(point?.Time);
            const value = Number(point?.Value);
            if (Number.isFinite(timestamp) && Number.isFinite(value)) byTime.set(point.Time, { time: point.Time, timestamp, value });
        });
        return {
            label: String(cat?.Label || cat?.Id || 'Assets'),
            color: safeCssColor(cat?.Color, chartTheme.accent),
            points: [...byTime.values()].sort((left, right) => left.timestamp - right.timestamp)
        };
    }).filter(item => item.points.length > 0);

    const timeline = new Map();
    series.forEach(item => item.points.forEach(point => {
        if (!timeline.has(point.time)) timeline.set(point.time, point.timestamp);
    }));
    const times = [...timeline.entries()].sort((left, right) => left[1] - right[1]);
    const cursors = series.map(() => 0);
    const rows = times.map(([time, timestamp]) => {
        const values = series.map((item, index) => {
            while (cursors[index] + 1 < item.points.length && item.points[cursors[index] + 1].timestamp <= timestamp) {
                cursors[index] += 1;
            }
            const point = item.points[cursors[index]];
            // Before a category's first point, use that first value so it is
            // not read as a drop to zero.
            return point.value;
        });
        return { time, values, total: values.reduce((sum, value) => sum + value, 0) };
    });
    return { series: series.map(({ label, color }) => ({ label, color })), rows };
}

function renderNetWorthChart(results, period) {
    const canvas = document.getElementById('net-worth-chart');
    const dataTarget = document.getElementById('net-worth-chart-data');
    if (netWorthChartInstance) {
        netWorthChartInstance.destroy?.();
        netWorthChartInstance = null;
    }

    const { series, rows: rawRows } = buildNetWorthSeries(results);
    const sampled = aggregateAssetCardHistory(
        rawRows.map(row => ({ Time: row.time, Value: row.total, HasObservation: true, row })),
        period);
    const rows = sampled.map(point => point.row).filter(Boolean);

    renderAccessibleChartData(dataTarget, {
        summary: 'View net worth data',
        headers: [
            { key: 'date', label: 'Date' },
            ...series.map((item, index) => ({ key: `s${index}`, label: item.label })),
            { key: 'total', label: 'Net worth' }
        ],
        rows: rows.map(row => ({
            date: row.time,
            total: row.total,
            ...Object.fromEntries(row.values.map((value, index) => [`s${index}`, value]))
        })),
        formatCell: (row, key) => key === 'date'
            ? formatDashboardTooltipTitle(row.date, period)
            : (globalThis.window?.isObfuscated ? '£***' : formatter.format(row[key]))
    });

    if (!canvas || typeof Chart === 'undefined' || rows.length === 0) return;
    const startValue = rows[0].total;
    const isDay = normalizePeriod(period) === '1D';
    const axisLabel = time => {
        const date = parseDashboardDate(time);
        if (Number.isNaN(date.getTime())) return String(time);
        return isDay
            ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
            : new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(date);
    };

    netWorthChartInstance = new Chart(canvas, {
        type: 'line',
        data: {
            labels: rows.map(row => row.time),
            datasets: [
                {
                    label: 'Net worth',
                    data: rows.map(row => row.total),
                    borderColor: chartTheme.accent,
                    borderWidth: 2.25,
                    pointRadius: 0,
                    pointHoverRadius: 4,
                    pointHoverBackgroundColor: chartTheme.accent,
                    pointHoverBorderColor: chartTheme.bg,
                    pointHoverBorderWidth: 2,
                    tension: 0.25,
                    fill: 'start',
                    backgroundColor: context => {
                        const area = context.chart?.chartArea;
                        const ctx = context.chart?.ctx;
                        if (!area || !ctx?.createLinearGradient) return chartTheme.accentFill;
                        const gradient = ctx.createLinearGradient(0, area.top, 0, area.bottom);
                        gradient.addColorStop(0, 'rgba(79, 209, 197, 0.26)');
                        gradient.addColorStop(1, 'rgba(79, 209, 197, 0)');
                        return gradient;
                    }
                },
                {
                    label: 'Start of range',
                    data: rows.map(() => startValue),
                    borderColor: chartTheme.muted,
                    borderWidth: 1,
                    borderDash: [2, 4],
                    pointRadius: 0,
                    pointHoverRadius: 0,
                    fill: false
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { display: false },
                datalabels: { display: false },
                tooltip: themedTooltip({
                    filter: item => item.datasetIndex === 0,
                    displayColors: false,
                    callbacks: {
                        title: contexts => formatDashboardTooltipTitle(rows[contexts[0]?.dataIndex]?.time, period),
                        label: context => {
                            const row = rows[context.dataIndex];
                            if (!row) return '';
                            return series
                                .map((item, index) => ({ label: item.label, value: row.values[index] }))
                                .sort((left, right) => right.value - left.value)
                                .map(item => `${item.label}: ${window.isObfuscated ? '£***' : formatter.format(item.value)}`);
                        },
                        footer: contexts => {
                            const row = rows[contexts[0]?.dataIndex];
                            return row ? `Net worth: ${window.isObfuscated ? '£***' : formatter.format(row.total)}` : '';
                        }
                    }
                })
            },
            scales: {
                x: themedScale({
                    grid: { display: false },
                    ticks: {
                        color: chartTheme.faint,
                        maxRotation: 0,
                        autoSkip: true,
                        maxTicksLimit: 6,
                        font: { family: chartTheme.fontFamily, size: 12 },
                        callback: (value, index) => axisLabel(rows[index]?.time)
                    }
                }),
                y: themedScale({
                    grace: '12%',
                    ticks: {
                        color: chartTheme.faint,
                        padding: 8,
                        maxTicksLimit: 5,
                        font: { family: chartTheme.fontFamily, size: 12 },
                        callback: value => (window.isObfuscated ? '' : compactPoundFormatter.format(value))
                    }
                })
            }
        }
    });
}

// Make accessible to inline handlers
window.forceSync = forceSync;
