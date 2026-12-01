// Shared Chart.js theme for the v2 design system. Values mirror the tokens in
// style.css (:root). Canvas cannot read CSS variables, so the hex values live
// here; keep both in step when a token changes.

export const chartTheme = Object.freeze({
    accent: '#4fd1c5',
    accentFill: 'rgba(79, 209, 197, 0.18)',
    up: '#4ade80',
    down: '#f87171',
    warn: '#e5a23a',
    ink: '#e8edf4',
    muted: '#8d9aab',
    faint: '#5d6a7b',
    grid: '#1b2430',
    line: '#232e3c',
    surface: '#131a24',
    raised: '#18212d',
    bg: '#0b1018',
    fontFamily: "'Inter Variable', 'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif",
    // Default category hues, in catalogue display order. Category colours are
    // user-owned data; these are only fallbacks when a category has none.
    categorical: ['#3a9fdc', '#e07b5a', '#22b48c', '#cc8a24', '#9479ea', '#d9668f']
});

/** Fallback colour for the nth series when the data carries no colour. */
export function fallbackSeriesColor(index) {
    const palette = chartTheme.categorical;
    return palette[((index % palette.length) + palette.length) % palette.length];
}

/** Tooltip options shared by every chart: raised surface, hairline border. */
export function themedTooltip(overrides = {}) {
    return {
        backgroundColor: chartTheme.raised,
        borderColor: chartTheme.line,
        borderWidth: 1,
        titleColor: chartTheme.muted,
        titleFont: { family: chartTheme.fontFamily, size: 12, weight: '500' },
        bodyColor: chartTheme.ink,
        bodyFont: { family: chartTheme.fontFamily, size: 13 },
        footerColor: chartTheme.ink,
        footerFont: { family: chartTheme.fontFamily, size: 13, weight: '600' },
        padding: 10,
        cornerRadius: 10,
        boxPadding: 4,
        usePointStyle: true,
        ...overrides
    };
}

/** Recessive axis styling: faint ticks, hairline grid, no axis border. */
export function themedScale(overrides = {}) {
    return {
        border: { display: false },
        grid: { color: chartTheme.grid, drawTicks: false },
        ticks: { color: chartTheme.faint, padding: 8, font: { family: chartTheme.fontFamily, size: 12 } },
        ...overrides
    };
}

/** Apply global defaults once at startup so untouched charts still match. */
export function applyChartTheme(Chart) {
    if (!Chart?.defaults) return;
    const defaults = Chart.defaults;
    defaults.color = chartTheme.muted;
    defaults.borderColor = chartTheme.grid;
    defaults.font = { ...(defaults.font || {}), family: chartTheme.fontFamily, size: 12 };
    if (defaults.plugins?.tooltip) Object.assign(defaults.plugins.tooltip, themedTooltip());
    if (defaults.plugins?.legend?.labels) {
        Object.assign(defaults.plugins.legend.labels, { color: chartTheme.muted, usePointStyle: true, boxWidth: 8, boxHeight: 8 });
    }
    if (defaults.elements?.line) Object.assign(defaults.elements.line, { borderWidth: 2, tension: 0.3 });
    if (defaults.elements?.point) Object.assign(defaults.elements.point, { radius: 0, hoverRadius: 4, hitRadius: 8 });
}
