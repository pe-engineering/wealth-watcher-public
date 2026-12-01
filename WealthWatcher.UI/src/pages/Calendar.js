import { fetchFreshStrict, API_BASE_URL } from '../api/apiClient.js';
import { formatter } from '../utils/formatters.js';
import { escapeHtml } from '../utils/html.js';
import { setPageLoading } from '../components/PageLoading.js';
import { setPageStatus } from '../components/PageState.js';
import { createPageRequestController } from '../components/PageRequest.js';
import { aggregateTimelineEntries } from '../components/TimelineModel.js';

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function toDateKey(year, monthIndex, day) {
    return `${String(year).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function getHistory(result) {
    if (Array.isArray(result)) return result;
    return result?.data?.Data || result?.Data || [];
}

function unavailableChange(previousDateKey = null) {
    return {
        available: false,
        delta: null,
        percentage: null,
        previousDateKey,
        previousTotal: null
    };
}

export function parseCalendarDateKey(dateKey) {
    const match = ISO_DATE_PATTERN.exec(dateKey || '');
    if (!match) return null;

    const year = Number(match[1]);
    const monthIndex = Number(match[2]) - 1;
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, monthIndex, day));

    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== monthIndex ||
        date.getUTCDate() !== day
    ) {
        return null;
    }

    return { year, monthIndex, day };
}

export function getPreviousCalendarDateKey(dateKey) {
    const parts = parseCalendarDateKey(dateKey);
    if (!parts) return null;

    const date = new Date(Date.UTC(parts.year, parts.monthIndex, parts.day));
    date.setUTCDate(date.getUTCDate() - 1);

    return toDateKey(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function aggregateCategoryTimelines(categoryResults) {
    return aggregateTimelineEntries(
        (Array.isArray(categoryResults) ? categoryResults : []).flatMap(result => getHistory(result)),
        { validateDate: date => Boolean(parseCalendarDateKey(date)) }
    );
}

export function calculateDailyChange(dateKey, totals, observedDates = null) {
    const previousDateKey = getPreviousCalendarDateKey(dateKey);
    if (
        !previousDateKey ||
        !totals?.has(dateKey) ||
        !totals.has(previousDateKey) ||
        (observedDates && (!observedDates.has(dateKey) || !observedDates.has(previousDateKey)))
    ) {
        return unavailableChange(previousDateKey);
    }

    const total = totals.get(dateKey);
    const previousTotal = totals.get(previousDateKey);
    if (!Number.isFinite(total) || !Number.isFinite(previousTotal)) {
        return unavailableChange(previousDateKey);
    }

    const delta = total - previousTotal;
    const percentage = previousTotal === 0 ? 0 : (delta / previousTotal) * 100;

    return {
        available: true,
        delta,
        percentage: Number.isFinite(percentage) ? percentage : 0,
        previousDateKey,
        previousTotal
    };
}

export function formatDailyChange(change) {
    if (!change?.available) return null;

    const amountSign = change.delta > 0 ? '+' : '';
    const percentageSign = change.percentage > 0 ? '+' : '';

    return {
        amount: `${amountSign}${formatter.format(change.delta)}`,
        percentage: `${percentageSign}${change.percentage.toFixed(2)}%`
    };
}

export function getLatestObservedTotalInMonth(month, totals = new Map(), observedDates = null, latestDateKey = null) {
    if (!month || !Number.isInteger(month.year) || !Number.isInteger(month.monthIndex)) {
        return null;
    }

    let latest = null;
    for (const [dateKey, total] of totals?.entries?.() || []) {
        const parts = parseCalendarDateKey(dateKey);
        if (
            !parts ||
            parts.year !== month.year ||
            parts.monthIndex !== month.monthIndex ||
            (latestDateKey && dateKey > latestDateKey) ||
            (observedDates && !observedDates.has(dateKey)) ||
            !Number.isFinite(total)
        ) {
            continue;
        }

        if (!latest || dateKey > latest.dateKey) {
            latest = { dateKey, total };
        }
    }

    return latest;
}

export function calculateMonthComparison(month, totals = new Map(), observedDates = null, currentDate = new Date()) {
    const viewDate = currentDate instanceof Date && !Number.isNaN(currentDate.getTime())
        ? currentDate
        : new Date();
    const browserMonth = {
        year: viewDate.getFullYear(),
        monthIndex: viewDate.getMonth()
    };
    const currentMonthLimit = month && compareMonths(month, browserMonth) === 0
        ? toDateKey(viewDate.getFullYear(), viewDate.getMonth(), viewDate.getDate())
        : null;
    const previousMonth = month ? moveMonth(month, -1) : null;
    const currentPoint = getLatestObservedTotalInMonth(month, totals, observedDates, currentMonthLimit);
    const previousPoint = getLatestObservedTotalInMonth(previousMonth, totals, observedDates);

    if (!currentPoint || !previousPoint) {
        return {
            available: false,
            currentDateKey: currentPoint?.dateKey || null,
            currentTotal: currentPoint?.total ?? null,
            previousDateKey: previousPoint?.dateKey || null,
            previousTotal: previousPoint?.total ?? null,
            previousMonth
        };
    }

    const delta = currentPoint.total - previousPoint.total;
    const percentage = previousPoint.total === 0 ? null : (delta / previousPoint.total) * 100;

    return {
        available: true,
        currentDateKey: currentPoint.dateKey,
        currentTotal: currentPoint.total,
        previousDateKey: previousPoint.dateKey,
        previousTotal: previousPoint.total,
        previousMonth,
        delta,
        percentage: percentage === null || Number.isFinite(percentage) ? percentage : null
    };
}

export function formatMonthComparison(comparison) {
    if (!comparison?.available) return null;

    const amountSign = comparison.delta > 0 ? '+' : '';
    const percentageSign = comparison.percentage > 0 ? '+' : '';

    return {
        amount: `${amountSign}${formatter.format(comparison.delta)}`,
        percentage: comparison.percentage === null
            ? '—'
            : `${percentageSign}${comparison.percentage.toFixed(2)}%`,
        direction: comparison.delta > 0 ? 'up' : comparison.delta < 0 ? 'down' : 'flat',
        arrow: comparison.delta > 0 ? '↑' : comparison.delta < 0 ? '↓' : '→'
    };
}

export function buildCalendarMonth(year, monthIndex, totals = new Map(), currentDate = new Date(), observedDates = null) {
    if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) {
        throw new RangeError('Calendar month requires a valid year and zero-based month index.');
    }

    const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
    const firstWeekdaySundayFirst = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
    const leadingPlaceholderCount = (firstWeekdaySundayFirst + 6) % 7;
    const todayKey = toDateKey(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate());
    const cells = Array.from({ length: leadingPlaceholderCount }, () => ({ type: 'placeholder' }));

    for (let day = 1; day <= daysInMonth; day += 1) {
        const dateKey = toDateKey(year, monthIndex, day);
        const isFuture = dateKey > todayKey;
        const hasTotal = totals.has(dateKey);
        const hasObservation = observedDates ? observedDates.has(dateKey) : hasTotal;
        const change = isFuture
            ? unavailableChange(getPreviousCalendarDateKey(dateKey))
            : hasObservation
                ? calculateDailyChange(dateKey, totals, observedDates)
                : unavailableChange(getPreviousCalendarDateKey(dateKey));

        cells.push({
            type: 'day',
            dateKey,
            day,
            total: hasTotal ? totals.get(dateKey) : null,
            hasTotal,
            hasObservation,
            isFuture,
            change,
            state: !change.available
                ? 'unavailable'
                : change.delta > 0
                    ? 'gain'
                    : change.delta < 0
                        ? 'loss'
                        : 'neutral'
        });
    }

    const trailingPlaceholderCount = (7 - (cells.length % 7)) % 7;
    cells.push(...Array.from({ length: trailingPlaceholderCount }, () => ({ type: 'placeholder' })));

    return {
        year,
        monthIndex,
        daysInMonth,
        leadingPlaceholderCount,
        trailingPlaceholderCount,
        cells
    };
}

export function getEarliestHistoryMonth(totals) {
    const earliestDateKey = Array.from(totals?.keys() || []).sort()[0];
    const parts = parseCalendarDateKey(earliestDateKey);

    return parts ? { year: parts.year, monthIndex: parts.monthIndex } : null;
}

function getUtcDateKey(date) {
    return date.toISOString().slice(0, 10);
}

function getCurrentObservationCategories(result) {
    const categories = result?.Categories || result?.categories || result;
    return Array.isArray(categories) ? new Set(categories.map(category => String(category))) : new Set();
}

export function mergeHistoricalAndCurrentData(historical, current, historicalEndDate) {
    const points = new Map();
    getHistory(historical).forEach(point => {
        if (parseCalendarDateKey(point?.Time)) points.set(point.Time, point);
    });
    getHistory(current).forEach(point => {
        if (parseCalendarDateKey(point?.Time) && point.Time > historicalEndDate) {
            points.set(point.Time, point);
        }
    });

    return {
        Data: Array.from(points.values()).sort((left, right) => left.Time.localeCompare(right.Time))
    };
}

export async function loadCalendarHistory({ year, monthIndex } = {}) {
    const viewDate = new Date();
    const selectedYear = Number.isInteger(year) ? year : viewDate.getFullYear();
    const selectedMonthIndex = Number.isInteger(monthIndex) ? monthIndex : viewDate.getMonth();
    let response;
    try {
        response = await fetchFreshStrict(
            `${API_BASE_URL}/calendar?year=${selectedYear}&month=${selectedMonthIndex + 1}`);
    } catch (error) {
        throw new Error('Unable to load calendar history.', { cause: error });
    }
    if (!response || typeof response !== 'object') {
        throw new Error('Unable to load calendar history.');
    }

    const days = Array.isArray(response.Days) ? response.Days : [];
    const totals = new Map();
    const observedDates = new Set();
    days.forEach(day => {
        if (!parseCalendarDateKey(day?.Date)) return;
        if (day.Total !== null && day.Total !== undefined && Number.isFinite(Number(day.Total))) {
            totals.set(day.Date, Number(day.Total));
        }
        if (day.HasObservation) observedDates.add(day.Date);
    });

    return {
        totals,
        observedDates,
        days,
        monthComparison: response.MonthComparison || null,
        earliestHistoryDate: response.EarliestHistoryDate || null,
        response
    };
}

function emptyCalendarTimeline() {
    return {
        totals: new Map(),
        observedDates: new Set()
    };
}

export const CALENDAR_DOM_IDS = Object.freeze({
    monthLabel: 'calendar-month-label',
    previousButton: 'calendar-prev-month',
    nextButton: 'calendar-next-month',
    status: 'calendar-status',
    monthComparison: 'calendar-month-comparison',
    grid: 'calendar-grid',
    thisMonthButton: 'calendar-this-month'
});

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

let calendarViewState = {
    currentDate: new Date(),
    currentMonth: null,
    currentBrowserMonth: null,
    earliestHistoryMonth: null,
    totals: new Map(),
    observedDates: new Set(),
    days: [],
    monthComparison: null,
    selectedDateKey: null,
    status: 'loading',
    error: null
};

let boundPreviousButton = null;
let boundNextButton = null;
let boundThisMonthButton = null;
let boundGrid = null;
let boundCalendarRetryButton = null;
const calendarRequests = createPageRequestController();

function getCalendarElements() {
    if (typeof document === 'undefined') return {};

    return {
        monthLabel: document.getElementById(CALENDAR_DOM_IDS.monthLabel),
        previousButton: document.getElementById(CALENDAR_DOM_IDS.previousButton),
        nextButton: document.getElementById(CALENDAR_DOM_IDS.nextButton),
        status: document.getElementById(CALENDAR_DOM_IDS.status),
        monthComparison: document.getElementById(CALENDAR_DOM_IDS.monthComparison),
        grid: document.getElementById(CALENDAR_DOM_IDS.grid),
        thisMonthButton: document.getElementById(CALENDAR_DOM_IDS.thisMonthButton)
    };
}

function getValidCurrentDate(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return new Date(value.getTime());
    }

    return new Date();
}

function getMonthFromDate(date) {
    return {
        year: date.getFullYear(),
        monthIndex: date.getMonth()
    };
}

function compareMonths(left, right) {
    return (left.year * 12 + left.monthIndex) - (right.year * 12 + right.monthIndex);
}

function moveMonth(month, offset) {
    const totalMonths = month.year * 12 + month.monthIndex + offset;
    return {
        year: Math.floor(totalMonths / 12),
        monthIndex: ((totalMonths % 12) + 12) % 12
    };
}

function formatMonthLabel(month) {
    return new Intl.DateTimeFormat('en-GB', {
        month: 'long',
        year: 'numeric'
    }).format(new Date(month.year, month.monthIndex, 1));
}

function getStatusMessage() {
    if (calendarViewState.status === 'loading') {
        return 'Loading daily portfolio history…';
    }

    if (calendarViewState.status === 'empty') {
        return 'No wealth data is available yet.';
    }

    if (calendarViewState.status === 'error') {
        return 'Unable to load wealth data. Please try again.';
    }

    return 'Daily change in net worth since the previous recorded snapshot.';
}

function renderMonthComparison(elements) {
    if (!elements.monthComparison) return;

    if (calendarViewState.status === 'loading') {
        elements.monthComparison.textContent = 'Comparing with previous month…';
        elements.monthComparison.className = 'calendar-month-comparison calendar-month-comparison-loading';
        elements.monthComparison.hidden = false;
        return;
    }

    if (calendarViewState.status !== 'ready') {
        elements.monthComparison.textContent = '';
        elements.monthComparison.className = 'calendar-month-comparison';
        elements.monthComparison.hidden = true;
        return;
    }

    const comparison = getCalendarMonthComparison();

    if (!comparison.available) {
        elements.monthComparison.textContent = 'No previous month baseline';
        elements.monthComparison.className = 'calendar-month-comparison calendar-month-comparison-unavailable';
        elements.monthComparison.setAttribute('aria-label', 'No previous month baseline available');
        elements.monthComparison.hidden = false;
        return;
    }

    const formatted = formatMonthComparison(comparison);
    const previousMonthLabel = formatMonthLabel(comparison.previousMonth);
    const percentageLabel = formatted.percentage === '—' ? 'percentage unavailable' : formatted.percentage;
    const directionLabel = formatted.direction === 'up'
        ? 'Up'
        : formatted.direction === 'down'
            ? 'Down'
            : 'No change';

    elements.monthComparison.innerHTML = `
        <span class="calendar-month-comparison-arrow" aria-hidden="true">${formatted.arrow}</span>
        <span class="calendar-month-comparison-values">
            <span class="calendar-month-comparison-amount obfuscate-val">${formatted.amount}</span>
            <span class="calendar-month-comparison-percentage obfuscate-val">${formatted.percentage}</span>
        </span>
        <span class="calendar-month-comparison-label">vs ${escapeHtml(previousMonthLabel)}</span>`;
    elements.monthComparison.className = `calendar-month-comparison calendar-month-comparison-${formatted.direction}`;
    elements.monthComparison.setAttribute(
        'aria-label',
        `${directionLabel} from ${previousMonthLabel}: ${formatted.amount}, ${percentageLabel}`
    );
    elements.monthComparison.hidden = false;
}

function getUnavailableReason(cell) {
    if (cell.isFuture) return 'Future date';
    if (!cell.hasObservation) return 'No snapshot recorded';
    if (cell.hasTotal) return 'Previous day snapshot unavailable';
    return 'No wealth data';
}

function renderCalendarCell(cell, { heatScale = 0, selectedDateKey = null } = {}) {
    if (cell.type === 'placeholder') {
        return '<div class="calendar-cell calendar-placeholder" aria-hidden="true"></div>';
    }

    const safeDateKey = escapeHtml(cell.dateKey);
    const selected = cell.dateKey === selectedDateKey;
    const selection = `aria-pressed="${selected}" tabindex="${selected ? 0 : -1}"`;
    const dayLabel = `<time class="calendar-day-number" datetime="${safeDateKey}">${escapeHtml(cell.day)}</time>`;
    if (!cell.change.available) {
        const unavailableReason = getUnavailableReason(cell);
        const kind = cell.isFuture ? 'calendar-day-future' : !cell.hasObservation ? 'calendar-day-missing' : 'calendar-day-unobserved';

        return `
            <button type="button" class="calendar-cell calendar-day calendar-day-unavailable ${kind}" role="gridcell" data-date="${safeDateKey}" aria-label="${safeDateKey}: ${escapeHtml(unavailableReason)}" ${selection}${cell.isFuture ? ' disabled' : ''}>
                ${dayLabel}
                <span class="calendar-change-unavailable" aria-hidden="true">${cell.isFuture ? '' : '—'}</span>
            </button>`;
    }

    const formattedChange = formatDailyChange(cell.change);
    const changeClass = cell.state === 'gain'
        ? 'ww-up'
        : cell.state === 'loss'
            ? 'ww-down'
            : 'calendar-change-neutral';
    const heat = heatScale > 0 ? Math.min(1, Math.abs(cell.change.percentage) / heatScale) : 0;
    const gapClass = cell.change.sinceGap ? ' calendar-day-gap' : '';
    const since = cell.change.sinceGap ? ` since ${formatShortDate(cell.change.previousDateKey, { day: 'numeric', month: 'short', year: 'numeric' })}` : '';

    return `
        <button type="button" class="calendar-cell calendar-day calendar-day-${cell.state}${gapClass}" role="gridcell" data-date="${safeDateKey}" style="--calendar-heat: ${heat.toFixed(3)}" aria-label="${safeDateKey}: ${formattedChange.amount}${escapeHtml(since)}, ${formattedChange.percentage}" ${selection}>
            ${dayLabel}
            <span class="calendar-change ${changeClass}">
                <span class="calendar-change-amount obfuscate-val">${formattedChange.amount}</span>
                <span class="calendar-change-percentage obfuscate-val">${formattedChange.percentage}</span>
            </span>
        </button>`;
}

function renderCalendarWeekTotal(weekCells) {
    const moves = weekCells.filter(cell => cell.type === 'day' && cell.change?.available);
    if (!moves.length) {
        return '<div class="calendar-week-total calendar-week-total-empty" role="gridcell" aria-label="No changes this week"><span>—</span></div>';
    }
    const total = moves.reduce((sum, cell) => sum + cell.change.delta, 0);
    const direction = total > 0 ? 'ww-up' : total < 0 ? 'ww-down' : '';
    const amount = formatSignedWholePounds(total);
    return `
        <div class="calendar-week-total ${direction}" role="gridcell" aria-label="Week total: ${amount}">
            <span class="obfuscate-val">${amount}</span>
            <small>${moves.length} ${moves.length === 1 ? 'change' : 'changes'}</small>
        </div>`;
}

function renderCalendarCells(cells, options = {}) {
    const rows = [];
    for (let index = 0; index < cells.length; index += 7) {
        const week = cells.slice(index, index + 7);
        rows.push(week.map(cell => renderCalendarCell(cell, options)).join('') + renderCalendarWeekTotal(week));
    }
    return rows.join('');
}

function renderCalendarWeekdayHeadings() {
    return WEEKDAY_LABELS.map(day =>
        `<div class="calendar-weekday" role="columnheader" aria-label="${day}">${day}</div>`
    ).join('') + '<div class="calendar-week-heading" role="columnheader">Week</div>';
}

function renderCalendarSkeleton(monthLabel) {
    const { currentMonth } = calendarViewState;
    const month = buildCalendarMonth(
        currentMonth.year,
        currentMonth.monthIndex,
        new Map(),
        calendarViewState.currentDate,
        new Set()
    );
    const cells = month.cells.map((cell, index) => (cell.type === 'placeholder'
        ? '<div class="calendar-skeleton-cell calendar-skeleton-placeholder" aria-hidden="true"></div>'
        : `
            <div class="calendar-skeleton-cell" aria-hidden="true">
                <span class="skeleton skeleton-calendar-number"></span>
                <span class="skeleton skeleton-calendar-value"></span>
                <span class="skeleton skeleton-calendar-change"></span>
            </div>`)
        + (index % 7 === 6 ? '<div class="calendar-week-total calendar-week-skeleton" aria-hidden="true"></div>' : '')
    ).join('');

    return `
        <div class="calendar-grid-content calendar-skeleton-grid" role="grid" aria-label="${escapeHtml(monthLabel)} daily portfolio changes loading">
            ${renderCalendarWeekdayHeadings()}
            ${cells}
        </div>`;
}

function updateCalendarControls(elements) {
    const { currentMonth, currentBrowserMonth, earliestHistoryMonth } = calendarViewState;
    if (!currentMonth || !currentBrowserMonth) return;

    const previousDisabled = !earliestHistoryMonth || compareMonths(currentMonth, earliestHistoryMonth) <= 0;
    const nextDisabled = compareMonths(currentMonth, currentBrowserMonth) >= 0;

    if (elements.previousButton) {
        elements.previousButton.disabled = previousDisabled;
        elements.previousButton.setAttribute('aria-disabled', String(previousDisabled));
    }

    if (elements.nextButton) {
        elements.nextButton.disabled = nextDisabled;
        elements.nextButton.setAttribute('aria-disabled', String(nextDisabled));
    }

    if (elements.thisMonthButton) {
        elements.thisMonthButton.disabled = nextDisabled;
        elements.thisMonthButton.setAttribute?.('aria-disabled', String(nextDisabled));
    }
}

function applyServerCalendarDays(month) {
    const daysByDate = new Map(
        (calendarViewState.days || [])
            .filter(day => day?.Date)
            .map(day => [day.Date, day])
    );

    return {
        ...month,
        cells: month.cells.map(cell => {
            if (cell.type !== 'day' || !daysByDate.has(cell.dateKey)) return cell;

            const day = daysByDate.get(cell.dateKey);
            const changeAvailable = day.ChangeAvailable === true;
            const change = changeAvailable
                ? {
                    available: true,
                    delta: Number(day.Change) || 0,
                    percentage: Number.isFinite(Number(day.Percentage)) ? Number(day.Percentage) : 0,
                    previousDateKey: getPreviousCalendarDateKey(cell.dateKey),
                    previousTotal: null
                }
                : unavailableChange(getPreviousCalendarDateKey(cell.dateKey));

            return {
                ...cell,
                total: day.Total === null || day.Total === undefined ? null : Number(day.Total),
                hasTotal: day.Total !== null && day.Total !== undefined,
                hasObservation: day.HasObservation === true,
                isFuture: cell.isFuture || day.IsFuture === true,
                change,
                state: !change.available
                    ? 'unavailable'
                    : change.delta > 0
                        ? 'gain'
                        : change.delta < 0
                            ? 'loss'
                            : 'neutral'
            };
        })
    };
}

function getCellState(change) {
    if (!change.available) return 'unavailable';
    if (change.delta > 0) return 'gain';
    if (change.delta < 0) return 'loss';
    return 'neutral';
}

/**
 * Fills observed days that have no snapshot on the previous calendar day with
 * the change since the most recent earlier snapshot. Sparse recording (every
 * few days) then still reads as a calendar of movements. `baseline` is the
 * last observed point before the month (the month comparison's previous
 * point), so the first snapshot of a month also gets a change.
 */
export function applySnapshotGapChanges(month, baseline = null) {
    let lastObserved = baseline && parseCalendarDateKey(baseline.dateKey) && Number.isFinite(Number(baseline.total))
        ? { dateKey: baseline.dateKey, total: Number(baseline.total) }
        : null;

    return {
        ...month,
        cells: month.cells.map(cell => {
            if (cell.type !== 'day' || cell.isFuture || !cell.hasObservation || !Number.isFinite(cell.total)) {
                return cell;
            }

            let next = cell;
            if (!cell.change.available && lastObserved && lastObserved.dateKey < cell.dateKey) {
                const delta = cell.total - lastObserved.total;
                const percentage = lastObserved.total === 0 ? 0 : (delta / lastObserved.total) * 100;
                const change = {
                    available: true,
                    delta,
                    percentage: Number.isFinite(percentage) ? percentage : 0,
                    previousDateKey: lastObserved.dateKey,
                    previousTotal: lastObserved.total,
                    sinceGap: true
                };
                next = { ...cell, change, state: getCellState(change) };
            }
            lastObserved = { dateKey: cell.dateKey, total: cell.total };
            return next;
        })
    };
}

function getCalendarMonthComparison() {
    const serverComparison = calendarViewState.monthComparison;
    if (serverComparison) {
        return {
            available: serverComparison.Available ?? serverComparison.available ?? false,
            currentDateKey: serverComparison.CurrentDate ?? serverComparison.currentDateKey ?? null,
            currentTotal: serverComparison.CurrentTotal ?? serverComparison.currentTotal ?? null,
            previousDateKey: serverComparison.PreviousDate ?? serverComparison.previousDateKey ?? null,
            previousTotal: serverComparison.PreviousTotal ?? serverComparison.previousTotal ?? null,
            previousMonth: moveMonth(calendarViewState.currentMonth, -1),
            delta: serverComparison.Change ?? serverComparison.delta ?? null,
            percentage: serverComparison.Percentage ?? serverComparison.percentage ?? null
        };
    }

    return calculateMonthComparison(
        calendarViewState.currentMonth,
        calendarViewState.totals,
        calendarViewState.observedDates,
        calendarViewState.currentDate
    );
}

function buildRenderedMonth() {
    const { currentMonth } = calendarViewState;
    const month = applyServerCalendarDays(buildCalendarMonth(
        currentMonth.year,
        currentMonth.monthIndex,
        calendarViewState.totals,
        calendarViewState.currentDate,
        calendarViewState.observedDates
    ));
    const comparison = getCalendarMonthComparison();
    const baseline = comparison.previousDateKey && comparison.previousTotal !== null
        ? { dateKey: comparison.previousDateKey, total: comparison.previousTotal }
        : null;
    return applySnapshotGapChanges(month, baseline);
}

function formatShortDate(dateKey, options = { weekday: 'short', day: 'numeric', month: 'short' }) {
    const parts = parseCalendarDateKey(dateKey);
    if (!parts) return '';
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' })
        .format(new Date(Date.UTC(parts.year, parts.monthIndex, parts.day)));
}

const wholePoundFormatter = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 0 });

function formatSignedWholePounds(value) {
    if (!Number.isFinite(value)) return '—';
    const sign = value > 0 ? '+' : value < 0 ? '-' : '';
    return `${sign}${wholePoundFormatter.format(Math.abs(value))}`;
}

/**
 * Summarises the rendered month: the title finding, up and down days, and the
 * best and worst day. Only days with an available change count.
 */
export function summarizeCalendarMonth(month, comparison, { isCurrentMonth = false, monthLabel = '', previousMonthLabel = '' } = {}) {
    const moves = month.cells.filter(cell => cell.type === 'day' && cell.change?.available);
    const upDays = moves.filter(cell => cell.change.delta > 0).length;
    const downDays = moves.filter(cell => cell.change.delta < 0).length;
    const best = moves.reduce((winner, cell) => (!winner || cell.change.delta > winner.change.delta ? cell : winner), null);
    const worst = moves.reduce((loser, cell) => (!loser || cell.change.delta < loser.change.delta ? cell : loser), null);
    const monthName = monthLabel.split(' ')[0] || monthLabel;
    const previousName = previousMonthLabel.split(' ')[0] || previousMonthLabel;

    let title = monthLabel;
    let amount = null;
    if (comparison?.available && Number.isFinite(comparison.delta)) {
        amount = Math.abs(comparison.delta);
        if (comparison.delta === 0) {
            title = isCurrentMonth ? `${monthName} is level with ${previousName} so far` : `${monthName} closed level with ${previousName}`;
            amount = null;
        } else {
            const relation = comparison.delta > 0 ? 'ahead of' : 'behind';
            title = isCurrentMonth
                ? `${monthName} is {amount} ${relation} ${previousName} so far`
                : `${monthName} closed {amount} ${relation} ${previousName}`;
        }
    }

    return {
        title,
        amount,
        direction: !comparison?.available ? 'flat' : comparison.delta > 0 ? 'up' : comparison.delta < 0 ? 'down' : 'flat',
        upDays,
        downDays,
        best: best && best.change.delta > 0 ? best : null,
        worst: worst && worst.change.delta < 0 ? worst : null
    };
}

function setCalendarText(id, value) {
    if (typeof document === 'undefined') return;
    const element = document.getElementById(id);
    if (element) element.textContent = value;
}

function renderCalendarSummary(month) {
    if (typeof document === 'undefined') return;
    const { currentMonth, currentBrowserMonth } = calendarViewState;
    const comparison = getCalendarMonthComparison();
    const summary = summarizeCalendarMonth(month, comparison, {
        isCurrentMonth: Boolean(currentBrowserMonth) && compareMonths(currentMonth, currentBrowserMonth) === 0,
        monthLabel: formatMonthLabel(currentMonth),
        previousMonthLabel: formatMonthLabel(moveMonth(currentMonth, -1))
    });

    const finding = document.getElementById('calendar-finding');
    if (finding) {
        const amountMarkup = summary.amount === null
            ? ''
            : `<span class="obfuscate-val ww-num">${escapeHtml(wholePoundFormatter.format(summary.amount))}</span>`;
        finding.innerHTML = escapeHtml(summary.title).replace('{amount}', amountMarkup);
    }

    setCalendarText('calendar-up-days', String(summary.upDays));
    setCalendarText('calendar-down-days', String(summary.downDays));
    const recorded = summary.upDays + summary.downDays;
    setCalendarText('calendar-days-caption', recorded ? `of ${month.cells.filter(cell => cell.type === 'day' && cell.change?.available).length} days with a change` : 'No changes yet');
    setCalendarText('calendar-best-day', summary.best ? formatSignedWholePounds(summary.best.change.delta) : '—');
    setCalendarText('calendar-best-day-date', summary.best ? formatShortDate(summary.best.dateKey) : 'No rising days');
    setCalendarText('calendar-worst-day', summary.worst ? formatSignedWholePounds(summary.worst.change.delta) : '—');
    setCalendarText('calendar-worst-day-date', summary.worst ? formatShortDate(summary.worst.dateKey) : 'No falling days');
}

function getDefaultSelectedDateKey(month) {
    const days = month.cells.filter(cell => cell.type === 'day');
    const selected = calendarViewState.selectedDateKey;
    if (selected && days.some(cell => cell.dateKey === selected && !cell.isFuture)) return selected;
    const latestMove = [...days].reverse().find(cell => cell.change?.available);
    if (latestMove) return latestMove.dateKey;
    const latestObserved = [...days].reverse().find(cell => cell.hasObservation && !cell.isFuture);
    return latestObserved?.dateKey || null;
}

function renderCalendarDayDetail(month) {
    if (typeof document === 'undefined') return;
    const detail = document.getElementById('calendar-day-detail');
    if (!detail) return;

    const cell = month.cells.find(candidate => candidate.type === 'day' && candidate.dateKey === calendarViewState.selectedDateKey);
    if (!cell) {
        detail.innerHTML = '<p class="calendar-detail-empty">Select a day to see its change.</p>';
        return;
    }

    const longDate = formatShortDate(cell.dateKey, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    const totalMarkup = Number.isFinite(cell.total)
        ? `<div><dt>Net worth</dt><dd class="ww-num obfuscate-val">${escapeHtml(wholePoundFormatter.format(cell.total))}</dd></div>`
        : '';

    if (!cell.change.available) {
        const reason = getUnavailableReason(cell);
        detail.innerHTML = `
            <p class="calendar-detail-label">Selected day</p>
            <h2 class="calendar-detail-date">${escapeHtml(longDate)}</h2>
            <p class="calendar-detail-meta">${escapeHtml(reason)}</p>
            ${totalMarkup ? `<dl class="calendar-detail-facts">${totalMarkup}</dl>` : ''}
            <div class="calendar-detail-links"><a class="action-btn" href="#history">Open History</a></div>`;
        return;
    }

    const formatted = formatDailyChange(cell.change);
    const direction = cell.change.delta > 0 ? 'ww-up' : cell.change.delta < 0 ? 'ww-down' : '';
    const since = cell.change.sinceGap
        ? `since ${formatShortDate(cell.change.previousDateKey)}, the last snapshot before this day`
        : 'since the previous day';
    const previousMarkup = Number.isFinite(cell.change.previousTotal)
        ? `<div><dt>Previous snapshot</dt><dd class="ww-num obfuscate-val">${escapeHtml(wholePoundFormatter.format(cell.change.previousTotal))}</dd></div>`
        : '';

    detail.innerHTML = `
        <p class="calendar-detail-label">Selected day</p>
        <h2 class="calendar-detail-date">${escapeHtml(longDate)}</h2>
        <p class="calendar-detail-change ww-num ${direction}"><span class="obfuscate-val">${escapeHtml(formatted.amount)}</span></p>
        <p class="calendar-detail-meta"><span class="obfuscate-val">${escapeHtml(formatted.percentage)}</span> ${escapeHtml(since)}</p>
        <dl class="calendar-detail-facts">${totalMarkup}${previousMarkup}</dl>
        <div class="calendar-detail-links"><a class="action-btn" href="#history">Open History</a></div>`;
}

function selectCalendarDay(dateKey, { focus = false } = {}) {
    if (!parseCalendarDateKey(dateKey)) return;
    calendarViewState.selectedDateKey = dateKey;
    renderCalendarView();
    if (!focus || typeof document === 'undefined') return;
    const grid = document.getElementById(CALENDAR_DOM_IDS.grid);
    grid?.querySelector?.(`[data-date="${dateKey}"]`)?.focus?.();
}

function moveCalendarSelection(dateKey, offsetDays) {
    const parts = parseCalendarDateKey(dateKey);
    if (!parts) return null;
    const date = new Date(Date.UTC(parts.year, parts.monthIndex, parts.day + offsetDays));
    const target = toDateKey(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    const { currentMonth } = calendarViewState;
    if (date.getUTCFullYear() !== currentMonth.year || date.getUTCMonth() !== currentMonth.monthIndex) return null;
    const todayKey = toDateKey(
        calendarViewState.currentDate.getFullYear(),
        calendarViewState.currentDate.getMonth(),
        calendarViewState.currentDate.getDate()
    );
    return target > todayKey ? null : target;
}

function renderCalendarView() {
    const elements = getCalendarElements();
    const { currentMonth } = calendarViewState;
    if (!currentMonth) return;

    setPageStatus('calendar-view', calendarViewState.status);

    const monthLabel = formatMonthLabel(currentMonth);
    if (elements.monthLabel) {
        elements.monthLabel.textContent = monthLabel;
    }

    if (elements.status) {
        elements.status.textContent = getStatusMessage();
        elements.status.className = `calendar-status calendar-status-${calendarViewState.status}`;
        elements.status.setAttribute('aria-live', 'polite');
    }

    if (calendarViewState.status === 'loading') {
        updateCalendarEmptyState(true);
        updateCalendarErrorState(false);
        renderMonthComparison(elements);
        if (elements.grid) elements.grid.innerHTML = renderCalendarSkeleton(monthLabel);
        updateCalendarControls(elements);
        return;
    }

    if (calendarViewState.status === 'empty') {
        clearCalendarResultSurface(elements);
        updateCalendarEmptyState(false);
        updateCalendarErrorState(false);
        updateCalendarControls(elements);
        return;
    }

    if (calendarViewState.status === 'error') {
        clearCalendarResultSurface(elements);
        updateCalendarEmptyState(true);
        updateCalendarErrorState(true);
        updateCalendarControls(elements);
        return;
    }

    updateCalendarEmptyState(true);
    updateCalendarErrorState(false);
    renderMonthComparison(elements);
    const month = buildRenderedMonth();
    calendarViewState.selectedDateKey = getDefaultSelectedDateKey(month);
    if (elements.grid) {
        // Shade each day relative to the month's largest move, so big days
        // stand out before any number is read.
        const heatScale = Math.max(0, ...month.cells
            .filter(cell => cell.type === 'day' && cell.change?.available)
            .map(cell => Math.abs(cell.change.percentage)));

        elements.grid.innerHTML = `
            <div class="calendar-grid-content" role="grid" aria-label="${escapeHtml(monthLabel)} daily portfolio changes">
                ${renderCalendarWeekdayHeadings()}
                ${renderCalendarCells(month.cells, { heatScale, selectedDateKey: calendarViewState.selectedDateKey })}
            </div>`;
    }
    renderCalendarSummary(month);
    renderCalendarDayDetail(month);

    updateCalendarControls(elements);
}

function clearCalendarResultSurface(elements) {
    if (elements.grid) elements.grid.innerHTML = '';
    if (!elements.monthComparison) return;

    elements.monthComparison.textContent = '';
    elements.monthComparison.innerHTML = '';
    elements.monthComparison.className = 'calendar-month-comparison';
    elements.monthComparison.hidden = true;
    elements.monthComparison.removeAttribute?.('aria-label');
}

export function updateCalendarEmptyState(hasCalendarData) {
    const view = document.getElementById('calendar-view');
    if (!view) return;

    const header = view.querySelector?.(':scope > header') || view.querySelector?.('header');
    const panel = view.querySelector?.('.calendar-panel');
    if (header) header.hidden = !hasCalendarData;
    if (panel) panel.hidden = !hasCalendarData;

    if (typeof document.createElement !== 'function') return;

    let emptyState = document.getElementById('calendar-empty-state');
    if (!emptyState && !hasCalendarData) {
        emptyState = document.createElement('div');
        emptyState.id = 'calendar-empty-state';
        emptyState.className = 'catalog-workspace presentation-empty-state calendar-empty-state';
        emptyState.setAttribute?.('role', 'status');
        emptyState.innerHTML = `
            <div class="presentation-empty-state-layout">
                <div class="presentation-empty-copy">
                    <span class="presentation-empty-kicker">Daily movement</span>
                    <h2>See the days that move you forward.</h2>
                    <p>No calendar data yet. Once your portfolio has a few recorded snapshots, daily gains and losses will become easy to spot.</p>
                    <p class="presentation-empty-note">Record an asset value or connect an integration in Settings to replace this preview with your live portfolio calendar.</p>
                    <a class="action-btn" href="#settings?panel=asset-catalog&focus=catalog-add-asset-button" aria-controls="asset-catalog-pane">Add your first snapshot</a>
                </div>
                <div class="presentation-preview calendar-preview" role="img" aria-label="Illustrative preview of a configured portfolio calendar; not your data">
                    <div class="presentation-preview-header">
                        <div>
                            <span class="presentation-preview-label">Illustrative preview</span>
                            <strong>August 2026</strong>
                        </div>
                        <span class="presentation-preview-status">Daily view</span>
                    </div>
                    <div class="calendar-preview-summary">
                        <div><span>Month comparison</span><strong class="calendar-preview-positive">↑ +£8,420</strong></div>
                        <div><span>Compared with July</span><strong class="calendar-preview-positive">+2.0%</strong></div>
                    </div>
                    <div class="calendar-preview-grid" aria-hidden="true">
                        <span class="calendar-preview-weekday">Mon</span><span class="calendar-preview-weekday">Tue</span><span class="calendar-preview-weekday">Wed</span><span class="calendar-preview-weekday">Thu</span><span class="calendar-preview-weekday">Fri</span><span class="calendar-preview-weekday">Sat</span><span class="calendar-preview-weekday">Sun</span>
                        <i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-neutral"><b>1</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-positive-cell"><b>2</b><small>+0.8%</small></i>
                        <i class="calendar-preview-cell calendar-preview-positive-cell"><b>3</b><small>+1.2%</small></i><i class="calendar-preview-cell calendar-preview-negative-cell"><b>4</b><small>−0.4%</small></i><i class="calendar-preview-cell calendar-preview-neutral"><b>5</b><small>0.0%</small></i><i class="calendar-preview-cell calendar-preview-positive-cell"><b>6</b><small>+0.6%</small></i><i class="calendar-preview-cell calendar-preview-positive-cell"><b>7</b><small>+0.3%</small></i><i class="calendar-preview-cell calendar-preview-negative-cell"><b>8</b><small>−0.7%</small></i><i class="calendar-preview-cell calendar-preview-positive-cell"><b>9</b><small>+0.5%</small></i>
                        <i class="calendar-preview-cell calendar-preview-neutral"><b>10</b><small>0.0%</small></i><i class="calendar-preview-cell calendar-preview-positive-cell"><b>11</b><small>+0.9%</small></i><i class="calendar-preview-cell calendar-preview-positive-cell"><b>12</b><small>+0.4%</small></i><i class="calendar-preview-cell calendar-preview-negative-cell"><b>13</b><small>−0.2%</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>14</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>15</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>16</b><small>—</small></i>
                        <i class="calendar-preview-cell calendar-preview-unavailable"><b>17</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>18</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>19</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>20</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>21</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>22</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>23</b><small>—</small></i>
                        <i class="calendar-preview-cell calendar-preview-unavailable"><b>24</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>25</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>26</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>27</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>28</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>29</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-unavailable"><b>30</b><small>—</small></i>
                        <i class="calendar-preview-cell calendar-preview-unavailable"><b>31</b><small>—</small></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i><i class="calendar-preview-cell calendar-preview-muted"></i>
                    </div>
                    <div class="calendar-preview-legend"><span><i class="preview-dot preview-dot-positive"></i>Portfolio gain</span><span><i class="preview-dot preview-dot-negative"></i>Portfolio loss</span><span><i class="preview-dot preview-dot-unavailable"></i>No snapshot</span></div>
                </div>
            </div>`;
        if (header && typeof view.insertBefore === 'function') {
            view.insertBefore(emptyState, header.nextElementSibling || null);
        } else if (typeof view.prepend === 'function') view.prepend(emptyState);
        else if (typeof view.insertBefore === 'function') view.insertBefore(emptyState, view.firstChild || null);
        else if (typeof view.appendChild === 'function') view.appendChild(emptyState);
    }

    if (emptyState) emptyState.hidden = hasCalendarData;
}

export function updateCalendarErrorState(hasError) {
    const view = document.getElementById('calendar-view');
    if (!view) return;

    let errorState = document.getElementById('calendar-error-state');
    if (!errorState && hasError && typeof document.createElement === 'function') {
        errorState = document.createElement('div');
        errorState.id = 'calendar-error-state';
        errorState.className = 'catalog-workspace presentation-empty-state calendar-error-state';
        errorState.setAttribute?.('role', 'alert');
        errorState.innerHTML = `
            <div class="presentation-empty-state-layout">
                <div class="presentation-empty-copy">
                    <span class="presentation-empty-kicker">Calendar unavailable</span>
                    <h2>We couldn't load your calendar.</h2>
                    <p>Your portfolio history could not be loaded. Try again, or return later if the problem continues.</p>
                    <button id="calendar-retry" class="action-btn" type="button">Try again</button>
                </div>
            </div>`;
        const header = view.querySelector?.(':scope > header') || view.querySelector?.('header');
        if (header && typeof view.insertBefore === 'function') {
            view.insertBefore(errorState, header.nextElementSibling || null);
        } else if (typeof view.prepend === 'function') view.prepend(errorState);
        else if (typeof view.appendChild === 'function') view.appendChild(errorState);
    }

    if (!errorState) return;
    errorState.hidden = !hasError;
    const retryButton = errorState.querySelector?.('#calendar-retry');
    if (retryButton && retryButton !== boundCalendarRetryButton) {
        retryButton.addEventListener('click', () => {
            void retryCalendarLoad();
        });
        boundCalendarRetryButton = retryButton;
    }

    if (!hasError) return;
    const header = view.querySelector?.(':scope > header') || view.querySelector?.('header');
    const panel = view.querySelector?.('.calendar-panel');
    if (header) header.hidden = true;
    if (panel) panel.hidden = true;
}

async function loadCalendarMonth(month, requestId) {
    setPageLoading('calendar-view', true);
    try {
        const timeline = await loadCalendarHistory({
            year: month.year,
            monthIndex: month.monthIndex
        });
        if (!calendarRequests.isCurrent(requestId)) return timeline;

        calendarViewState.totals = timeline.totals;
        calendarViewState.observedDates = timeline.observedDates;
        calendarViewState.days = timeline.days;
        calendarViewState.monthComparison = timeline.monthComparison;
        const previousEarliestHistoryMonth = calendarViewState.earliestHistoryMonth;
        if (timeline.earliestHistoryDate) {
            const earliest = parseCalendarDateKey(timeline.earliestHistoryDate);
            calendarViewState.earliestHistoryMonth = earliest
                ? { year: earliest.year, monthIndex: earliest.monthIndex }
                : null;
        } else {
            calendarViewState.earliestHistoryMonth = getEarliestHistoryMonth(timeline.totals)
                || previousEarliestHistoryMonth;
        }
        calendarViewState.error = null;
        calendarViewState.status = timeline.totals.size > 0 || calendarViewState.earliestHistoryMonth
            ? 'ready'
            : 'empty';
        renderCalendarView();
        return timeline;
    } finally {
        if (calendarRequests.isCurrent(requestId)) setPageLoading('calendar-view', false);
    }
}

async function changeCalendarMonth(offset) {
    const { currentMonth, currentBrowserMonth, earliestHistoryMonth } = calendarViewState;
    if (!currentMonth || !currentBrowserMonth) return;

    const targetMonth = moveMonth(currentMonth, offset);
    if (
        compareMonths(targetMonth, currentBrowserMonth) > 0 ||
        (offset < 0 && (!earliestHistoryMonth || compareMonths(targetMonth, earliestHistoryMonth) < 0))
    ) {
        return;
    }

    calendarViewState.currentMonth = targetMonth;
    calendarViewState.status = 'loading';
    calendarViewState.totals = new Map();
    calendarViewState.observedDates = new Set();
    calendarViewState.days = [];
    calendarViewState.monthComparison = null;
    calendarViewState.error = null;
    const requestId = calendarRequests.next();
    renderCalendarView();

    try {
        return await loadCalendarMonth(targetMonth, requestId);
    } catch (error) {
        if (!calendarRequests.isCurrent(requestId)) return emptyCalendarTimeline();
        console.error('Error loading calendar month:', error);
        calendarViewState.error = error;
        calendarViewState.status = 'error';
        calendarViewState.totals = new Map();
        calendarViewState.observedDates = new Set();
        calendarViewState.days = [];
        calendarViewState.monthComparison = null;
        renderCalendarView();
        return emptyCalendarTimeline();
    }
}

async function retryCalendarLoad() {
    const month = calendarViewState.currentMonth;
    if (!month) return loadCalendarView({ currentDate: calendarViewState.currentDate });

    const requestId = calendarRequests.next();
    calendarViewState.status = 'loading';
    calendarViewState.error = null;
    calendarViewState.totals = new Map();
    calendarViewState.observedDates = new Set();
    calendarViewState.days = [];
    calendarViewState.monthComparison = null;
    renderCalendarView();

    try {
        return await loadCalendarMonth(month, requestId);
    } catch (error) {
        if (!calendarRequests.isCurrent(requestId)) return emptyCalendarTimeline();
        console.error('Error retrying calendar view:', error);
        calendarViewState.error = error;
        calendarViewState.status = 'error';
        renderCalendarView();
        return emptyCalendarTimeline();
    }
}

function bindCalendarControls(elements) {
    if (elements.previousButton && elements.previousButton !== boundPreviousButton) {
        elements.previousButton.setAttribute('aria-label', 'Previous month');
        elements.previousButton.addEventListener('click', () => changeCalendarMonth(-1));
        boundPreviousButton = elements.previousButton;
    }

    if (elements.nextButton && elements.nextButton !== boundNextButton) {
        elements.nextButton.setAttribute('aria-label', 'Next month');
        elements.nextButton.addEventListener('click', () => changeCalendarMonth(1));
        boundNextButton = elements.nextButton;
    }

    if (elements.thisMonthButton && elements.thisMonthButton !== boundThisMonthButton) {
        elements.thisMonthButton.addEventListener('click', () => {
            const { currentMonth, currentBrowserMonth } = calendarViewState;
            if (!currentMonth || !currentBrowserMonth) return undefined;
            const offset = compareMonths(currentBrowserMonth, currentMonth);
            return offset > 0 ? changeCalendarMonth(offset) : undefined;
        });
        boundThisMonthButton = elements.thisMonthButton;
    }

    if (elements.grid && elements.grid !== boundGrid && typeof elements.grid.addEventListener === 'function') {
        elements.grid.addEventListener('click', event => {
            const day = event?.target?.closest?.('[data-date]');
            if (!day || day.disabled) return;
            selectCalendarDay(day.getAttribute('data-date'), { focus: true });
        });
        elements.grid.addEventListener('keydown', event => {
            const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
            if (!(event?.key in offsets) || calendarViewState.status !== 'ready') return;
            const from = event.target?.closest?.('[data-date]')?.getAttribute('data-date') || calendarViewState.selectedDateKey;
            const target = from ? moveCalendarSelection(from, offsets[event.key]) : null;
            if (!target) return;
            event.preventDefault?.();
            selectCalendarDay(target, { focus: true });
        });
        boundGrid = elements.grid;
    }
}

export async function loadCalendarView({ currentDate } = {}) {
    const viewDate = getValidCurrentDate(currentDate);
    const currentBrowserMonth = getMonthFromDate(viewDate);
    const requestId = calendarRequests.next();

    calendarViewState = {
        currentDate: viewDate,
        currentMonth: currentBrowserMonth,
        currentBrowserMonth,
        earliestHistoryMonth: null,
        totals: new Map(),
        observedDates: new Set(),
        days: [],
        monthComparison: null,
        selectedDateKey: null,
        status: 'loading',
        error: null
    };

    const elements = getCalendarElements();
    bindCalendarControls(elements);
    renderCalendarView();

    try {
        const timeline = await loadCalendarMonth(currentBrowserMonth, requestId);
        return timeline;
    } catch (error) {
        if (!calendarRequests.isCurrent(requestId)) return emptyCalendarTimeline();
        console.error('Error loading calendar view:', error);
        calendarViewState.error = error;
        calendarViewState.status = 'error';
        calendarViewState.totals = new Map();
        calendarViewState.observedDates = new Set();
        calendarViewState.days = [];
        calendarViewState.monthComparison = null;
        renderCalendarView();
        return emptyCalendarTimeline();
    }
}
