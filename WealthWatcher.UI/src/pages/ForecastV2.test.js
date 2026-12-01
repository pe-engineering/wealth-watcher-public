import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;
globalThis.window.location = { hostname: 'localhost' };
const { store } = await import('../store/store.js');
const {
    buildForecastYearRows,
    describeForecastResult,
    findTargetCrossingIndex,
    resolveForecastStackColors,
    setForecastWhatIfExtra,
    createProjectionChartConfig,
    FORECAST_STRATEGIES,
    FIRST_LAST_ANNUALIZED_STRATEGY,
    buildForecastRequest,
    getBudgetForecastContributions,
    getForecastAssetCalculationsPreference,
    getForecastCalculationStrategy,
    getForecastContributionInputs,
    getForecastTargetFromFireSettings,
    renderHistoricalRateSources,
    setForecastAssetCalculationsPreference,
    setForecastPageState,
    setupForecast
} = await import('./ForecastV2.js');

function createForecastDom() {
    const elements = new Map();
    const strategyControls = { hidden: false };
    const results = { hidden: false };
    const rateSources = {
        hidden: false,
        innerHTML: '',
        innerText: '',
        children: [],
        setAttribute(name, value) {
            this[name] = value;
        },
        appendChild(element) {
            this.children.push(element);
        }
    };
    const header = { nextElementSibling: null };
    let insertedAfterHeader = false;
    const view = {
        prepend(element) {
            elements.set(element.id, element);
        },
        insertBefore(element, reference) {
            insertedAfterHeader = reference === null;
            elements.set(element.id, element);
        },
        querySelector(selector) {
            return selector === '.forecast-strategy-controls' ? strategyControls
                : selector === '.forecast-results' ? results
                    : selector.includes('header') ? header : null;
        }
    };
    elements.set('forecast-view', view);
    elements.set('forecast-rate-sources', rateSources);

    return {
        elements,
        strategyControls,
        results,
        wasInsertedAfterHeader: () => insertedAfterHeader,
        document: {
            getElementById: id => elements.get(id) ?? null,
            createElement: () => ({
                hidden: false,
                innerText: '',
                setAttribute() {}
            })
        }
    };
}

function withForecastDom(callback) {
    const originalDocument = globalThis.document;
    const dom = createForecastDom();
    globalThis.document = dom.document;
    try {
        callback(dom);
    } finally {
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    }
}

async function withForecastDomAsync(callback) {
    const originalDocument = globalThis.document;
    const dom = createForecastDom();
    globalThis.document = dom.document;
    try {
        return await callback(dom);
    } finally {
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    }
}

test('forecast strategy defaults to FIRE and accepts each named approach', () => {
    assert.equal(getForecastCalculationStrategy({}), 'fire-default');
    assert.equal(getForecastCalculationStrategy({ forecastStrategy: 'median-monthly-return' }), 'median-monthly-return');
    assert.equal(getForecastCalculationStrategy({ historicalCalculationStrategy: 'period-linked' }), 'fire-default');
    assert.equal(getForecastCalculationStrategy({ forecastStrategy: FIRST_LAST_ANNUALIZED_STRATEGY }), FIRST_LAST_ANNUALIZED_STRATEGY);
    assert.equal(FORECAST_STRATEGIES.length, 7);
    assert.ok(FORECAST_STRATEGIES.every(strategy => strategy.label && strategy.description));
    assert.match(FORECAST_STRATEGIES.find(strategy => strategy.value === FIRST_LAST_ANNUALIZED_STRATEGY).description, /first and last/i);
});

test('forecast calculation visibility defaults on and persists per browser storage', () => {
    const values = new Map();
    const storage = {
        getItem(key) { return values.has(key) ? values.get(key) : null; },
        setItem(key, value) { values.set(key, value); }
    };

    assert.equal(getForecastAssetCalculationsPreference(storage), true);
    assert.equal(setForecastAssetCalculationsPreference(false, storage), false);
    assert.equal(getForecastAssetCalculationsPreference(storage), false);
    assert.equal(setForecastAssetCalculationsPreference(true, storage), true);
    assert.equal(getForecastAssetCalculationsPreference(storage), true);
});

test('forecast request persists the selected strategy without legacy period settings', () => {
    const request = buildForecastRequest({
        annualReturn: 5,
        monthlyContribution: 100,
        forecastStrategy: 'winsorized-monthly-return'
    }, 25000, { includedAssets: ['investments'], includeWindfalls: false });

    assert.equal(request.forecastStrategy, 'winsorized-monthly-return');
    assert.equal('historicalCalculationStrategy' in request, false);
    assert.equal('historicalAveragePeriod' in request, false);
    assert.deepEqual(request.includedAssets, ['investments']);
});

test('first-to-last strategy is sent unchanged through the forecast request', () => {
    const request = buildForecastRequest({
        annualReturn: 4,
        monthlyContribution: 100,
        forecastStrategy: FIRST_LAST_ANNUALIZED_STRATEGY
    }, 25000, { includedAssets: ['investments'], includeWindfalls: false });

    assert.equal(request.forecastStrategy, FIRST_LAST_ANNUALIZED_STRATEGY);
    assert.equal(request.annualReturn, 4);
});

test('forecast settings restore the last saved state when persistence fails', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false });
    const originalSettings = {
        dateOfBirth: '1990-01-01',
        annualReturn: 4,
        monthlyContribution: 100,
        forecastStrategy: 'fire-default'
    };
    store.state.forecastSettings = { ...originalSettings };

    await withForecastDomAsync(async ({ elements }) => {
        const listeners = {};
        const form = {
            checkValidity: () => true,
            addEventListener(name, callback) {
                listeners[name] = callback;
            }
        };
        elements.set('forecast-settings-form', form);
        elements.set('forecast-setting-dob', { value: '1990-01-01' });
        elements.set('forecast-setting-return', { value: '6' });
        elements.set('forecast-setting-contribution', { value: '250' });
        elements.set('forecast-setting-calculation-strategy', { value: 'fire-default' });

        setupForecast();
        listeners.input({ target: elements.get('forecast-setting-return') });
        await new Promise(resolve => setTimeout(resolve, 550));

        assert.deepEqual(store.state.forecastSettings, originalSettings);
        assert.equal(elements.get('forecast-setting-return').value, 4);
        assert.equal(elements.get('forecast-setting-contribution').value, 100);
    });

    globalThis.fetch = originalFetch;
});

test('forecast request preserves zero return/contribution values and future windfalls', () => {
    const futureWindfall = {
        Name: 'Inheritance', Amount: 100000, ExpectedDate: '2099-12-31', IncludeInCalculation: true
    };
    const request = buildForecastRequest({
        annualReturn: 0,
        monthlyContribution: 0,
        forecastStrategy: 'fire-default'
    }, 0, {
        includeWindfalls: true,
        windfalls: [futureWindfall],
        includedAssets: ['investments']
    });

    assert.equal(request.annualReturn, 0);
    assert.equal(request.monthlyContribution, 0);
    assert.deepEqual(request.windfalls, [futureWindfall]);
});

test('FIRE forecast target preserves explicit zero income and state pension values', () => {
    assert.equal(getForecastTargetFromFireSettings({
        targetIncome: 0,
        swr: 4,
        includeStatePension: true,
        statePensionAmount: 0
    }), 0);
    assert.equal(getForecastTargetFromFireSettings({
        targetIncome: 4000,
        swr: 4,
        includeStatePension: true,
        statePensionAmount: 0
    }), 1200000);
});

test('projection chart is stacked and each asset type has its own dataset', () => {
    const points = [{
        Date: '2026-01-01',
        Values: { Investments: 100, Pensions: 200, 'Unallocated Contributions': 10 },
        Total: 310
    }];
    const config = createProjectionChartConfig(
        points, ['Investments', 'Pensions', 'Unallocated Contributions'], 1000);

    assert.equal(config.type, 'line');
    assert.equal(config.options.scales.y.stacked, true);
    assert.deepEqual(config.data.datasets.slice(0, 3).map(dataset => dataset.label),
        ['Investments', 'Pensions', 'Unallocated Contributions']);
    assert.ok(config.data.datasets.slice(0, 3).every(dataset => dataset.fill === true));
    assert.equal(config.data.datasets.at(-1).label, 'FIRE Target');
});

test('projection chart uses configured asset colours for matching stacks', () => {
    const points = [{
        Date: '2026-01-01',
        Values: { Investments: 100, Bonds: 200, 'Unallocated Contributions': 10 },
        Total: 310
    }];
    const config = createProjectionChartConfig(
        points,
        ['Investments', 'Bonds', 'Unallocated Contributions'],
        1000,
        [
            { Id: 'investments', Label: 'Investments', Color: '#123456' },
            { Id: 'bonds', Label: 'Bonds', Color: '#abcdef' }
        ]);

    assert.equal(config.data.datasets[0].borderColor, '#123456');
    // Translucent fills (35%) keep stacked bands readable on the dark surface.
    assert.equal(config.data.datasets[0].backgroundColor, '#12345659');
    assert.equal(config.data.datasets[1].borderColor, '#abcdef');
    assert.equal(config.data.datasets[1].backgroundColor, '#abcdef59');
});

test('forecast empty state leaves only the setup prompt when projection data is absent', () => {
    withForecastDom(({ elements, strategyControls, results, wasInsertedAfterHeader }) => {
        setForecastPageState('empty');

        assert.equal(elements.get('forecast-empty-state').hidden, false);
        assert.match(elements.get('forecast-empty-state').innerHTML, /presentation-empty-state-layout/);
        assert.match(elements.get('forecast-empty-state').innerHTML, /Illustrative preview/);
        assert.match(elements.get('forecast-empty-state').innerHTML, /forecast-preview/);
        assert.match(elements.get('forecast-empty-state').innerHTML, /aria-label="Illustrative preview of a configured wealth forecast; not your data"/);
        assert.match(elements.get('forecast-empty-state').innerHTML, /href="#settings\?panel=fire-settings(?:&amp;|&)focus=fire-forecast-settings"/);
        assert.match(elements.get('forecast-empty-state').innerHTML, /aria-controls="fire-settings-pane"/);
        assert.equal(strategyControls.hidden, true);
        assert.equal(results.hidden, true);
        assert.equal(wasInsertedAfterHeader(), true);
    });
});

test('forecast empty state restores the strategy control and results when projection data exists', () => {
    withForecastDom(({ elements, strategyControls, results }) => {
        setForecastPageState('empty');
        setForecastPageState('ready');

        assert.equal(elements.get('forecast-empty-state').hidden, true);
        assert.equal(strategyControls.hidden, false);
        assert.equal(results.hidden, false);
    });
});

test('forecast error state is distinct from the illustrative empty experience and offers retry', () => {
    withForecastDom(({ elements, strategyControls, results }) => {
        setForecastPageState('empty');
        setForecastPageState('error');

        const emptyState = elements.get('forecast-empty-state');
        const errorState = elements.get('forecast-error-state');
        assert.equal(emptyState.hidden, true);
        assert.equal(errorState.hidden, false);
        assert.match(errorState.innerHTML, /We couldn't load your forecast/);
        assert.match(errorState.innerHTML, /forecast-retry/);
        assert.doesNotMatch(errorState.innerHTML, /forecast-preview/);
        assert.equal(strategyControls.hidden, true);
        assert.equal(results.hidden, true);
    });
});

test('forecast asset calculations can be hidden without losing the saved rate sources', () => {
    withForecastDom(({ elements }) => {
        renderHistoricalRateSources([{
            AssetName: 'NS&I',
            AnnualRatePercent: 4,
            Source: 'fire-default',
            HistoricalPeriodCount: 12
        }], false);

        const container = elements.get('forecast-rate-sources');
        assert.equal(container.hidden, true);
        assert.equal(container.children.length, 0);

        renderHistoricalRateSources(undefined, true);
        assert.equal(container.hidden, false);
        assert.equal(container.children.length, 1);
        assert.match(container.children[0].title, /NS&I: 4\.00%/);
        assert.match(container.children[0].innerHTML, /NS&amp;I/);
        assert.match(container.children[0].innerHTML, /4\.00%/);
    });
});

test('legacy disabled budgeting flags no longer suppress saved savings', () => {
    store.state.featureSettings = { fire: true, tracker: true, forecast: true, budget: false, milestones: false };
    store.state.budgetSettings = {
        savings: [{ name: 'ISA', amount: 200, assetId: 'asset-isa', cadence: 'quarterly' }]
    };

    assert.deepEqual(getBudgetForecastContributions(), [{
        name: 'ISA', amount: 200, assetId: 'asset-isa', cadence: 'quarterly'
    }]);
});

test('unlinked budget savings use the configured forecast contribution', () => {
    store.state.budgetSettings = {
        savings: [{ name: 'General saving', amount: 200, assetId: null, cadence: 'monthly' }]
    };

    assert.deepEqual(getForecastContributionInputs({ monthlyContribution: 1500 }), {
        monthlyContribution: 1500,
        contributions: []
    });
});

test('linked budget savings stay asset-specific while unlinked savings use the manual fallback', () => {
    store.state.budgetSettings = {
        savings: [
            { name: 'ISA', amount: 500, assetId: 'asset-isa', cadence: 'monthly' },
            { name: 'General saving', amount: 200, assetId: null, cadence: 'monthly' }
        ]
    };

    assert.deepEqual(getForecastContributionInputs({ monthlyContribution: 1500 }), {
        monthlyContribution: 1500,
        contributions: [{ name: 'ISA', amount: 500, assetId: 'asset-isa', cadence: 'monthly' }]
    });
});

test('linked annual budget savings retain cadence for forecast aggregation', () => {
    store.state.budgetSettings = {
        savings: [{ name: 'Annual ISA contribution', amount: 1200, assetId: 'asset-isa', cadence: 'annually' }]
    };

    assert.deepEqual(getForecastContributionInputs({ monthlyContribution: 1500 }), {
        monthlyContribution: 0,
        contributions: [{
            name: 'Annual ISA contribution',
            amount: 1200,
            assetId: 'asset-isa',
            cadence: 'annually'
        }]
    });
});

test('what-if extra contribution adds to the saved monthly contribution without changing settings', () => {
    store.state.budgetSettings = {};
    const settings = { annualReturn: 4, monthlyContribution: 1500, forecastStrategy: 'fire-default' };
    const request = buildForecastRequest(settings, 1000000, { includedAssets: ['investments'] }, { extraMonthly: 250 });
    assert.equal(request.monthlyContribution, 1750);
    assert.equal(settings.monthlyContribution, 1500);
    assert.equal(buildForecastRequest(settings, 1000000, { includedAssets: ['investments'] }).monthlyContribution, 1500);
    assert.equal(setForecastWhatIfExtra(-20), 0);
    assert.equal(setForecastWhatIfExtra(99999), 3000);
    assert.equal(setForecastWhatIfExtra(0), 0);
});

test('projection chart marks the first point that reaches the target', () => {
    const points = [
        { Date: '2026-12-01', Values: { Investments: 900 }, Total: 900 },
        { Date: '2027-01-01', Values: { Investments: 1000 }, Total: 1000 },
        { Date: '2028-01-01', Values: { Investments: 1100 }, Total: 1100 }
    ];
    assert.equal(findTargetCrossingIndex(points, 1000), 1);
    assert.equal(findTargetCrossingIndex(points, 5000), -1);
    const config = createProjectionChartConfig(points, ['Investments'], 1000, []);
    assert.equal(config.options.plugins.forecastTargetCrossing.index, 1);
    assert.match(config.options.plugins.forecastTargetCrossing.label, /Target reached · Jan 2027/);
});

test('forecast headline states the finding for projected, achieved and unreachable results', () => {
    const projected = describeForecastResult({
        result: { date: 'August 2042', remaining: '15 Years, 8 Months', hit: new Date(2042, 7) },
        target: 1200000,
        dob: '1990-06-15'
    });
    assert.equal(projected.headline, 'On course to reach £1.2m in August 2042');
    assert.equal(projected.detail, '15 years, 8 months from now, at age 52.');

    assert.match(describeForecastResult({ result: { date: 'Achieved', hit: new Date() }, target: 500000 }).headline, /reached your £500k/);
    assert.match(describeForecastResult({ result: { date: 'Never', hit: null }, target: 500000 }).headline, /Not on course/);
    assert.match(describeForecastResult({ result: { date: 'Never', hit: null }, target: 500000, whatIfExtra: 250 }).detail, /£250 more a month; not saved/);
});

test('year-by-year rows keep the last point of each year with ages and target share', () => {
    const rows = buildForecastYearRows([
        { Date: '2026-12-01', Values: { Investments: 100 }, Total: 100 },
        { Date: '2027-01-01', Values: { Investments: 150 }, Total: 150 },
        { Date: '2027-06-01', Values: { Investments: 400 }, Total: 400 }
    ], ['Investments'], 1000, '1990-06-15');
    assert.equal(rows.length, 2);
    assert.equal(rows[1].total, 400);
    assert.equal(rows[1]['stack:Investments'], 400);
    assert.equal(rows[1].share, '40%');
    assert.equal(rows[1].age, 36, 'June 1 is before a June 15 birthday');
});

test('stacks without a configured colour never reuse a category colour', () => {
    const colors = resolveForecastStackColors(['Investments', 'Property', 'Unallocated Contributions'], [
        { Id: 'investments', Label: 'Investments', Color: '#22b48c' },
        { Id: 'property', Label: 'Property', Color: '#3a9fdc' }
    ]);
    assert.equal(colors[0], '#22b48c');
    assert.equal(colors[1], '#3a9fdc');
    assert.ok(!['#22b48c', '#3a9fdc'].includes(colors[2]));
});
