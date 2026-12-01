import { store } from '../store/store.js';
import { fetchFreshStrict, API_BASE_URL } from '../api/apiClient.js';
import { setPageLoading } from '../components/PageLoading.js';
import { PAGE_STATUS, setPageStatus } from '../components/PageState.js';
import { createPageRequestController } from '../components/PageRequest.js';
import {
    bindPeriodPicker,
    normalizePeriod,
    syncAggregatePeriodPickers
} from '../components/PeriodPicker.js';
import { applyAggregatePeriodSelection } from '../utils/aggregatePeriodPreference.js';
import { renderAccessibleChartData } from '../components/AccessibleChartData.js';
import { normalizeTimelineEntries } from '../components/TimelineModel.js';
import { compactCurrencyFormatter, currencyFormatter, percentFormatter } from '../utils/formatters.js';
import { escapeHtml, safeCssColor } from '../utils/html.js';
import { chartTheme, fallbackSeriesColor, themedScale, themedTooltip } from '../utils/chartTheme.js';

let historyChartInstances = [];
let historySnapshot = null;
let showHistoryTrend = false;
let historyControlsBound = false;
let historyPageState = PAGE_STATUS.LOADING;
const historyRequests = createPageRequestController();

export const HISTORY_TREND_STORAGE_KEY = 'wealthwatcher_history_show_trend';

export async function loadHistoryView() {
    const storedTrend = readStoredHistoryTrend();
    if (storedTrend !== null) showHistoryTrend = storedTrend;
    const selectedPeriod = normalizePeriod(store.state.currentPeriod);
    store.state.currentPeriod = selectedPeriod;
    syncAggregatePeriodPickers(selectedPeriod);
    bindHistoryControls();
    return loadHistoryPeriod(selectedPeriod);
}

function getHistoryTrendStorage() {
    try {
        if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
        if (typeof localStorage !== 'undefined') return localStorage;
    } catch {
        return null;
    }
    return null;
}

function readStoredHistoryTrend() {
    const storage = getHistoryTrendStorage();
    if (!storage) return null;
    try {
        return storage.getItem(HISTORY_TREND_STORAGE_KEY) === 'true';
    } catch {
        return null;
    }
}

export function getHistoryTrendPreference(storage = getHistoryTrendStorage()) {
    try {
        return storage?.getItem(HISTORY_TREND_STORAGE_KEY) === 'true';
    } catch {
        return false;
    }
}

export function setHistoryTrendPreference(value, storage = getHistoryTrendStorage()) {
    showHistoryTrend = value === true;
    try {
        storage?.setItem(HISTORY_TREND_STORAGE_KEY, String(showHistoryTrend));
    } catch {
        // localStorage can be unavailable or restricted; the in-memory choice remains usable.
    }
    return showHistoryTrend;
}

async function loadHistoryPeriod(period) {
    period = normalizePeriod(period);
    store.state.currentPeriod = period;
    syncAggregatePeriodPickers(period);
    const requestId = historyRequests.next();
    historyPageState = PAGE_STATUS.LOADING;
    historySnapshot = null;
    renderHistoryPageState();
    setPageLoading('history-view', true);
    const requestUrl = `${API_BASE_URL}/history?period=${encodeURIComponent(period)}`;
    try {
        const response = await fetchFreshStrict(requestUrl);
        const categories = Array.isArray(response?.Categories) ? response.Categories : [];
        const results = categories.map(category => ({
            cat: {
                Id: category.Id,
                Label: category.Label,
                Color: category.Color,
                DisplayOrder: category.DisplayOrder,
                ClassificationValueId: category.ClassificationValueId
            },
            data: category.Aggregate || category
        }));
        if (!isCurrentHistoryRequest(requestId, period)) return;

        historySnapshot = buildHistorySnapshot(results);
        renderHistoryView();
        store.state.historyLoadedPeriod = period;
        store.state.isHistoryLoaded = true;
    } catch {
        if (!isCurrentHistoryRequest(requestId, period)) return;
        historySnapshot = null;
        historyPageState = PAGE_STATUS.ERROR;
        clearHistoryLiveContent();
        renderHistoryPageState();
        store.state.historyLoadedPeriod = period;
        store.state.isHistoryLoaded = true;
    } finally {
        if (isCurrentHistoryRequest(requestId, period)) {
            setPageLoading('history-view', false);
            renderHistoryPageState();
        }
    }
}

function isCurrentHistoryRequest(requestId, period) {
    return historyRequests.isCurrent(requestId)
        && normalizePeriod(store.state.currentPeriod) === period;
}

export function buildHistorySnapshot(results) {
    const globalTimeline = new Map();
    const categoryDefinitions = results.length > 0
        ? results.map(result => result.cat)
        : store.state.CATEGORIES;
    const categoryDatasets = categoryDefinitions.map((cat, index) => ({
        id: cat.Id,
        label: cat.Label,
        borderColor: safeCssColor(cat.Color, fallbackSeriesColor(index)),
        backgroundColor: hexToRgba(safeCssColor(cat.Color, fallbackSeriesColor(index)), 0.16),
        dataMap: new Map(),
        fullData: [],
        lastRecordedValue: null,
        lastRecordedTime: null
    }));
    let latestSync = null;

    results.forEach(({ cat, data }) => {
        const history = normalizeTimelineEntries(data?.Data, {
            getDate: entry => entry?.Time,
            getValue: entry => entry?.Value,
            validateDate: date => Boolean(date)
        });
        const dataset = categoryDatasets.find(d => String(d.id) === String(cat.Id))
            || categoryDatasets.find(d => d.label === cat.Label);

        if (data?.LastSyncDateTime) {
            const sync = new Date(data.LastSyncDateTime);
            if (!Number.isNaN(sync.getTime()) && (!latestSync || sync > latestSync)) {
                latestSync = sync;
            }
        }

        history.forEach(h => {
            const value = h.value;
            if (dataset && (!dataset.lastRecordedTime || h.date >= dataset.lastRecordedTime)) {
                dataset.lastRecordedTime = h.date;
                dataset.lastRecordedValue = value;
            }
            if (!shouldIncludeHistoryValue(value)) {
                return;
            }

            const currentGlobal = globalTimeline.get(h.date) || 0;
            globalTimeline.set(h.date, currentGlobal + value);
            dataset?.dataMap.set(h.date, value);
        });
    });

    const dates = Array.from(globalTimeline.keys()).sort();
    const totalData = dates.map(date => globalTimeline.get(date) || 0);

    categoryDatasets.forEach(dataset => {
        dataset.fullData = dates.map(date => (
            dataset.dataMap.has(date) ? dataset.dataMap.get(date) : null
        ));
        delete dataset.dataMap;
    });

    return { dates, totalData, categories: categoryDatasets, latestSync };
}

function getVisibleHistoryData() {
    if (!historySnapshot || historySnapshot.dates.length === 0) {
        return { dates: [], totalData: [], categories: [], startIndex: 0 };
    }

    const categories = historySnapshot.categories
        .map(category => ({
            ...category,
            data: category.fullData.map(value => (
                shouldIncludeHistoryValue(value) ? Number(value) : null
            ))
        }))
        .filter(category => category.data.some(value => value !== null))
        .filter(category => store.state.generalSettings?.showZeroValuesOnHistory === true
            || category.lastRecordedValue !== 0);

    return {
        dates: historySnapshot.dates,
        totalData: historySnapshot.totalData,
        categories,
        startIndex: 0
    };
}

function shouldIncludeHistoryValue(value) {
    if (value === null || value === undefined) return false;
    const numericValue = Number(value);
    return Number.isFinite(numericValue)
        && (numericValue !== 0 || store.state.generalSettings?.showZeroValuesOnHistory === true);
}

function renderHistoryView() {
    historyChartInstances.forEach(chart => chart.destroy());
    historyChartInstances = [];

    const visible = getVisibleHistoryData();
    updateRangeButtonState();
    syncHistoryLegend();

    if (visible.dates.length === 0) {
        historyPageState = PAGE_STATUS.EMPTY;
        updateHistorySummary(visible);
        clearHistoryLiveContent();
        renderHistoryPageState();
        return;
    }

    historyPageState = PAGE_STATUS.READY;
    updateHistorySummary(visible);
    renderHistoryFinding(visible);
    const grid = document.getElementById('history-grid');
    if (grid) grid.innerHTML = '';
    renderNetWorthChart(visible);
    renderCategoryCharts(visible);
    renderHistoryPageState();
}

function clearHistoryLiveContent() {
    historyChartInstances.forEach(chart => chart.destroy());
    historyChartInstances = [];

    const grid = document.getElementById('history-grid');
    if (grid) grid.innerHTML = '';
    renderAccessibleChartData(document.getElementById('history-chart-data'), {
        summary: 'View chart data',
        headers: [{ key: 'date', label: 'Date' }, { key: 'value', label: 'Net worth' }],
        rows: []
    });
}

function createHistoryEmptyState(view) {
    if (!view || typeof document.createElement !== 'function') return null;

    const emptyState = document.createElement('div');
    emptyState.id = 'history-empty-state';
    emptyState.className = 'catalog-workspace presentation-empty-state history-presentation-empty-state';
    emptyState.setAttribute?.('role', 'status');
    emptyState.innerHTML = `
        <div class="presentation-empty-state-layout">
            <div class="presentation-empty-copy">
                <span class="presentation-empty-kicker">Portfolio history</span>
                <h2>Give your wealth a story.</h2>
                <p>No historical data yet. Record your first asset value and this view will reveal the shape of your net worth over time.</p>
                <p class="presentation-empty-note">Add an asset value or connect an integration in Settings to replace this preview with your live wealth journey.</p>
                <a class="action-btn" href="#settings?panel=asset-catalog&focus=catalog-add-asset-button" aria-controls="asset-catalog-pane">Start tracking history</a>
            </div>
            <div class="presentation-preview history-preview" role="img" aria-label="Illustrative example of a configured portfolio history, not your data">
                <div class="presentation-preview-header">
                    <div>
                        <span class="presentation-preview-label">Illustrative example</span>
                        <strong>Wealth journey</strong>
                    </div>
                    <span class="presentation-preview-status">1M range</span>
                </div>
                <div class="history-preview-summary">
                    <div><span>Current net worth</span><strong>£428,640</strong></div>
                    <div><span>Range change</span><strong class="history-preview-positive">+£74,280</strong></div>
                    <div><span>Peak value</span><strong>£428,640</strong></div>
                </div>
                <div class="history-preview-chart" aria-hidden="true">
                    <div class="history-preview-chart-label">Net worth over time</div>
                    <svg viewBox="0 0 560 180" preserveAspectRatio="none">
                        <defs>
                            <linearGradient id="history-preview-fill" x1="0" x2="0" y1="0" y2="1">
                                <stop offset="0%" stop-color="#67e8f9" stop-opacity="0.28"></stop>
                                <stop offset="100%" stop-color="#67e8f9" stop-opacity="0"></stop>
                            </linearGradient>
                        </defs>
                        <path class="history-preview-area" d="M0 145 C58 139, 98 124, 146 132 S225 111, 276 117 S340 90, 390 96 S468 58, 560 26 L560 180 L0 180 Z"></path>
                        <polyline class="history-preview-line" points="0,145 55,139 98,125 146,132 206,119 276,117 330,92 390,96 450,72 505,50 560,26"></polyline>
                        <line class="history-preview-trend" x1="0" y1="148" x2="560" y2="38"></line>
                    </svg>
                    <div class="history-preview-axis"><span>1 month ago</span><span>Today</span></div>
                </div>
                <div class="history-preview-legend"><span><i class="preview-dot preview-dot-history"></i>Net worth</span><span><i class="preview-dot preview-dot-history-trend"></i>Start to latest trend</span></div>
            </div>
        </div>`;
    view.appendChild?.(emptyState);
    return emptyState;
}

function createHistoryErrorState(view) {
    if (!view || typeof document.createElement !== 'function') return null;

    const errorState = document.createElement('div');
    errorState.id = 'history-error-state';
    errorState.className = 'page-state-error history-page-error';
    errorState.setAttribute?.('role', 'alert');

    const title = document.createElement('strong');
    title.textContent = 'History is unavailable right now';
    const message = document.createElement('span');
    message.textContent = 'We could not load your historical data. Try again in a moment.';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'action-btn page-state-retry';
    retry.textContent = 'Try again';
    retry.addEventListener?.('click', () => void loadHistoryPeriod(store.state.currentPeriod));

    errorState.appendChild?.(title);
    errorState.appendChild?.(message);
    errorState.appendChild?.(retry);
    view.appendChild?.(errorState);
    return errorState;
}

function renderHistoryPageState() {
    const view = document.getElementById('history-view');
    if (!view) return;

    const header = view.querySelector?.(':scope > header') || view.querySelector?.('header');
    const content = document.getElementById('history-content');
    let emptyState = document.getElementById('history-empty-state');
    if (!emptyState) emptyState = createHistoryEmptyState(view);
    let errorState = document.getElementById('history-error-state');
    if (!errorState) errorState = createHistoryErrorState(view);

    setPageStatus(view, historyPageState);
    const hasLiveData = historyPageState === PAGE_STATUS.READY;
    if (header) header.hidden = !hasLiveData;
    if (content) content.hidden = !hasLiveData;
    if (emptyState) emptyState.hidden = historyPageState !== PAGE_STATUS.EMPTY;
    if (errorState) errorState.hidden = historyPageState !== PAGE_STATUS.ERROR;
}

// Draws "High" and "Low" beside the extreme points of the net worth line.
const historyExtremaPlugin = {
    id: 'historyExtrema',
    afterDatasetsDraw(chart, _args, options) {
        const meta = chart.getDatasetMeta?.(0);
        if (!meta?.data?.length || !options || options.high === options.low) return;
        const { ctx, chartArea } = chart;
        ctx.save();
        ctx.font = `500 12px ${chartTheme.fontFamily}`;
        ctx.fillStyle = chartTheme.muted;
        ctx.textAlign = 'center';
        [['High', options.high, true], ['Low', options.low, false]].forEach(([label, index, above]) => {
            const point = meta.data[index];
            if (!point) return;
            const x = Math.min(Math.max(point.x, chartArea.left + 18), chartArea.right - 18);
            ctx.textBaseline = above ? 'bottom' : 'top';
            ctx.fillText(label, x, above ? point.y - 8 : point.y + 8);
        });
        ctx.restore();
    }
};

function getExtremaIndices(data) {
    let high = -1;
    let low = -1;
    data.forEach((value, index) => {
        if (typeof value !== 'number' || !Number.isFinite(value)) return;
        if (high < 0 || value > data[high]) high = index;
        if (low < 0 || value < data[low]) low = index;
    });
    return { high, low };
}

function formatAxisMoney(value, span) {
    if (window.isObfuscated) return '£***';
    if (Math.abs(value) >= 1000 && span < 20000) {
        return `£${(value / 1000).toLocaleString('en-GB', { maximumFractionDigits: 1 })}k`;
    }
    return compactCurrencyFormatter.format(value);
}

function renderNetWorthChart(visible) {
    const canvas = document.getElementById('netWorthChart');
    if (!canvas) return;

    const extrema = getExtremaIndices(visible.totalData);
    const trendData = getTrendData(visible.totalData);
    const numericTotals = visible.totalData.filter(value => Number.isFinite(value));
    const span = numericTotals.length ? Math.max(...numericTotals) - Math.min(...numericTotals) : 0;
    const isExtreme = index => index === extrema.high || index === extrema.low;
    const context = canvas.getContext('2d');
    let fill = chartTheme.accentFill;
    if (context?.createLinearGradient && canvas.clientHeight) {
        fill = context.createLinearGradient(0, 0, 0, canvas.clientHeight);
        fill.addColorStop(0, 'rgba(79, 209, 197, 0.26)');
        fill.addColorStop(1, 'rgba(79, 209, 197, 0)');
    }

    const netWorthChart = new Chart(context, {
        type: 'line',
        data: {
            labels: visible.dates,
            datasets: [
                {
                    label: 'Net worth',
                    data: visible.totalData,
                    borderColor: chartTheme.accent,
                    backgroundColor: fill,
                    fill: true,
                    tension: 0.2,
                    borderWidth: 2.25,
                    pointRadius: ctx => isExtreme(ctx.dataIndex) ? 3.5 : 0,
                    pointHoverRadius: 5,
                    pointBackgroundColor: ctx => isExtreme(ctx.dataIndex) ? chartTheme.bg : chartTheme.accent,
                    pointBorderColor: ctx => isExtreme(ctx.dataIndex) ? chartTheme.ink : chartTheme.bg,
                    pointBorderWidth: ctx => isExtreme(ctx.dataIndex) ? 1.5 : 2
                },
                {
                    label: 'Start-to-latest trend',
                    data: trendData,
                    borderColor: chartTheme.muted,
                    borderWidth: 1.5,
                    borderDash: [5, 5],
                    tension: 0,
                    fill: false,
                    pointRadius: 0,
                    pointHoverRadius: 0,
                    hidden: !showHistoryTrend
                }
            ]
        },
        plugins: [historyExtremaPlugin],
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            animation: { duration: 350, easing: 'easeOutQuart' },
            layout: { padding: { top: 18, bottom: 4 } },
            plugins: {
                legend: { display: false },
                historyExtrema: extrema,
                tooltip: themedTooltip({
                    displayColors: false,
                    filter: item => item.datasetIndex === 0,
                    callbacks: {
                        title: contexts => formatFullDate(visible.dates[contexts[0]?.dataIndex]),
                        label: item => `Net worth: ${window.isObfuscated ? '£***' : currencyFormatter.format(item.parsed.y)}`,
                        afterBody: contexts => {
                            const index = contexts[0]?.dataIndex;
                            if (index === undefined) return [];
                            return visible.categories
                                .filter(category => Number.isFinite(category.data[index]))
                                .map(category => `${category.label}: ${window.isObfuscated ? '£***' : currencyFormatter.format(category.data[index])}`);
                        },
                        footer: contexts => {
                            const index = contexts[0]?.dataIndex;
                            if (!index || window.isObfuscated) return index === 0 ? 'Start of selected range' : '';
                            return `vs previous point: ${formatSignedMoney(visible.totalData[index] - visible.totalData[index - 1])}`;
                        }
                    }
                })
            },
            scales: {
                x: themedScale({
                    grid: { display: false },
                    ticks: {
                        color: chartTheme.faint,
                        maxTicksLimit: 8,
                        maxRotation: 0,
                        padding: 8,
                        font: { family: chartTheme.fontFamily, size: 12 },
                        callback: historyTickCallback
                    }
                }),
                y: themedScale({
                    grace: '12%',
                    ticks: {
                        color: chartTheme.faint,
                        maxTicksLimit: 6,
                        padding: 8,
                        font: { family: chartTheme.fontFamily, size: 12 },
                        callback: value => formatAxisMoney(value, span)
                    }
                })
            }
        }
    });
    historyChartInstances.push(netWorthChart);
    renderHistoryDataTable(visible);
}

// One accessible table for the whole page: net worth, its change, and every
// visible category, newest first.
function renderHistoryDataTable(visible) {
    const headers = [
        { key: 'date', label: 'Date' },
        { key: 'value', label: 'Net worth' },
        { key: 'change', label: 'Change' },
        ...visible.categories.map((category, index) => ({ key: `category-${index}`, label: category.label }))
    ];
    const rows = visible.dates.map((date, index) => {
        const row = {
            date,
            value: visible.totalData[index],
            change: index > 0 ? visible.totalData[index] - visible.totalData[index - 1] : null
        };
        visible.categories.forEach((category, categoryIndex) => {
            row[`category-${categoryIndex}`] = category.data[index];
        });
        return row;
    }).reverse();

    renderAccessibleChartData(document.getElementById('history-chart-data'), {
        summary: 'View net worth data as a table',
        caption: 'The values behind the charts for the selected range, newest first.',
        headers,
        rows,
        formatCell: (row, key) => {
            if (key === 'date') return formatFullDate(row.date);
            if (window.isObfuscated) return row[key] === null || row[key] === undefined ? '—' : '£***';
            if (key === 'change') return row.change === null ? '—' : formatSignedMoney(row.change);
            return formatMoney(Number.isFinite(row[key]) ? row[key] : null);
        }
    });
}

function renderCategoryCharts(visible) {
    const grid = document.getElementById('history-grid');
    if (!grid) return;

    const total = getLastNumber(visible.totalData) || 0;
    visible.categories.forEach((dataset, index) => {
        const latest = getLastNumber(dataset.data);
        const first = getFirstNumber(dataset.data);
        const change = latest !== null && first !== null ? latest - first : null;
        const displayChange = change !== null && shouldIncludeHistoryValue(change) ? change : null;
        const share = latest !== null && total > 0 ? latest / total : null;
        const accent = safeCssColor(dataset.borderColor, fallbackSeriesColor(index));
        const numbers = dataset.data.filter(value => Number.isFinite(value));
        const high = numbers.length ? Math.max(...numbers) : null;
        const low = numbers.length ? Math.min(...numbers) : null;
        const direction = displayChange === null || displayChange === 0 ? '' : displayChange < 0 ? 'ww-down' : 'ww-up';

        const card = document.createElement('article');
        card.className = 'history-category-card';
        card.innerHTML = `
            <div class="history-card-header" style="--history-accent: ${accent}">
                <h3 class="history-card-title">
                    <span class="history-card-dot" aria-hidden="true"></span>
                    <span>${escapeHtml(dataset.label)}</span>
                </h3>
                <span class="history-card-share ww-num obfuscate-val">${formatShare(share)} of total</span>
            </div>
            <div class="history-card-value ww-num obfuscate-val">${formatMoney(latest)}</div>
            <div class="history-card-meta ww-num ${direction}">
                <span class="obfuscate-val">${formatSignedMoney(displayChange)}</span>
                <span aria-hidden="true">·</span>
                <span class="obfuscate-val">${formatPercentChange(displayChange, first)}</span>
            </div>
            <div class="history-canvas-container">
                <canvas id="historyChart-${index}" role="img" aria-label="${escapeHtml(dataset.label)} value over the selected range"></canvas>
            </div>
            <div class="history-card-range ww-num">
                <span>High <b class="obfuscate-val">${formatMoney(high)}</b></span>
                <span>Low <b class="obfuscate-val">${formatMoney(low)}</b></span>
            </div>
        `;
        grid.appendChild(card);

        const canvas = document.getElementById(`historyChart-${index}`);
        if (!canvas) return;

        const catChart = new Chart(canvas.getContext('2d'), {
            type: 'line',
            data: {
                labels: visible.dates,
                datasets: [{
                    label: dataset.label,
                    data: dataset.data,
                    borderColor: accent,
                    fill: false,
                    tension: 0.2,
                    borderWidth: 2,
                    pointRadius: ctx => ctx.dataIndex === dataset.data.length - 1 ? 3 : 0,
                    pointBackgroundColor: accent,
                    pointBorderWidth: 0,
                    pointHoverRadius: 4,
                    spanGaps: true
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                animation: { duration: 300, easing: 'easeOutQuart' },
                interaction: { mode: 'index', intersect: false },
                layout: { padding: { top: 4, bottom: 4 } },
                plugins: {
                    legend: { display: false },
                    tooltip: themedTooltip({
                        displayColors: false,
                        callbacks: {
                            title: contexts => formatFullDate(visible.dates[contexts[0]?.dataIndex]),
                            label: item => window.isObfuscated ? '£***' : currencyFormatter.format(item.parsed.y)
                        }
                    })
                },
                scales: {
                    x: { display: false },
                    y: { display: false, grace: '8%' }
                }
            }
        });
        historyChartInstances.push(catChart);
    });
}

function updateHistorySummary(visible) {
    const current = getLastNumber(visible.totalData);
    const first = getFirstNumber(visible.totalData);
    const change = current !== null && first !== null ? current - first : null;
    const { high, low } = getExtremaIndices(visible.totalData);
    const firstIndex = visible.totalData.findIndex(value => Number.isFinite(value));

    setText('history-start-value', formatMoney(first));
    setText('history-start-date', firstIndex >= 0 ? formatFullDate(visible.dates[firstIndex]) : '—');
    setText('history-current-value', formatMoney(current));
    setText('history-latest-date', visible.dates.length ? formatFullDate(visible.dates.at(-1)) : 'Latest recorded value');
    setText('history-period-change', formatSignedMoney(change));
    setText('history-range-caption', formatPercentChange(change, first));
    setText('history-peak-value', formatMoney(high >= 0 ? visible.totalData[high] : null));
    setText('history-peak-date', high >= 0 ? formatFullDate(visible.dates[high]) : '—');
    setText('history-low-value', formatMoney(low >= 0 ? visible.totalData[low] : null));
    setText('history-low-date', low >= 0 ? formatFullDate(visible.dates[low]) : '—');
    setText('history-last-updated', formatLastUpdated());

    const changeElement = document.getElementById('history-period-change');
    if (changeElement?.classList?.toggle) {
        changeElement.classList.toggle('ww-down', change !== null && change < 0);
        changeElement.classList.toggle('ww-up', change !== null && change > 0);
    }
}

const HISTORY_PERIOD_PHRASES = Object.freeze({
    '1D': 'today',
    '1W': 'over the past week',
    '1M': 'over the past month',
    '3M': 'over the past 3 months',
    YTD: 'so far this year'
});

/**
 * Builds the page title as a finding ("Net worth rose £4,029 over the past
 * month") and a one-line explanation naming the biggest movers.
 */
export function buildHistoryFinding(visible, period = store.state.currentPeriod) {
    const current = getLastNumber(visible.totalData);
    const first = getFirstNumber(visible.totalData);
    if (current === null || first === null) return { title: 'Net worth over time', amount: null, detail: '' };

    const change = current - first;
    const phrase = HISTORY_PERIOD_PHRASES[normalizePeriod(period)]
        || (visible.dates.length ? `since ${formatFullDate(visible.dates[0])}` : '');
    const verb = change > 0 ? 'rose' : change < 0 ? 'fell' : 'was unchanged';

    const movers = visible.categories
        .map(category => {
            const latest = getLastNumber(category.data);
            const start = getFirstNumber(category.data);
            return { label: category.label, change: latest !== null && start !== null ? latest - start : 0 };
        })
        .filter(mover => mover.change !== 0)
        .sort((left, right) => Math.abs(right.change) - Math.abs(left.change));
    const leader = movers.find(mover => Math.sign(mover.change) === Math.sign(change));
    const offset = movers.find(mover => Math.sign(mover.change) === -Math.sign(change));
    let detail = '';
    if (leader) {
        detail = `${leader.label} led the ${change > 0 ? 'rise' : 'fall'}`;
        if (offset) detail += `; ${offset.label} ${offset.change < 0 ? 'fell back' : 'gained'}`;
        detail += '.';
    }

    return {
        title: change === 0 ? `Net worth was unchanged ${phrase}` : `Net worth ${verb} {amount} ${phrase}`,
        amount: change === 0 ? null : Math.abs(change),
        direction: change > 0 ? 'up' : change < 0 ? 'down' : 'flat',
        detail
    };
}

function renderHistoryFinding(visible) {
    const finding = buildHistoryFinding(visible);
    const title = document.getElementById('history-finding');
    if (title) {
        const amountMarkup = finding.amount === null
            ? ''
            : `<span class="obfuscate-val ww-num">${escapeHtml(currencyFormatter.format(finding.amount))}</span>`;
        title.innerHTML = escapeHtml(finding.title).replace('{amount}', amountMarkup);
    }
    setText('history-finding-detail', finding.detail);
}

function formatLastUpdated() {
    if (historySnapshot?.latestSync) {
        return `Updated ${new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(historySnapshot.latestSync)}`;
    }
    const lastDate = historySnapshot?.dates?.at(-1);
    return lastDate ? `Updated ${formatFullDate(lastDate)}` : 'Awaiting first sync';
}

function bindHistoryControls() {
    if (historyControlsBound) return;

    bindPeriodPicker('history-range-picker', {
        selectedPeriod: store.state.currentPeriod,
        onChange: async period => {
            const nextPeriod = applyAggregatePeriodSelection(period, store.state);
            syncAggregatePeriodPickers(nextPeriod);
            updateRangeButtonState();
            await loadHistoryPeriod(nextPeriod);
        }
    });

    // The trend line is a labelled switch (a checkbox with role="switch").
    const trendSwitch = document.getElementById('history-trend-toggle');
    if (trendSwitch && typeof trendSwitch.addEventListener === 'function') {
        trendSwitch.addEventListener('change', event => {
            const checked = event?.currentTarget?.checked ?? trendSwitch.checked;
            setHistoryTrendPreference(checked === true);
            renderHistoryView();
        });
    }

    historyControlsBound = true;
}

function updateRangeButtonState() {
    syncAggregatePeriodPickers(store.state.currentPeriod);

    const trendSwitch = document.getElementById('history-trend-toggle');
    if (trendSwitch) {
        trendSwitch.checked = showHistoryTrend;
        trendSwitch.setAttribute?.('aria-checked', String(showHistoryTrend));
    }
}

function syncHistoryLegend() {
    const trendKey = document.querySelector?.('[data-history-trend-key]');
    if (!trendKey) return;
    trendKey.hidden = !showHistoryTrend;
    trendKey.setAttribute?.('aria-hidden', String(!showHistoryTrend));
}

function getTrendData(data) {
    if (data.length < 2) return data.slice();
    const start = data[0];
    const end = data[data.length - 1];
    return data.map((_, index) => start + ((end - start) * index) / (data.length - 1));
}

function monthTickCallback(value, index, ticks) {
    const currentLabel = this.getLabelForValue(value);
    const previousTick = ticks[index - 1];
    const previousLabel = previousTick ? this.getLabelForValue(previousTick.value) : null;
    const currentDate = parseHistoryDate(currentLabel);
    const previousDate = previousLabel ? parseHistoryDate(previousLabel) : null;

    if (previousDate
        && currentDate.getMonth() === previousDate.getMonth()
        && currentDate.getFullYear() === previousDate.getFullYear()) {
        return '';
    }
    return formatAxisDate(currentLabel);
}

function historyTickCallback(value, index, ticks) {
    const dateValue = this.getLabelForValue(value);
    const selectedPeriod = normalizePeriod(store.state.currentPeriod);
    if (selectedPeriod === '1D') {
        return formatTimeAxisDate(dateValue);
    }
    if (selectedPeriod === '1W' || selectedPeriod === '1M' || selectedPeriod === '3M') {
        return formatDayAxisDate(dateValue);
    }
    return monthTickCallback.call(this, value, index, ticks);
}

function getFirstNumber(values) {
    return values.find(value => typeof value === 'number' && Number.isFinite(value)) ?? null;
}

function getLastNumber(values) {
    for (let index = values.length - 1; index >= 0; index--) {
        if (typeof values[index] === 'number' && Number.isFinite(values[index])) return values[index];
    }
    return null;
}

function formatMoney(value) {
    return value === null || value === undefined ? '—' : currencyFormatter.format(value);
}

function formatSignedMoney(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    const sign = value >= 0 ? '+' : '-';
    return `${sign}${currencyFormatter.format(Math.abs(value))}`;
}

function formatPercentChange(change, base) {
    if (change === null || base === null || !Number.isFinite(change) || !Number.isFinite(base) || base === 0) return '—';
    return percentFormatter.format(change / base);
}

function formatShare(share) {
    if (share === null || !Number.isFinite(share)) return '—';
    return `${(share * 100).toFixed(1)}%`;
}

function formatAxisDate(dateValue) {
    if (!dateValue) return '';
    return new Intl.DateTimeFormat('en-GB', { month: 'short', year: 'numeric' }).format(parseHistoryDate(dateValue));
}

function formatDayAxisDate(dateValue) {
    if (!dateValue) return '';
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' }).format(parseHistoryDate(dateValue));
}

function formatTimeAxisDate(dateValue) {
    if (!dateValue) return '';
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' }).format(parseHistoryDate(dateValue));
}

function formatFullDate(dateValue) {
    if (!dateValue) return '';
    const options = { day: 'numeric', month: 'short', year: 'numeric' };
    return new Intl.DateTimeFormat('en-GB', options).format(parseHistoryDate(dateValue));
}

function parseHistoryDate(dateValue) {
    if (dateValue instanceof Date) return dateValue;
    if (!dateValue) return new Date(NaN);
    return new Date(dateValue.includes('T') ? dateValue : `${dateValue}T00:00:00`);
}

function hexToRgba(color, alpha) {
    if (!color || !color.startsWith('#')) return `rgba(6, 182, 212, ${alpha})`;
    const hex = color.length === 4
        ? color.slice(1).split('').map(part => part + part).join('')
        : color.slice(1);
    const value = Number.parseInt(hex, 16);
    if (Number.isNaN(value)) return `rgba(6, 182, 212, ${alpha})`;
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function setText(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
}
