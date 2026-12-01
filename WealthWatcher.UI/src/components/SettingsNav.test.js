import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { describeSectionStatus, matchSettingsSections, normalizeSearchText } from './SettingsNav.js';

const indexHtml = await readFile(new URL('../../index.html', import.meta.url), 'utf8');

test('settings search matches section text case-insensitively and ignores currency punctuation', () => {
    const sections = [
        { id: 'fire-settings', text: 'FIRE Target monthly income £4,000.00 Safe withdrawal rate' },
        { id: 'general-settings', text: 'Display Show sparklines on Dashboard' }
    ];

    assert.deepEqual([...matchSettingsSections(sections, 'withdrawal')], ['fire-settings']);
    assert.deepEqual([...matchSettingsSections(sections, 'SPARKLINES')], ['general-settings']);
    assert.deepEqual([...matchSettingsSections(sections, '4000')], ['fire-settings']);
    assert.equal(matchSettingsSections(sections, '   ').size, 2, 'an empty query matches every section');
    assert.equal(matchSettingsSections(sections, 'pension').size, 0);
    assert.equal(normalizeSearchText('  £1,200  Target '), '1200 target');
});

test('section statuses summarise state without inventing values', () => {
    assert.equal(describeSectionStatus('fire-settings', { enabled: true }), 'On');
    assert.equal(describeSectionStatus('milestones', { enabled: false }), 'Off');
    assert.equal(describeSectionStatus('milestones', {}), '', 'unknown state shows nothing');
    assert.equal(describeSectionStatus('asset-catalog', { assetCount: 1 }), '1 asset');
    assert.equal(describeSectionStatus('asset-catalog', { assetCount: 4, attentionCount: 2 }), '2 to fix');
    assert.equal(describeSectionStatus('asset-catalog', {}), '');
    assert.equal(describeSectionStatus('integrations', { connectionCount: 0 }), 'None');
    assert.equal(describeSectionStatus('integrations', { connectionCount: 2 }), '2 connected');
    assert.equal(describeSectionStatus('about', { version: 'v0.16.0' }), 'v0.16.0');
});

test('every settings nav link points at a section that exists in the page', () => {
    const links = [...indexHtml.matchAll(/data-settings-nav="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(links, ['general-settings', 'asset-catalog', 'integrations', 'fire-settings', 'milestones', 'about']);
    for (const id of links) {
        assert.match(indexHtml, new RegExp(`data-settings-section="${id}"`), `${id} needs a matching section`);
    }
    for (const id of links.filter(id => id !== 'about')) {
        assert.match(indexHtml, new RegExp(`href="#settings\\?panel=${id}" data-settings-nav="${id}"`));
        assert.match(indexHtml, new RegExp(`data-pane-id="${id}"`), `${id} must be a router-addressable pane`);
    }
    assert.match(indexHtml, /href="#application" data-settings-nav="about"/);
});
